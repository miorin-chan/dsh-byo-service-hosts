/**
 * Declarative Host Profile driver over an abstract `SubprocessRunner`.
 *
 * Contains zero preset-specific branches: every built-in preset (`herdr-core`,
 * `wezterm`, `tmux`, `pm2`) and user-defined custom profile executes through
 * the same primitives.
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import type {
  CommandStep,
  DiscoverJsonFields,
  DiscoverSpec,
  HostProfile,
  PresentationDiscoverSpec,
  ProbeSpec,
} from './config.js'
import type {
  DiscoveredEntry,
  HostAvailability,
  HostPresentationSpaces,
  PlacementPreview,
  PlacementSelection,
  PlacementSpaceOption,
  RecommendedPlacement,
} from './protocol.js'
import {
  canonicalizePath,
  createLeaseNonce,
  defaultPm2Home,
  expandArgv,
  expandText,
  isWithinWorkspace,
  normalizeDiscoveredCwd,
  parseExitSentinel,
  stripExitSentinels,
  tailLines,
  type TemplateVars,
} from './template.js'

export interface CommandExecutionResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

export interface SubprocessRunner {
  resolveExecutable(program: string): Promise<string | undefined>
  run(spec: {
    readonly argv: readonly string[]
    readonly cwd: string
    readonly timeoutMs: number
    readonly signal?: AbortSignal
  }): Promise<CommandExecutionResult>
  socketExists?(socketPath: string): Promise<boolean>
}

export interface AvailabilityResult {
  readonly availability: HostAvailability
  readonly reason?: string
}

export interface ServiceProbeResult {
  readonly alive: boolean
  readonly exitCode?: number
}

const DEFAULT_STEP_TIMEOUT_MS = 10_000
const DEFAULT_PROBE_TIMEOUT_MS = 3_000
const SENTINEL_PROBE_LINES = 40

async function defaultSocketExists(socketPath: string): Promise<boolean> {
  try {
    const info = await stat(socketPath)
    return info.isSocket() || info.isFile()
  } catch {
    return false
  }
}

function failureDetail(result: CommandExecutionResult): string {
  const detail = (result.stderr || result.stdout).trim()
  if (result.timedOut) return detail ? `timed out: ${detail}` : 'command timed out'
  if (detail !== '') return detail.split('\n')[0]!.slice(0, 200)
  return `exited with code ${String(result.exitCode ?? 'unknown')}`
}

async function runStep(
  runner: SubprocessRunner,
  step: CommandStep,
  vars: TemplateVars,
  cwd: string,
  signal?: AbortSignal,
): Promise<CommandExecutionResult> {
  const argv = expandArgv(step.argv, vars)
  const attempts = (step.retries ?? 0) + 1
  let last: CommandExecutionResult = { exitCode: 1, stdout: '', stderr: '' }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await runner.run({
      argv,
      cwd,
      timeoutMs: step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    if ((last.exitCode === 0 && !last.timedOut) || attempt === attempts - 1 || signal?.aborted) break
    await delay(step.retryDelayMs ?? 200, signal)
  }
  return last
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = (): void => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      finish()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function evaluateProbe(
  runner: SubprocessRunner,
  spec: ProbeSpec,
  vars: TemplateVars,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: boolean; readonly result: CommandExecutionResult }> {
  const argv = expandArgv(spec.argv, vars)
  const result = await runner.run({
    argv,
    cwd,
    timeoutMs: spec.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  })
  if (result.exitCode !== 0 || result.timedOut) return { ok: false, result }
  if (spec.stdoutRegex !== undefined) {
    const matched = new RegExp(spec.stdoutRegex).test(result.stdout.trim())
    return { ok: matched, result }
  }
  return { ok: true, result }
}

/**
 * Actively probe a single HostProfile's availability without waking cold
 * daemons: `resolveExecutable` -> `availabilityProbe` -> optional `activityProbe`.
 */
export async function probeHostAvailability(
  runner: SubprocessRunner,
  profile: HostProfile,
  signal?: AbortSignal,
  pm2Home: string = defaultPm2Home(),
): Promise<AvailabilityResult> {
  const resolved = await runner.resolveExecutable(profile.cli)
  if (resolved === undefined || resolved === '') {
    return {
      availability: 'unavailable',
      reason: `"${profile.cli}" not found on PATH`,
    }
  }

  const probeVars: TemplateVars = { pm2Home }
  let availCheck: { readonly ok: boolean; readonly result: CommandExecutionResult }
  try {
    availCheck = await evaluateProbe(runner, profile.availabilityProbe, probeVars, homedir(), signal)
  } catch (error) {
    return {
      availability: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  if (!availCheck.ok) {
    return {
      availability: 'unavailable',
      reason: failureDetail(availCheck.result),
    }
  }

  if (profile.activityProbe === undefined) {
    return { availability: 'active' }
  }

  if (profile.activityProbe.kind === 'socket') {
    const socketPath = expandText(profile.activityProbe.path, probeVars)
    const exists = await (runner.socketExists ?? defaultSocketExists)(socketPath)
    return { availability: exists ? 'active' : 'ready' }
  }

  try {
    const activeCheck = await evaluateProbe(runner, profile.activityProbe.probe, probeVars, homedir(), signal)
    return { availability: activeCheck.ok ? 'active' : 'ready' }
  } catch {
    return { availability: 'ready' }
  }
}

function getDotPath(obj: unknown, dotPath: string): unknown {
  let cur: unknown = obj
  for (const segment of dotPath.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[segment]
  }
  return cur
}

function coerceFieldValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (Array.isArray(value)) {
    const parts = value
      .map(item => (typeof item === 'string' || typeof item === 'number' ? String(item) : ''))
      .filter(item => item !== '')
    return parts.length > 0 ? parts.join(' ') : undefined
  }
  return undefined
}

function readFirstField(obj: Record<string, unknown>, paths: readonly string[] | undefined): string | undefined {
  if (paths === undefined) return undefined
  for (const path of paths) {
    const value = coerceFieldValue(getDotPath(obj, path))
    if (value !== undefined) return value
  }
  return undefined
}

interface DiscoveredTab {
  readonly id: string
  readonly name?: string
}

interface DiscoveredContainer {
  readonly id: string
  readonly name?: string
  readonly folder: string
  readonly tabs: readonly DiscoveredTab[]
  readonly depth: number
}

function parseDiscoveredTabs(
  tabsValue: unknown,
  spec: PresentationDiscoverSpec,
): DiscoveredTab[] {
  if (!Array.isArray(tabsValue) || spec.tabsPath === undefined || spec.tabIdFields === undefined) return []
  const tabs: DiscoveredTab[] = []
  for (const raw of tabsValue) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const obj = raw as Record<string, unknown>
    const id = readFirstField(obj, spec.tabIdFields)
    if (id === undefined) continue
    const name = readFirstField(obj, spec.tabNameFields)
    tabs.push({ id, ...(name === undefined ? {} : { name }) })
  }
  return tabs
}

function parseLocalContainers(
  containers: readonly unknown[],
  spec: PresentationDiscoverSpec,
): DiscoveredContainer[] {
  const parsed: DiscoveredContainer[] = []
  for (const raw of containers) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const obj = raw as Record<string, unknown>
    if (spec.machineFields !== undefined && readFirstField(obj, spec.machineFields) !== undefined) continue
    const id = readFirstField(obj, spec.idFields)
    const folder = readFirstField(obj, spec.folderFields)
    if (id === undefined || folder === undefined) continue
    const folderCanon = canonicalizePath(folder)
    const name = readFirstField(obj, spec.nameFields)
    const tabsValue = spec.tabsPath === undefined ? undefined : getDotPath(obj, spec.tabsPath)
    parsed.push({
      id,
      folder: folderCanon,
      depth: folderCanon.length,
      tabs: parseDiscoveredTabs(tabsValue, spec),
      ...(name === undefined ? {} : { name }),
    })
  }
  return parsed
}

function toSpaceOptions(containers: readonly DiscoveredContainer[]): PlacementSpaceOption[] {
  return containers.map(container => ({
    id: container.id,
    ...(container.name === undefined ? {} : { name: container.name }),
    folder: container.folder,
    tabs: container.tabs.map(tab => ({
      id: tab.id,
      ...(tab.name === undefined ? {} : { name: tab.name }),
    })),
  }))
}

async function queryPresentationContainers(
  runner: SubprocessRunner,
  profile: HostProfile,
  vars: TemplateVars,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ readonly available: boolean; readonly containers: DiscoveredContainer[] }> {
  const spec = profile.presentation
  if (spec === undefined) return { available: false, containers: [] }
  try {
    const result = await runner.run({
      argv: expandArgv(spec.discover.argv, vars),
      cwd,
      timeoutMs: spec.discover.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.exitCode === 0 && !result.timedOut) {
      const parsed: unknown = JSON.parse(result.stdout)
      const containers = getDotPath(parsed, spec.discover.containersPath)
      if (Array.isArray(containers)) {
        return {
          available: true,
          containers: parseLocalContainers(containers, spec.discover),
        }
      }
    }
  } catch {
    // The host app is closed or unreachable: place the terminal in a fresh container.
  }
  return { available: false, containers: [] }
}

/** Read-only discovery of all local presentation spaces/tabs (e.g. `herdr-app ls`). */
export async function discoverPresentationSpaces(
  runner: SubprocessRunner,
  profile: HostProfile,
  cwd: string,
  signal?: AbortSignal,
): Promise<HostPresentationSpaces | undefined> {
  const spec = profile.presentation
  if (spec === undefined) return undefined
  const { available, containers } = await queryPresentationContainers(runner, profile, { cwd }, cwd, signal)
  return {
    hostId: profile.id,
    surfaceLabel: spec.surfaceLabel ?? profile.label,
    appAvailable: available,
    spaces: available ? toSpaceOptions(containers) : [],
  }
}

export async function resolvePresentationPreview(
  runner: SubprocessRunner,
  profile: HostProfile,
  vars: TemplateVars,
  cwd: string,
  signal?: AbortSignal,
): Promise<PlacementPreview | undefined> {
  const spec = profile.presentation
  if (spec === undefined) return undefined
  const { available, containers: localContainers } = await queryPresentationContainers(
    runner,
    profile,
    vars,
    cwd,
    signal,
  )
  const folder = canonicalizePath(vars.cwd ?? cwd)
  let matched: DiscoveredContainer | undefined
  for (const container of localContainers) {
    if (!isWithinWorkspace(folder, container.folder)) continue
    if (matched === undefined || container.depth > matched.depth) matched = container
  }
  const newContainerId = expandText(spec.newContainerId, vars)
  const containerId = matched?.id ?? newContainerId
  const leafVars: TemplateVars = { ...vars, container: containerId }
  const leafId = expandText(spec.leafId, leafVars)
  const tabName = expandText(spec.leafName ?? '{{title}}', { ...leafVars, leaf: leafId })
  const existingTab = matched?.tabs.find(tab => tab.id === leafId)
  const newSpace = {
    id: newContainerId,
    name: basename(folder) || folder,
    folder,
  }
  const newTab = { id: leafId, name: tabName }
  return {
    hostId: profile.id,
    surfaceLabel: spec.surfaceLabel ?? profile.label,
    appAvailable: available,
    space: {
      id: containerId,
      name: matched?.name ?? newSpace.name,
      mode: matched === undefined ? 'new' : 'existing',
      folder: matched?.folder ?? folder,
    },
    tab: existingTab === undefined
      ? { id: leafId, name: tabName, mode: 'new' }
      : {
          id: leafId,
          ...(existingTab.name === undefined ? {} : { name: existingTab.name }),
          mode: 'existing',
        },
    pane: { mode: 'new' },
    options: {
      spaces: available ? toSpaceOptions(localContainers) : [],
      newSpace,
      newTab,
    },
  }
}

/** Resolve an agent-suggested placement against a live preview, matching client pre-selection rules. */
export function resolveRecommendedPlacement(
  preview: PlacementPreview,
  recommended: RecommendedPlacement,
): PlacementSelection {
  let spaceMode: 'existing' | 'new' = preview.space.mode
  let spaceId = preview.space.id
  let spaceOption = preview.space.mode === 'existing'
    ? preview.options.spaces.find(space => space.id === preview.space.id)
    : undefined

  if (recommended.space === 'new') {
    spaceMode = 'new'
    spaceId = preview.options.newSpace.id
    spaceOption = undefined
  } else if (recommended.space !== undefined) {
    const foundSpace = preview.options.spaces.find(space => space.id === recommended.space)
    if (foundSpace !== undefined) {
      spaceMode = 'existing'
      spaceId = foundSpace.id
      spaceOption = foundSpace
    }
  }

  let tabMode: 'existing' | 'new' = 'new'
  let tabId = preview.options.newTab.id
  if (spaceMode === 'existing' && spaceOption !== undefined) {
    if (spaceId === preview.space.id && preview.tab.mode === 'existing') {
      tabMode = 'existing'
      tabId = preview.tab.id
    }
    if (recommended.tab === 'new') {
      tabMode = 'new'
      tabId = preview.options.newTab.id
    } else if (recommended.tab !== undefined) {
      const foundTab = spaceOption.tabs.find(tab => tab.id === recommended.tab)
      if (foundTab !== undefined) {
        tabMode = 'existing'
        tabId = foundTab.id
      }
    }
  }

  return { spaceMode, spaceId, tabMode, tabId }
}

export function applyPlacementSelection(
  preview: PlacementPreview,
  selection: PlacementSelection,
): PlacementPreview {
  if (selection.spaceMode === 'existing') {
    const space = preview.options.spaces.find(item => item.id === selection.spaceId)
    if (space === undefined) {
      throw new Error(`selected space "${selection.spaceId}" is no longer available`)
    }
    const selectedSpace = {
      id: space.id,
      ...(space.name === undefined ? {} : { name: space.name }),
      mode: 'existing' as const,
      ...(space.folder === undefined ? {} : { folder: space.folder }),
    }
    if (selection.tabMode === 'existing') {
      const tab = space.tabs.find(item => item.id === selection.tabId)
      if (tab === undefined) {
        throw new Error(`selected tab "${selection.tabId}" is no longer in space "${space.name ?? space.id}"`)
      }
      return {
        ...preview,
        space: selectedSpace,
        tab: {
          id: tab.id,
          ...(tab.name === undefined ? {} : { name: tab.name }),
          mode: 'existing',
        },
        pane: { mode: 'new' },
      }
    }
    let newTab = preview.options.newTab
    if (space.tabs.some(item => item.id === newTab.id)) {
      newTab = { ...newTab, id: `${newTab.id}-${createLeaseNonce().slice(0, 6)}` }
    }
    return {
      ...preview,
      space: selectedSpace,
      tab: { ...newTab, mode: 'new' },
      pane: { mode: 'new' },
    }
  }
  if (selection.tabMode === 'existing') {
    throw new Error('cannot choose an existing tab in a new space')
  }
  return {
    ...preview,
    space: {
      id: preview.options.newSpace.id,
      ...(preview.options.newSpace.name === undefined ? {} : { name: preview.options.newSpace.name }),
      mode: 'new',
      ...(preview.options.newSpace.folder === undefined ? {} : { folder: preview.options.newSpace.folder }),
    },
    tab: { ...preview.options.newTab, mode: 'new' },
    pane: { mode: 'new' },
  }
}

function collectJsonObjects(root: unknown, fields: DiscoverJsonFields, itemsPath?: string): Record<string, unknown>[] {
  const target = itemsPath === undefined ? root : getDotPath(root, itemsPath)
  if (Array.isArray(target)) {
    return target.filter(
      (item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item),
    )
  }
  // Recursively collect objects carrying any configured `handle` key so nested
  // workspace/tab/pane trees parse without bespoke code.
  const found: Record<string, unknown>[] = []
  const visited = new Set<unknown>()
  const walk = (node: unknown): boolean => {
    if (node === null || typeof node !== 'object' || visited.has(node)) return false
    visited.add(node)
    if (Array.isArray(node)) {
      let matched = false
      for (const item of node) {
        if (walk(item)) matched = true
      }
      return matched
    }
    const record = node as Record<string, unknown>
    let childMatched = false
    for (const child of Object.values(record)) {
      if (walk(child)) childMatched = true
    }
    if (childMatched) return true
    if (readFirstField(record, fields.handle) !== undefined) {
      found.push(record)
      return true
    }
    return false
  }
  walk(target)
  return found
}

export function parseDiscoverOutput(
  hostId: string,
  spec: DiscoverSpec,
  stdout: string,
): DiscoveredEntry[] {
  if (spec.parser.format === 'tsv') {
    const columns = spec.parser.columns
    const entries: DiscoveredEntry[] = []
    for (const rawLine of stdout.replace(/\r\n/g, '\n').split('\n')) {
      if (rawLine.trim() === '') continue
      const cells = rawLine.split('\t')
      const map: Partial<Record<string, string>> = {}
      for (let i = 0; i < columns.length; i += 1) {
        const val = cells[i]?.trim()
        if (val !== undefined && val !== '') map[columns[i]!] = val
      }
      if (!map.handle) continue
      const cwd = normalizeDiscoveredCwd(map.cwd)
      entries.push({
        hostId,
        handle: map.handle,
        label: map.label ?? map.handle,
        ...(map.container === undefined ? {} : { container: map.container }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(map.command === undefined ? {} : { command: map.command }),
        ...(map.status === undefined ? {} : { status: map.status }),
      })
    }
    return entries
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return []
  }
  const fields = spec.parser.fields
  const objects = collectJsonObjects(parsed, fields, spec.parser.itemsPath)
  const entries: DiscoveredEntry[] = []
  for (const obj of objects) {
    const handle = readFirstField(obj, fields.handle)
    if (handle === undefined) continue
    const label = readFirstField(obj, fields.label) ?? handle
    const container = readFirstField(obj, fields.container)
    const cwd = normalizeDiscoveredCwd(readFirstField(obj, fields.cwd))
    const command = readFirstField(obj, fields.command)
    const status = readFirstField(obj, fields.status)
    entries.push({
      hostId,
      handle,
      label,
      ...(container === undefined ? {} : { container }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(command === undefined ? {} : { command }),
      ...(status === undefined ? {} : { status }),
    })
  }
  return entries
}

/**
 * Read-only discovery of active entries on one HostProfile.
 * Never executes unless `availability === 'active'`.
 */
export async function discoverEntries(
  runner: SubprocessRunner,
  profile: HostProfile,
  availability: HostAvailability,
  signal?: AbortSignal,
): Promise<DiscoveredEntry[]> {
  if (availability !== 'active' || profile.discover === undefined) return []
  try {
    const result = await runner.run({
      argv: expandArgv(profile.discover.argv, { pm2Home: defaultPm2Home() }),
      cwd: homedir(),
      timeoutMs: profile.discover.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.exitCode !== 0 || result.timedOut) return []
    return parseDiscoverOutput(profile.id, profile.discover, result.stdout)
  } catch {
    return []
  }
}

/** Spawn a service on `profile`, capturing its handle and running `afterSpawn` with rollback on failure. */
export async function spawnService(
  runner: SubprocessRunner,
  profile: HostProfile,
  vars: TemplateVars,
  cwd: string,
  options: {
    readonly cleanupExisting?: boolean
    readonly signal?: AbortSignal
    readonly placement?: PlacementSelection
  } = {},
): Promise<{ readonly handle: string }> {
  if (options.cleanupExisting && profile.cleanupBeforeSpawn && vars.id !== undefined) {
    try {
      await runStep(runner, profile.stop, { ...vars, handle: vars.id }, cwd, options.signal)
    } catch {
      // Best-effort cleanup of dead remain-on-exit / stopped remnants.
    }
  }

  const preview = await resolvePresentationPreview(runner, profile, vars, cwd, options.signal)
  const presentation = preview !== undefined && options.placement !== undefined
    ? applyPlacementSelection(preview, options.placement)
    : preview
  const spawnVars: TemplateVars = presentation === undefined
    ? vars
    : { ...vars, container: presentation.space.id, leaf: presentation.tab.id }

  const spawnResult = await runStep(runner, profile.spawn, spawnVars, cwd, options.signal)
  if (spawnResult.exitCode !== 0 || spawnResult.timedOut) {
    throw new Error(`failed to spawn on ${profile.label}: ${failureDetail(spawnResult)}`)
  }

  let handle: string
  if (profile.spawn.capture !== undefined) {
    const { regex, group } = profile.spawn.capture
    if (regex !== undefined) {
      const match = new RegExp(regex, 'm').exec(spawnResult.stdout)
      const captured = match?.[group ?? 1]?.trim()
      if (captured === undefined || captured === '') {
        throw new Error(
          `failed to capture host handle from ${profile.label} output (regex ${regex}): ${spawnResult.stdout.trim().slice(0, 200)}`,
        )
      }
      handle = captured
    } else {
      const firstLine = spawnResult.stdout.split('\n').map(line => line.trim()).find(line => line !== '')
      if (firstLine === undefined) {
        throw new Error(`failed to capture host handle from empty ${profile.label} stdout`)
      }
      handle = firstLine
    }
  } else {
    if (spawnVars.id === undefined || spawnVars.id === '') {
      throw new Error(`host "${profile.id}" requires deterministic slot id when spawn.capture is omitted`)
    }
    handle = spawnVars.id
  }

  const fullVars: TemplateVars = { ...spawnVars, handle }
  for (const step of profile.afterSpawn) {
    const result = await runStep(runner, step, fullVars, cwd, options.signal)
    if ((result.exitCode !== 0 || result.timedOut) && !step.ignoreFailure) {
      // Roll back the half-created tab/session so failed afterSpawn never leaks empty slots.
      try {
        await runStep(runner, profile.stop, fullVars, cwd, AbortSignal.timeout(3_000))
      } catch {
        // Ignore secondary rollback failure; report the primary error.
      }
      throw new Error(`afterSpawn step failed on ${profile.label}: ${failureDetail(result)}`)
    }
  }
  if (presentation?.appAvailable === true && presentation.tab.mode === 'new' && profile.presentation?.name !== undefined) {
    const result = await runStep(runner, profile.presentation.name, fullVars, cwd, options.signal)
    if ((result.exitCode !== 0 || result.timedOut) && !profile.presentation.name.ignoreFailure) {
      try {
        await runStep(runner, profile.stop, fullVars, cwd, AbortSignal.timeout(3_000))
      } catch {
        // Ignore secondary rollback failure; report the primary error.
      }
      throw new Error(`presentation step failed on ${profile.label}: ${failureDetail(result)}`)
    }
  }

  return { handle }
}

/** Probe whether a managed service lease is still alive on its host. */
export async function probeService(
  runner: SubprocessRunner,
  profile: HostProfile,
  vars: TemplateVars,
  cwd: string,
  nonce: string,
  signal?: AbortSignal,
): Promise<ServiceProbeResult> {
  const check = await evaluateProbe(runner, profile.probe, vars, cwd, signal)
  if (!check.ok) return { alive: false }
  if (profile.launchMode === 'shell' && profile.exitSentinel && nonce !== '') {
    const logResult = await runStep(
      runner,
      profile.logs,
      { ...vars, lines: SENTINEL_PROBE_LINES },
      cwd,
      signal,
    )
    if (logResult.exitCode === 0 && !logResult.timedOut) {
      const exitCode = parseExitSentinel(logResult.stdout, nonce)
      if (exitCode !== undefined) return { alive: false, exitCode }
    }
  }
  return { alive: true }
}

/** Non-consuming tail log read with internal exit-sentinel lines stripped. */
export async function readServiceLogs(
  runner: SubprocessRunner,
  profile: HostProfile,
  vars: TemplateVars,
  cwd: string,
  lines: number,
  signal?: AbortSignal,
): Promise<string> {
  const result = await runStep(runner, profile.logs, { ...vars, lines }, cwd, signal)
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(`failed to read logs from ${profile.label}: ${failureDetail(result)}`)
  }
  return tailLines(stripExitSentinels(result.stdout), lines)
}

/** Stop and clean up a service slot on its host. */
export async function stopServiceSlot(
  runner: SubprocessRunner,
  profile: HostProfile,
  vars: TemplateVars,
  cwd: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await runStep(runner, profile.stop, vars, cwd, signal)
  if ((result.exitCode !== 0 || result.timedOut) && !profile.stop.ignoreFailure) {
    throw new Error(`failed to stop service on ${profile.label}: ${failureDetail(result)}`)
  }
}

/** Send interactive input to a PTY-capable host. */
export async function sendServiceInput(
  runner: SubprocessRunner,
  profile: HostProfile,
  vars: TemplateVars,
  cwd: string,
  input: string,
  signal?: AbortSignal,
): Promise<void> {
  if (profile.send === undefined) {
    throw new Error(`host "${profile.label}" does not support interactive input (send); use service_ensure with restart: true instead`)
  }
  const result = await runStep(runner, profile.send, { ...vars, input }, cwd, signal)
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(`failed to send input on ${profile.label}: ${failureDetail(result)}`)
  }
}
