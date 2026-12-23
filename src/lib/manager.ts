/**
 * Service lifecycle orchestrator: active 3-state host availability probing,
 * workspace-scoped read-only discovery, unified `ask`/`auto` launch proposals,
 * readiness handshakes with abort rollback, and soft-lease self-healing.
 */

import { randomUUID } from 'node:crypto'
import type { ByoServiceHostsConfig, HostProfile } from './config.js'
import {
  validateDecisionMode,
  validateReadinessWindowMs,
} from './config.js'
import {
  applyPlacementSelection,
  discoverEntries,
  discoverPresentationSpaces,
  probeHostAvailability,
  probeService,
  readServiceLogs,
  resolvePresentationPreview,
  sendServiceInput,
  spawnService,
  stopServiceSlot,
  type SubprocessRunner,
} from './driver.js'
import type { LaunchProposalBroker } from './broker.js'
import {
  DEFAULT_LOG_LINES,
  MAX_LOG_LINES,
  isValidServiceName,
  type DiscoveredEntry,
  type HostCandidate,
  type HostPresentationSpaces,
  type HostStatusItem,
  type LaunchDecision,
  type LaunchIntent,
  type LaunchProposal,
  type PlacementPreview,
  type RecommendedPlacement,
  type RuntimeSettings,
} from './protocol.js'
import type { ServiceLease, ServicePreference, ServiceStore, WorkspaceRecord } from './store.js'
import {
  canonicalizePath,
  createLeaseNonce,
  defaultPm2Home,
  defaultUserShell,
  expandText,
  isWithinWorkspace,
  makeServiceTitle,
  resolveWorkspaceSubpath,
  sanitizeSlotId,
  workspaceKeyOf,
  wrapCommandWithExitSentinel,
  type TemplateVars,
} from './template.js'

export interface ManagedServiceView {
  readonly name: string
  readonly host: string
  readonly hostLabel: string
  readonly handle: string
  readonly locationHint: string
  readonly command: string
  readonly cwd: string
  readonly startedAt: number
}

export interface ExitedServiceView {
  readonly name: string
  readonly host: string
  readonly handle: string
  readonly exitCode?: number
}

export interface WorkspaceListResult {
  readonly workspace: string
  readonly running: readonly ManagedServiceView[]
  readonly recentlyExited: readonly ExitedServiceView[]
  readonly discovered: readonly DiscoveredEntry[]
  readonly hiddenOtherWorkspaceCount: number
  readonly preferences?: readonly ServicePreference[]
  readonly hosts: readonly HostStatusItem[]
}

export interface EnsureServiceInput {
  readonly name: string
  readonly command?: string
  readonly cwd?: string
  readonly recommendedHost?: string
  readonly recommendedPlacement?: RecommendedPlacement
  readonly restart?: boolean
  readonly readyPattern?: string
  readonly readyTimeoutMs?: number
}

export type EnsureServiceResult =
  | {
      readonly status: 'already_running'
      readonly name: string
      readonly host: string
      readonly hostLabel: string
      readonly handle: string
      readonly locationHint: string
      readonly command: string
      readonly cwd: string
      readonly startedAt: number
      readonly logs: string
    }
  | {
      readonly status: 'started'
      readonly readiness: 'matched' | 'alive_after_window'
      readonly name: string
      readonly host: string
      readonly hostLabel: string
      readonly handle: string
      readonly locationHint: string
      readonly command: string
      readonly cwd: string
      readonly startedAt: number
      readonly logs: string
      readonly modifiedByUser: boolean
    }
  | {
      readonly status: 'failed'
      readonly name: string
      readonly host: string
      readonly hostLabel: string
      readonly handle: string
      readonly locationHint: string
      readonly command: string
      readonly cwd: string
      readonly exitCode?: number
      readonly logs: string
      readonly message: string
    }
  | {
      readonly status: 'needs_placement_suggestion'
      readonly intent: LaunchIntent
      readonly name: string
      readonly host: string
      readonly hostLabel: string
      readonly command: string
      readonly cwd: string
      readonly presentation: HostPresentationSpaces
      readonly activeEntries: readonly DiscoveredEntry[]
    }
  | {
      readonly status: 'cancelled'
      readonly name: string
      readonly reason?: string
    }

export interface ReadLogsResult {
  readonly status: 'running' | 'stopped' | 'not_found'
  readonly name: string
  readonly host?: string
  readonly hostLabel?: string
  readonly handle?: string
  readonly locationHint?: string
  readonly exitCode?: number
  readonly logs: string
}

export interface StopServiceResult {
  readonly status: 'stopped' | 'not_running'
  readonly name: string
  readonly host?: string
  readonly handle?: string
}

export interface SendServiceResult {
  readonly status: 'sent'
  readonly name: string
  readonly host: string
  readonly handle: string
  readonly logs: string
}

export interface ServiceManagerOptions {
  readonly pollIntervalMs?: number
  readonly sendSettleMs?: number
  readonly now?: () => number
  readonly shell?: string
  readonly pm2Home?: string
}

const DEFAULT_POLL_INTERVAL_MS = 350
const DEFAULT_SEND_SETTLE_MS = 250

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class ServiceManager {
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly placementGrants = new Map<string, string>()
  private readonly pollIntervalMs: number
  private readonly sendSettleMs: number
  private readonly now: () => number
  private readonly shell: string
  private readonly pm2Home: string

  constructor(
    private readonly baseConfig: ByoServiceHostsConfig,
    private readonly runner: SubprocessRunner,
    private readonly store: ServiceStore,
    private readonly broker: Pick<LaunchProposalBroker, 'request'>,
    options: ServiceManagerOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.sendSettleMs = options.sendSettleMs ?? DEFAULT_SEND_SETTLE_MS
    this.now = options.now ?? (() => Date.now())
    this.shell = options.shell ?? defaultUserShell()
    this.pm2Home = options.pm2Home ?? defaultPm2Home()
  }

  getEnabledHosts(): readonly HostProfile[] {
    return this.baseConfig.hosts.filter(host => host.enabled)
  }

  hasInteractiveSendHost(): boolean {
    return this.getEnabledHosts().some(host => host.send !== undefined)
  }

  getProfile(hostId: string): HostProfile | undefined {
    return this.baseConfig.hosts.find(host => host.id === hostId)
  }

  getEffectiveSettings(): RuntimeSettings {
    const override = this.store.getSettingsOverride()
    const preferred = override.preferredHost ?? this.baseConfig.preferredHost
    const validPreferred = preferred !== '' && this.baseConfig.hosts.some(h => h.id === preferred && h.enabled)
      ? preferred
      : ''
    return {
      decisionMode: override.decisionMode ?? this.baseConfig.decisionMode,
      preferredHost: validPreferred,
      readinessWindowMs: override.readinessWindowMs ?? this.baseConfig.readinessWindowMs,
    }
  }

  async updateSettings(patch: Partial<RuntimeSettings>): Promise<RuntimeSettings> {
    const validated: Partial<RuntimeSettings> = {
      ...(patch.decisionMode === undefined ? {} : { decisionMode: validateDecisionMode(patch.decisionMode) }),
      ...(patch.readinessWindowMs === undefined ? {} : { readinessWindowMs: validateReadinessWindowMs(patch.readinessWindowMs) }),
      ...(patch.preferredHost === undefined ? {} : { preferredHost: this.validatePreferredHost(patch.preferredHost) }),
    }
    await this.store.saveSettingsOverride(validated)
    return this.getEffectiveSettings()
  }

  private validatePreferredHost(hostId: string): string {
    const trimmed = hostId.trim()
    if (trimmed === '') return ''
    const found = this.getProfile(trimmed)
    if (found === undefined || !found.enabled) {
      throw new Error(`preferredHost "${trimmed}" is not an enabled service host`)
    }
    return trimmed
  }

  private async withSlotLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => {
      release = resolve
    })
    const queued = previous.then(() => current)
    this.locks.set(lockKey, queued)
    await previous
    try {
      return await task()
    } finally {
      release()
      if (this.locks.get(lockKey) === queued) {
        this.locks.delete(lockKey)
      }
    }
  }

  /** Actively probe every enabled host's 3-state availability (`active` / `ready` / `unavailable`). */
  async probeHosts(signal?: AbortSignal): Promise<readonly HostStatusItem[]> {
    const enabled = this.getEnabledHosts()
    return Promise.all(enabled.map(async profile => {
      const result = await probeHostAvailability(this.runner, profile, signal, this.pm2Home)
      return {
        id: profile.id,
        label: profile.label,
        launchMode: profile.launchMode,
        formSummary: profile.formSummary,
        availability: result.availability,
        available: result.availability !== 'unavailable',
        ...(result.reason === undefined ? {} : { unavailableReason: result.reason }),
        ...(profile.presentation === undefined
          ? {}
          : { surfaceLabel: profile.presentation.surfaceLabel ?? profile.label }),
      }
    }))
  }

  /**
   * Preview the placement target for a host with `presentation`, without spawning.
   * Returns undefined when the host does not present terminals in an app surface.
   */
  async previewPlacement(
    workspaceRoot: string,
    hostId: string,
    name: string,
    cwdSubpath: string | undefined,
    signal?: AbortSignal,
  ): Promise<PlacementPreview | undefined> {
    if (!isValidServiceName(name)) {
      throw new Error(`service name "${name}" must match /^[a-z][a-z0-9-]{0,31}$/`)
    }
    const profile = this.getProfile(hostId)
    if (profile === undefined || !profile.enabled || profile.presentation === undefined) return undefined
    const workspaceReal = canonicalizePath(workspaceRoot)
    const wsKey = workspaceKeyOf(workspaceReal)
    const { absoluteCwd } = resolveWorkspaceSubpath(workspaceReal, cwdSubpath)
    const vars: TemplateVars = {
      id: sanitizeSlotId(workspaceReal, name),
      name,
      title: makeServiceTitle(workspaceReal, name),
      cwd: absoluteCwd,
      shell: this.shell,
      workspaceKey: wsKey.slice(0, 12),
    }
    return await resolvePresentationPreview(this.runner, profile, vars, absoluteCwd, signal)
  }

  private leaseVars(workspaceReal: string, lease: ServiceLease): TemplateVars {
    return {
      id: sanitizeSlotId(workspaceReal, lease.name),
      name: lease.name,
      title: makeServiceTitle(workspaceReal, lease.name),
      cwd: lease.cwd,
      shell: this.shell,
      command: lease.command,
      handle: lease.handle,
      pm2Home: this.pm2Home,
    }
  }

  private formatLocationHint(profile: HostProfile, vars: TemplateVars): string {
    return expandText(profile.locationHint, vars)
  }

  private matchesManagedLease(entry: DiscoveredEntry, running: readonly ManagedServiceView[]): boolean {
    return running.some(lease => (
      lease.host === entry.hostId
      && (lease.handle === entry.handle
        || entry.container === lease.handle
        || entry.handle.startsWith(`${lease.handle}:`))
    ))
  }

  /**
   * Minimal read-only workspace inspection:
   * - actively probes every enabled host (`active` / `ready` / `unavailable`);
   * - probes existing recorded workspace leases and prunes dead ones;
   * - runs optional `discover` ONLY on `active` hosts and exposes only unmanaged
   *   entries whose normalized `cwd` lies inside `workspaceRoot`.
   */
  async listWorkspace(
    workspaceRoot: string,
    options: { readonly includePreferences?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<WorkspaceListResult> {
    const workspaceReal = canonicalizePath(workspaceRoot)
    const wsKey = workspaceKeyOf(workspaceReal)
    const record = this.store.getWorkspace(wsKey, workspaceReal)
    const hosts = await this.probeHosts(options.signal)

    const running: ManagedServiceView[] = []
    const recentlyExited: ExitedServiceView[] = []
    let leasesMutated = false
    const survivingLeases: Record<string, ServiceLease> = { ...record.leases }

    await Promise.all(Object.values(record.leases).map(async lease => {
      const profile = this.getProfile(lease.hostId)
      if (profile === undefined) {
        delete survivingLeases[lease.name]
        leasesMutated = true
        recentlyExited.push({ name: lease.name, host: lease.hostId, handle: lease.handle })
        return
      }
      const vars = this.leaseVars(workspaceReal, lease)
      const check = await probeService(this.runner, profile, vars, lease.cwd, lease.nonce, options.signal)
      if (check.alive) {
        running.push({
          name: lease.name,
          host: profile.id,
          hostLabel: profile.label,
          handle: lease.handle,
          locationHint: this.formatLocationHint(profile, vars),
          command: lease.command,
          cwd: lease.cwd,
          startedAt: lease.startedAt,
        })
      } else {
        delete survivingLeases[lease.name]
        leasesMutated = true
        recentlyExited.push({
          name: lease.name,
          host: profile.id,
          handle: lease.handle,
          ...(check.exitCode === undefined ? {} : { exitCode: check.exitCode }),
        })
      }
    }))

    if (leasesMutated) {
      await this.store.saveWorkspace(wsKey, { ...record, leases: survivingLeases })
    }

    const enabledById = new Map(this.getEnabledHosts().map(h => [h.id, h]))
    const discoveredBatches = await Promise.all(hosts.map(async hostStatus => {
      const profile = enabledById.get(hostStatus.id)
      if (profile === undefined) return []
      return discoverEntries(this.runner, profile, hostStatus.availability, options.signal)
    }))

    const discovered: DiscoveredEntry[] = []
    let hiddenOtherWorkspaceCount = 0
    for (const entry of discoveredBatches.flat()) {
      if (this.matchesManagedLease(entry, running)) continue
      if (isWithinWorkspace(entry.cwd, workspaceReal)) {
        discovered.push(entry)
      } else {
        hiddenOtherWorkspaceCount += 1
      }
    }

    running.sort((a, b) => a.name.localeCompare(b.name))
    recentlyExited.sort((a, b) => a.name.localeCompare(b.name))

    return {
      workspace: workspaceReal,
      running,
      recentlyExited,
      discovered,
      hiddenOtherWorkspaceCount,
      ...(options.includePreferences === false ? {} : { preferences: Object.values(record.preferences) }),
      hosts,
    }
  }

  private pickRecommendedHostId(
    hosts: readonly HostStatusItem[],
    callRecommended: string | undefined,
    preferenceHostId: string | undefined,
    settingsPreferred: string,
  ): string | undefined {
    const isAvailable = (id: string | undefined): id is string =>
      id !== undefined && id !== '' && hosts.some(h => h.id === id && h.available)

    if (isAvailable(callRecommended)) return callRecommended
    if (isAvailable(preferenceHostId)) return preferenceHostId
    if (isAvailable(settingsPreferred)) return settingsPreferred
    const firstActive = hosts.find(h => h.availability === 'active')
    if (firstActive !== undefined) return firstActive.id
    const firstReady = hosts.find(h => h.availability === 'ready')
    return firstReady?.id
  }

  private async buildLaunchProposal(
    workspaceReal: string,
    wsKey: string,
    sessionId: string,
    record: WorkspaceRecord,
    call: EnsureServiceInput,
    intent: LaunchIntent,
    signal?: AbortSignal,
  ): Promise<LaunchProposal> {
    const settings = this.getEffectiveSettings()
    const pref = record.preferences[call.name]
    const recommendedCommand = call.command?.trim() || pref?.command
    if (recommendedCommand === undefined || recommendedCommand === '') {
      throw new Error(
        `command is required to start service "${call.name}" (no previous command recorded in this workspace)`,
      )
    }
    const { normalizedSubpath } = resolveWorkspaceSubpath(workspaceReal, call.cwd ?? pref?.cwdSubpath)
    const hostStatuses = await this.probeHosts(signal)
    const recommendedHostId = this.pickRecommendedHostId(
      hostStatuses,
      call.recommendedHost,
      pref?.hostId,
      settings.preferredHost,
    )
    const candidates: HostCandidate[] = hostStatuses.map(item => ({
      ...item,
      recommended: recommendedHostId !== undefined && item.id === recommendedHostId,
    }))
    const grantKey = `${sessionId}:${wsKey}`
    const includeRecommendedPlacement = settings.decisionMode === 'ask'
      && call.recommendedPlacement !== undefined
      && recommendedHostId !== undefined
      && this.placementGrants.get(grantKey) === recommendedHostId

    return {
      proposalId: randomUUID(),
      sessionId,
      workspacePath: workspaceReal,
      intent,
      recommendedName: call.name,
      ...(recommendedHostId === undefined ? {} : { recommendedHostId }),
      recommendedCommand,
      recommendedCwd: normalizedSubpath,
      ...(includeRecommendedPlacement ? { recommendedPlacement: call.recommendedPlacement } : {}),
      candidates,
      createdAt: this.now(),
    }
  }

  async ensureService(
    workspaceRoot: string,
    sessionId: string,
    call: EnsureServiceInput,
    options: { readonly isApprovalNever?: () => boolean; readonly signal?: AbortSignal } = {},
  ): Promise<EnsureServiceResult> {
    if (!isValidServiceName(call.name)) {
      throw new Error(`service name "${call.name}" must match /^[a-z][a-z0-9-]{0,31}$/`)
    }
    const readyRegex = call.readyPattern === undefined ? undefined : new RegExp(call.readyPattern)
    const workspaceReal = canonicalizePath(workspaceRoot)
    const wsKey = workspaceKeyOf(workspaceReal)

    // Pre-check existing lease under the initial name lock; release lock before
    // waiting on interactive user input so other operations on this workspace remain responsive.
    const preCheck = await this.withSlotLock(`${wsKey}:${call.name}`, async () => {
      const record = this.store.getWorkspace(wsKey, workspaceReal)
      const existing = record.leases[call.name]
      if (existing === undefined) return { record, intent: 'start' as LaunchIntent }
      const profile = this.getProfile(existing.hostId)
      if (profile === undefined) {
        const leases = { ...record.leases }
        delete leases[call.name]
        const nextRecord = { ...record, leases }
        await this.store.saveWorkspace(wsKey, nextRecord)
        return { record: nextRecord, intent: 'start' as LaunchIntent }
      }
      const vars = this.leaseVars(workspaceReal, existing)
      const probe = await probeService(this.runner, profile, vars, existing.cwd, existing.nonce, options.signal)
      if (!probe.alive) {
        const leases = { ...record.leases }
        delete leases[call.name]
        const nextRecord = { ...record, leases }
        await this.store.saveWorkspace(wsKey, nextRecord)
        return { record: nextRecord, intent: 'start' as LaunchIntent }
      }
      const requestedCmd = call.command?.trim()
      const sameCommand = requestedCmd === undefined || requestedCmd === '' || requestedCmd === existing.command
      const requestedSubpath = call.cwd === undefined
        ? undefined
        : resolveWorkspaceSubpath(workspaceReal, call.cwd).absoluteCwd
      const sameCwd = requestedSubpath === undefined || requestedSubpath === existing.cwd
      if (!call.restart && sameCommand && sameCwd) {
        let logs = ''
        try {
          logs = await readServiceLogs(this.runner, profile, vars, existing.cwd, 30, options.signal)
        } catch {
          // Best-effort log preview on already_running hit.
        }
        return {
          alreadyRunning: {
            status: 'already_running' as const,
            name: existing.name,
            host: profile.id,
            hostLabel: profile.label,
            handle: existing.handle,
            locationHint: this.formatLocationHint(profile, vars),
            command: existing.command,
            cwd: existing.cwd,
            startedAt: existing.startedAt,
            logs,
          },
        }
      }
      const intent: LaunchIntent = call.restart ? 'restart' : 'replace'
      return { record, intent }
    })

    if ('alreadyRunning' in preCheck && preCheck.alreadyRunning !== undefined) {
      return preCheck.alreadyRunning
    }

    const proposal = await this.buildLaunchProposal(
      workspaceReal,
      wsKey,
      sessionId,
      preCheck.record,
      call,
      preCheck.intent,
      options.signal,
    )
    const settings = this.getEffectiveSettings()
    const grantKey = `${sessionId}:${wsKey}`

    let decision: LaunchDecision
    if (settings.decisionMode === 'auto') {
      if (proposal.recommendedHostId === undefined) {
        const summary = proposal.candidates
          .map(c => `${c.label}: ${c.unavailableReason ?? 'unavailable'}`)
          .join('; ')
        throw new Error(`no available service host found (${summary || 'no enabled hosts'})`)
      }
      decision = {
        proposalId: proposal.proposalId,
        action: 'confirm',
        name: proposal.recommendedName,
        hostId: proposal.recommendedHostId,
        command: proposal.recommendedCommand,
        cwd: proposal.recommendedCwd,
      }
    } else {
      if (options.isApprovalNever?.() === true) {
        throw new Error(
          'Session approval policy is "never"; cannot prompt for service launch scheme while decisionMode is "ask".',
        )
      }
      try {
        decision = await this.broker.request(proposal, options.signal)
      } catch (error) {
        this.placementGrants.delete(grantKey)
        throw error
      }
    }

    if (decision.action === 'cancel') {
      this.placementGrants.delete(grantKey)
      return {
        status: 'cancelled',
        name: call.name,
        ...(decision.reason === undefined ? {} : { reason: decision.reason }),
      }
    }

    if (decision.action === 'suggest_placement') {
      if (!isValidServiceName(decision.name)) {
        throw new Error(`service name "${decision.name}" must match /^[a-z][a-z0-9-]{0,31}$/`)
      }
      const suggestProfile = this.getProfile(decision.hostId)
      if (suggestProfile === undefined || !suggestProfile.enabled) {
        throw new Error(`service host "${decision.hostId}" is not configured or enabled`)
      }
      const suggestCandidate = proposal.candidates.find(c => c.id === decision.hostId)
      if (suggestCandidate !== undefined && !suggestCandidate.available) {
        throw new Error(
          `service host "${suggestProfile.label}" is unavailable: ${suggestCandidate.unavailableReason ?? 'not ready'}`,
        )
      }
      if (suggestProfile.presentation === undefined) {
        throw new Error(`service host "${suggestProfile.label}" does not support placement suggestions`)
      }
      const draftCommand = decision.command.trim()
      if (draftCommand === '') throw new Error('command must be a non-empty string')
      const { normalizedSubpath: draftSubpath } = resolveWorkspaceSubpath(workspaceReal, decision.cwd)
      const presentation = await discoverPresentationSpaces(
        this.runner,
        suggestProfile,
        workspaceReal,
        options.signal,
      )
      if (presentation === undefined) {
        throw new Error(`service host "${suggestProfile.label}" does not support placement suggestions`)
      }
      const availability = suggestCandidate?.availability ?? 'ready'
      const activeEntries = await discoverEntries(
        this.runner,
        suggestProfile,
        availability,
        options.signal,
      )
      this.placementGrants.set(grantKey, suggestProfile.id)
      return {
        status: 'needs_placement_suggestion',
        intent: proposal.intent,
        name: decision.name,
        host: suggestProfile.id,
        hostLabel: suggestProfile.label,
        command: draftCommand,
        cwd: draftSubpath,
        presentation,
        activeEntries,
      }
    }

    this.placementGrants.delete(grantKey)

    if (!isValidServiceName(decision.name)) {
      throw new Error(`confirmed service name "${decision.name}" must match /^[a-z][a-z0-9-]{0,31}$/`)
    }
    const targetProfile = this.getProfile(decision.hostId)
    if (targetProfile === undefined || !targetProfile.enabled) {
      throw new Error(`confirmed service host "${decision.hostId}" is not configured or enabled`)
    }
    const confirmedCandidate = proposal.candidates.find(c => c.id === decision.hostId)
    if (confirmedCandidate !== undefined && !confirmedCandidate.available) {
      throw new Error(
        `confirmed service host "${targetProfile.label}" is unavailable: ${confirmedCandidate.unavailableReason ?? 'not ready'}`,
      )
    }
    const finalCommand = decision.command.trim()
    if (finalCommand === '') throw new Error('confirmed command must be a non-empty string')
    const { absoluteCwd: finalCwd, normalizedSubpath: finalSubpath } = resolveWorkspaceSubpath(
      workspaceReal,
      decision.cwd,
    )
    const modifiedByUser = settings.decisionMode === 'ask' && (
      decision.name !== proposal.recommendedName
      || decision.hostId !== proposal.recommendedHostId
      || finalCommand !== proposal.recommendedCommand
      || finalSubpath !== proposal.recommendedCwd
    )

    if (decision.placement !== undefined) {
      if (targetProfile.presentation === undefined) {
        throw new Error(`service host "${targetProfile.label}" does not support choosing an opening location`)
      }
      const preview = await this.previewPlacement(
        workspaceReal,
        targetProfile.id,
        decision.name,
        finalSubpath,
        options.signal,
      )
      if (preview === undefined) {
        throw new Error(`service host "${targetProfile.label}" cannot preview an opening location`)
      }
      applyPlacementSelection(preview, decision.placement)
    }

    const readinessBudgetMs = call.readyTimeoutMs === undefined
      ? settings.readinessWindowMs
      : validateReadinessWindowMs(call.readyTimeoutMs, 'readyTimeoutMs')

    return this.withSlotLock(`${wsKey}:${decision.name}`, async () => {
      const currentRecord = this.store.getWorkspace(wsKey, workspaceReal)
      const previousLease = currentRecord.leases[decision.name]
      let justStoppedSameHost = false
      if (previousLease !== undefined) {
        const prevProfile = this.getProfile(previousLease.hostId)
        if (prevProfile !== undefined) {
          try {
            await stopServiceSlot(
              this.runner,
              prevProfile,
              this.leaseVars(workspaceReal, previousLease),
              previousLease.cwd,
              options.signal,
            )
            justStoppedSameHost = prevProfile.id === targetProfile.id
          } catch {
            // Previous slot may already have exited; continue with fresh spawn.
          }
        }
      }

      const nonce = createLeaseNonce()
      const slotId = sanitizeSlotId(workspaceReal, decision.name)
      const title = makeServiceTitle(workspaceReal, decision.name)
      const wrappedCommand = targetProfile.launchMode === 'shell' && targetProfile.exitSentinel
        ? wrapCommandWithExitSentinel(finalCommand, nonce)
        : finalCommand
      const baseVars: TemplateVars = {
        id: slotId,
        name: decision.name,
        title,
        cwd: finalCwd,
        shell: this.shell,
        command: finalCommand,
        wrappedCommand,
        pm2Home: this.pm2Home,
        workspaceKey: wsKey.slice(0, 12),
      }

      const { handle } = await spawnService(this.runner, targetProfile, baseVars, finalCwd, {
        cleanupExisting: !justStoppedSameHost,
        signal: options.signal,
        ...(decision.placement === undefined ? {} : { placement: decision.placement }),
      })

      const startedAt = this.now()
      const lease: ServiceLease = {
        name: decision.name,
        hostId: targetProfile.id,
        handle,
        nonce,
        command: finalCommand,
        cwd: finalCwd,
        startedAt,
      }
      const fullVars: TemplateVars = { ...baseVars, handle }
      const locationHint = this.formatLocationHint(targetProfile, fullVars)

      await this.store.saveWorkspace(wsKey, {
        ...currentRecord,
        leases: { ...currentRecord.leases, [decision.name]: lease },
      })

      const cleanupHalfStarted = async (): Promise<void> => {
        try {
          await stopServiceSlot(this.runner, targetProfile, fullVars, finalCwd, AbortSignal.timeout(3_000))
        } catch {
          // Best-effort cleanup on abort.
        }
        const latest = this.store.getWorkspace(wsKey, workspaceReal)
        const nextLeases = { ...latest.leases }
        if (nextLeases[decision.name]?.nonce === nonce) {
          delete nextLeases[decision.name]
          await this.store.saveWorkspace(wsKey, { ...latest, leases: nextLeases })
        }
      }

      const deadline = this.now() + readinessBudgetMs
      while (true) {
        if (options.signal?.aborted) {
          await cleanupHalfStarted()
          throw new Error('Service startup was aborted during the readiness observation window.')
        }

        const probe = await probeService(this.runner, targetProfile, fullVars, finalCwd, nonce, options.signal)
        if (!probe.alive) {
          let crashLogs = ''
          try {
            crashLogs = await readServiceLogs(this.runner, targetProfile, fullVars, finalCwd, 60)
          } catch {
            // Host pane may have closed before logs could be captured.
          }
          const latest = this.store.getWorkspace(wsKey, workspaceReal)
          const nextLeases = { ...latest.leases }
          if (nextLeases[decision.name]?.nonce === nonce) {
            delete nextLeases[decision.name]
            await this.store.saveWorkspace(wsKey, { ...latest, leases: nextLeases })
          }
          return {
            status: 'failed',
            name: decision.name,
            host: targetProfile.id,
            hostLabel: targetProfile.label,
            handle,
            locationHint,
            command: finalCommand,
            cwd: finalCwd,
            ...(probe.exitCode === undefined ? {} : { exitCode: probe.exitCode }),
            logs: crashLogs,
            message: `Service "${decision.name}" exited during startup readiness window.`,
          }
        }

        if (readyRegex !== undefined) {
          try {
            const currentLogs = await readServiceLogs(this.runner, targetProfile, fullVars, finalCwd, 60, options.signal)
            if (readyRegex.test(currentLogs)) {
              await this.persistPreference(wsKey, workspaceReal, {
                name: decision.name,
                hostId: targetProfile.id,
                command: finalCommand,
                cwdSubpath: finalSubpath,
                updatedAt: this.now(),
              })
              return {
                status: 'started',
                readiness: 'matched',
                name: decision.name,
                host: targetProfile.id,
                hostLabel: targetProfile.label,
                handle,
                locationHint,
                command: finalCommand,
                cwd: finalCwd,
                startedAt,
                logs: currentLogs,
                modifiedByUser,
              }
            }
          } catch {
            // Ignore transient log read errors while process is initializing.
          }
        }

        const remaining = deadline - this.now()
        if (remaining <= 0) break
        await sleep(Math.min(this.pollIntervalMs, remaining), options.signal)
      }

      if (options.signal?.aborted) {
        await cleanupHalfStarted()
        throw new Error('Service startup was aborted during the readiness observation window.')
      }

      // Final liveness verification at end of readiness window.
      const finalProbe = await probeService(this.runner, targetProfile, fullVars, finalCwd, nonce, options.signal)
      let tail = ''
      try {
        tail = await readServiceLogs(this.runner, targetProfile, fullVars, finalCwd, 40, options.signal)
      } catch {
        // Best-effort tail preview.
      }
      if (!finalProbe.alive) {
        const latest = this.store.getWorkspace(wsKey, workspaceReal)
        const nextLeases = { ...latest.leases }
        if (nextLeases[decision.name]?.nonce === nonce) {
          delete nextLeases[decision.name]
          await this.store.saveWorkspace(wsKey, { ...latest, leases: nextLeases })
        }
        return {
          status: 'failed',
          name: decision.name,
          host: targetProfile.id,
          hostLabel: targetProfile.label,
          handle,
          locationHint,
          command: finalCommand,
          cwd: finalCwd,
          ...(finalProbe.exitCode === undefined ? {} : { exitCode: finalProbe.exitCode }),
          logs: tail,
          message: `Service "${decision.name}" exited before the readiness window completed.`,
        }
      }

      await this.persistPreference(wsKey, workspaceReal, {
        name: decision.name,
        hostId: targetProfile.id,
        command: finalCommand,
        cwdSubpath: finalSubpath,
        updatedAt: this.now(),
      })

      return {
        status: 'started',
        readiness: 'alive_after_window',
        name: decision.name,
        host: targetProfile.id,
        hostLabel: targetProfile.label,
        handle,
        locationHint,
        command: finalCommand,
        cwd: finalCwd,
        startedAt,
        logs: tail,
        modifiedByUser,
      }
    })
  }

  private async persistPreference(
    wsKey: string,
    workspaceReal: string,
    pref: ServicePreference,
  ): Promise<void> {
    const latest = this.store.getWorkspace(wsKey, workspaceReal)
    await this.store.saveWorkspace(wsKey, {
      ...latest,
      preferences: { ...latest.preferences, [pref.name]: pref },
    })
  }

  async readLogs(
    workspaceRoot: string,
    name: string,
    requestedLines: number = DEFAULT_LOG_LINES,
    signal?: AbortSignal,
  ): Promise<ReadLogsResult> {
    if (!isValidServiceName(name)) {
      throw new Error(`service name "${name}" must match /^[a-z][a-z0-9-]{0,31}$/`)
    }
    const lines = Math.max(1, Math.min(MAX_LOG_LINES, Math.trunc(requestedLines)))
    const workspaceReal = canonicalizePath(workspaceRoot)
    const wsKey = workspaceKeyOf(workspaceReal)
    const record = this.store.getWorkspace(wsKey, workspaceReal)
    const lease = record.leases[name]
    if (lease === undefined) {
      return { status: 'not_found', name, logs: '' }
    }
    const profile = this.getProfile(lease.hostId)
    if (profile === undefined) {
      return { status: 'not_found', name, logs: '' }
    }
    const vars = this.leaseVars(workspaceReal, lease)
    const locationHint = this.formatLocationHint(profile, vars)
    const probe = await probeService(this.runner, profile, vars, lease.cwd, lease.nonce, signal)
    let logs = ''
    try {
      logs = await readServiceLogs(this.runner, profile, vars, lease.cwd, lines, signal)
    } catch {
      // If the host slot was closed externally, logs may no longer exist.
    }
    if (!probe.alive) {
      const nextLeases = { ...record.leases }
      delete nextLeases[name]
      await this.store.saveWorkspace(wsKey, { ...record, leases: nextLeases })
      return {
        status: 'stopped',
        name,
        host: profile.id,
        hostLabel: profile.label,
        handle: lease.handle,
        locationHint,
        ...(probe.exitCode === undefined ? {} : { exitCode: probe.exitCode }),
        logs,
      }
    }
    return {
      status: 'running',
      name,
      host: profile.id,
      hostLabel: profile.label,
      handle: lease.handle,
      locationHint,
      logs,
    }
  }

  async stopService(
    workspaceRoot: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<StopServiceResult> {
    if (!isValidServiceName(name)) {
      throw new Error(`service name "${name}" must match /^[a-z][a-z0-9-]{0,31}$/`)
    }
    const workspaceReal = canonicalizePath(workspaceRoot)
    const wsKey = workspaceKeyOf(workspaceReal)
    return this.withSlotLock(`${wsKey}:${name}`, async () => {
      const record = this.store.getWorkspace(wsKey, workspaceReal)
      const lease = record.leases[name]
      if (lease === undefined) {
        return { status: 'not_running', name }
      }
      const profile = this.getProfile(lease.hostId)
      if (profile !== undefined) {
        try {
          await stopServiceSlot(this.runner, profile, this.leaseVars(workspaceReal, lease), lease.cwd, signal)
        } catch {
          // Slot may already have been closed externally; still clean up the soft lease.
        }
      }
      const nextLeases = { ...record.leases }
      delete nextLeases[name]
      await this.store.saveWorkspace(wsKey, { ...record, leases: nextLeases })
      return { status: 'stopped', name, host: lease.hostId, handle: lease.handle }
    })
  }

  async sendInput(
    workspaceRoot: string,
    name: string,
    input: string,
    signal?: AbortSignal,
  ): Promise<SendServiceResult> {
    if (!isValidServiceName(name)) {
      throw new Error(`service name "${name}" must match /^[a-z][a-z0-9-]{0,31}$/`)
    }
    const workspaceReal = canonicalizePath(workspaceRoot)
    const wsKey = workspaceKeyOf(workspaceReal)
    const record = this.store.getWorkspace(wsKey, workspaceReal)
    const lease = record.leases[name]
    if (lease === undefined) {
      throw new Error(`service "${name}" is not running in this workspace`)
    }
    const profile = this.getProfile(lease.hostId)
    if (profile === undefined) {
      throw new Error(`host "${lease.hostId}" for service "${name}" is no longer configured`)
    }
    const vars = this.leaseVars(workspaceReal, lease)
    const probe = await probeService(this.runner, profile, vars, lease.cwd, lease.nonce, signal)
    if (!probe.alive) {
      const nextLeases = { ...record.leases }
      delete nextLeases[name]
      await this.store.saveWorkspace(wsKey, { ...record, leases: nextLeases })
      throw new Error(`service "${name}" on ${profile.label} is no longer running`)
    }
    await sendServiceInput(this.runner, profile, vars, lease.cwd, input, signal)
    if (this.sendSettleMs > 0) await sleep(this.sendSettleMs, signal)
    let logs = ''
    try {
      logs = await readServiceLogs(this.runner, profile, vars, lease.cwd, 30, signal)
    } catch {
      // Best-effort tail read after sending input.
    }
    return { status: 'sent', name, host: profile.id, handle: lease.handle, logs }
  }
}
