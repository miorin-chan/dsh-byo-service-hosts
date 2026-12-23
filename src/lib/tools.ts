/**
 * Model-facing `service_*` tool definitions and standing system-prompt
 * guidance for `@miorin/dsh-byo-service-hosts`.
 *
 * Keeps zero runtime `@deepseek-ai/*` imports (`import type` only).
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {
  EnsureServiceInput,
  EnsureServiceResult,
  ReadLogsResult,
  SendServiceResult,
  ServiceManager,
  StopServiceResult,
  WorkspaceListResult,
} from './manager.js'
import {
  DEFAULT_LOG_LINES,
  MAX_LOG_LINES,
  MAX_READINESS_WINDOW_MS,
  MIN_READINESS_WINDOW_MS,
  isValidServiceName,
  type RecommendedPlacement,
} from './protocol.js'

export const SYSTEM_PROMPT_SECTION = 'tool:byo-service-hosts'

export interface WorkspaceResolver {
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
  host(session: Agent['session']): { readonly id: string; readonly cwd: string } | undefined
}

export interface ToolsDeps {
  readonly manager: ServiceManager
  readonly workingDirectory: WorkspaceResolver
  readonly isApprovalNever?: (agent: Agent) => boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`)
  return value
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`)
  }
  return value.trim()
}

function requireServiceName(value: unknown): string {
  if (typeof value !== 'string' || !isValidServiceName(value.trim())) {
    throw new Error('name must match /^[a-z][a-z0-9-]{0,31}$/')
  }
  return value.trim()
}

function optionalPositiveInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`)
  }
  return value
}

function optionalRecommendedPlacement(value: unknown): RecommendedPlacement | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error('recommendedPlacement must be an object')
  const space = optionalNonEmptyString(value.space, 'recommendedPlacement.space')
  const tab = optionalNonEmptyString(value.tab, 'recommendedPlacement.tab')
  const rawReason = optionalNonEmptyString(value.reason, 'recommendedPlacement.reason')
  const reason = rawReason === undefined ? undefined : rawReason.replace(/\s+/gu, ' ').slice(0, 200)
  if (space === 'new' && tab !== undefined && tab !== 'new') {
    throw new Error('recommendedPlacement.tab cannot target an existing tab when space is "new"')
  }
  if (space === undefined && tab === undefined) {
    if (reason !== undefined) throw new Error('recommendedPlacement must specify space or tab')
    return undefined
  }
  return {
    ...(space === undefined ? {} : { space }),
    ...(tab === undefined ? {} : { tab }),
    ...(reason === undefined ? {} : { reason }),
  }
}

async function resolveLocalWorkspace(
  deps: ToolsDeps,
  exec: ToolRunContext,
  toolName: string,
): Promise<{ readonly agent: Agent; readonly workspaceRoot: string; readonly sessionId: string }> {
  const agent = exec.agent
  if (agent === undefined) {
    throw new Error(`${toolName} requires an active agent context`)
  }
  const host = deps.workingDirectory.host(agent.session)
  if (host !== undefined) {
    throw new Error(
      `External service hosts only operate on the local execution host; current session targets non-local execution host "${host.id}".`,
    )
  }
  const workspaceRoot = await deps.workingDirectory.ensure(agent, exec.signal)
  return { agent, workspaceRoot, sessionId: String(agent.session.id) }
}

function renderListResult(value: WorkspaceListResult): ContentBlock[] {
  const lines: string[] = [`Workspace: ${value.workspace}`]

  if (value.running.length === 0) {
    lines.push('Managed services running: none.')
  } else {
    lines.push('Managed services running:')
    for (const svc of value.running) {
      lines.push(`- ${svc.name} on ${svc.hostLabel} (${svc.locationHint}) | cmd: ${svc.command}`)
    }
  }

  if (value.recentlyExited.length > 0) {
    lines.push('Recently exited managed leases (pruned):')
    for (const item of value.recentlyExited) {
      const code = item.exitCode === undefined ? '' : ` (exit ${item.exitCode})`
      lines.push(`- ${item.name} on ${item.host} [handle=${item.handle}]${code}`)
    }
  }

  if (value.discovered.length > 0) {
    lines.push('Active unmanaged sessions/tabs in this workspace:')
    for (const entry of value.discovered) {
      const details = [
        entry.container ? `container=${entry.container}` : undefined,
        entry.command ? `cmd=${entry.command}` : undefined,
        entry.cwd ? `cwd=${entry.cwd}` : undefined,
        entry.status ? `status=${entry.status}` : undefined,
      ].filter((part): part is string => part !== undefined).join(', ')
      lines.push(`- [${entry.hostId}] ${entry.label} (handle=${entry.handle})${details ? ` | ${details}` : ''}`)
    }
  } else {
    lines.push('Active unmanaged sessions/tabs in this workspace: none.')
  }

  if (value.hiddenOtherWorkspaceCount > 0) {
    lines.push(
      `(${value.hiddenOtherWorkspaceCount} active session(s)/tab(s) in other workspaces hidden by cwd filter.)`,
    )
  }

  if (value.preferences !== undefined && value.preferences.length > 0) {
    lines.push('Workspace remembered launch defaults:')
    for (const pref of value.preferences) {
      lines.push(`- ${pref.name} -> host=${pref.hostId}, cwd=${pref.cwdSubpath}, cmd=${pref.command}`)
    }
  }

  lines.push('Configured service hosts:')
  for (const host of value.hosts) {
    const reason = host.unavailableReason ? ` (${host.unavailableReason})` : ''
    lines.push(`- ${host.id} [${host.label}] — ${host.availability}${reason}: ${host.formSummary}`)
  }

  return [{ type: 'text', text: lines.join('\n') }]
}

function renderEnsureResult(value: EnsureServiceResult): ContentBlock[] {
  if (value.status === 'cancelled') {
    const detail = value.reason ? ` Reason: ${value.reason}.` : ''
    return [{
      type: 'text',
      text: `Service launch for "${value.name}" was cancelled by the user.${detail} Do not launch this long-running server with bash instead.`,
    }]
  }

  if (value.status === 'needs_placement_suggestion') {
    const lines: string[] = [
      `The user asked you to suggest where to open "${value.name}" on ${value.hostLabel} (${value.host}).`,
      'Current launch draft (preserve these exact values when calling service_ensure again):',
      `- name: ${value.name}`,
      `- recommendedHost: ${value.host}`,
      `- cwd: ${value.cwd}`,
      `- command: ${value.command}`,
      ...(value.intent === 'restart' ? ['- restart: true'] : []),
      '',
      `Presentation spaces and tabs on ${value.hostLabel} (${value.presentation.surfaceLabel}):`,
    ]
    if (!value.presentation.appAvailable) {
      lines.push(`- ${value.presentation.surfaceLabel} is not connected (will open in a new space).`)
    } else if (value.presentation.spaces.length === 0) {
      lines.push('- (no existing local spaces)')
    } else {
      for (const space of value.presentation.spaces) {
        const meta = [
          space.name ? `name=${space.name}` : undefined,
          space.folder ? `folder=${space.folder}` : undefined,
        ].filter((part): part is string => part !== undefined).join(', ')
        const tabs = space.tabs.length > 0
          ? space.tabs.map(tab => (tab.name ? `${tab.id} (${tab.name})` : tab.id)).join(', ')
          : 'none'
        lines.push(`- space ${space.id}${meta ? ` (${meta})` : ''} | tabs: ${tabs}`)
      }
    }
    if (value.activeEntries.length > 0) {
      lines.push('', `Active sessions/tabs/panes on ${value.hostLabel}:`)
      for (const entry of value.activeEntries) {
        const details = [
          entry.container ? `container=${entry.container}` : undefined,
          entry.command ? `cmd=${entry.command}` : undefined,
          entry.cwd ? `cwd=${entry.cwd}` : undefined,
          entry.status ? `status=${entry.status}` : undefined,
        ].filter((part): part is string => part !== undefined).join(', ')
        lines.push(`- ${entry.label} (handle=${entry.handle})${details ? ` | ${details}` : ''}`)
      }
    } else {
      lines.push('', `Active sessions/tabs/panes on ${value.hostLabel}: none.`)
    }
    lines.push(
      '',
      value.intent === 'restart'
        ? 'Call service_ensure again right away with the same name, recommendedHost, cwd, command, restart: true, and recommendedPlacement ({ space, tab, reason? }).'
        : 'Call service_ensure again right away with the same name, recommendedHost, cwd, command, and recommendedPlacement ({ space, tab, reason? }).',
    )
    return [{ type: 'text', text: lines.join('\n') }]
  }

  if (value.status === 'already_running') {
    const parts = [
      `Service "${value.name}" is already running on ${value.hostLabel} (${value.locationHint}).`,
      `Command: ${value.command} | Cwd: ${value.cwd}`,
    ]
    if (value.logs.trim() !== '') {
      parts.push(`Recent logs:\n${value.logs}`)
    }
    return [{ type: 'text', text: parts.join('\n') }]
  }

  if (value.status === 'failed') {
    const code = value.exitCode === undefined ? '' : ` (exit code ${value.exitCode})`
    const parts = [
      `Service "${value.name}" failed on ${value.hostLabel}${code}: ${value.message}`,
      `Location: ${value.locationHint}`,
    ]
    if (value.logs.trim() !== '') {
      parts.push(`Crash logs:\n${value.logs}`)
    }
    return [{ type: 'text', text: parts.join('\n') }]
  }

  const readinessNote = value.readiness === 'matched'
    ? 'readyPattern matched'
    : 'alive after readiness observation window'
  const editedNote = value.modifiedByUser ? ' (launch parameters adjusted by user)' : ''
  const parts = [
    `Started service "${value.name}" on ${value.hostLabel} (${value.locationHint}) — ${readinessNote}${editedNote}.`,
    `Command: ${value.command} | Cwd: ${value.cwd}`,
  ]
  if (value.logs.trim() !== '') {
    parts.push(`Initial logs:\n${value.logs}`)
  }
  return [{ type: 'text', text: parts.join('\n') }]
}

function renderLogsResult(value: ReadLogsResult): ContentBlock[] {
  if (value.status === 'not_found') {
    return [{ type: 'text', text: `No managed service named "${value.name}" is recorded in this workspace.` }]
  }
  const where = value.hostLabel && value.locationHint
    ? ` on ${value.hostLabel} (${value.locationHint})`
    : ''
  const header = value.status === 'running'
    ? `Service "${value.name}" is running${where}.`
    : `Service "${value.name}" has stopped${where}${value.exitCode === undefined ? '' : ` (exit code ${value.exitCode})`}.`
  return [{
    type: 'text',
    text: value.logs.trim() === '' ? `${header}\n(no log output captured)` : `${header}\n${value.logs}`,
  }]
}

function renderStopResult(value: StopServiceResult): ContentBlock[] {
  if (value.status === 'not_running') {
    return [{ type: 'text', text: `Service "${value.name}" is not running in this workspace.` }]
  }
  return [{
    type: 'text',
    text: `Stopped service "${value.name}" on ${value.host ?? 'host'} (handle=${value.handle ?? 'unknown'}).`,
  }]
}

function renderSendResult(value: SendServiceResult): ContentBlock[] {
  const header = `Sent input to "${value.name}" on ${value.host} (handle=${value.handle}).`
  return [{
    type: 'text',
    text: value.logs.trim() === '' ? header : `${header}\nRecent logs:\n${value.logs}`,
  }]
}

/** Build the standing root-agent prompt section for external service hosts. */
export function buildSystemPromptGuidance(manager: ServiceManager): string {
  const hosts = manager.getEnabledHosts()
  const hostSummary = hosts.map(h => `${h.id} (${h.label})`).join(', ')
  const sendNote = manager.hasInteractiveSendHost()
    ? ' Use service_send only for interactive terminal shortcuts on PTY-capable hosts.'
    : ''

  return [
    'Use DSH native bash for short, bounded commands (builds, tests, linters, git, one-off scripts).',
    'For long-running services that stay alive indefinitely (dev servers, file watchers, local API servers, proxies, preview servers),',
    'delegate them to the user’s external Service Host via the service_* tools instead of spawning background processes in bash.',
    `Enabled service hosts: ${hostSummary || 'none'}.`,
    'Before calling service_ensure, you may call service_list as a minimal read-only probe to inspect managed services,',
    'active unmanaged sessions/tabs already inside this workspace, and live host availability (active/ready/unavailable).',
    'If service_ensure returns needs_placement_suggestion, inspect the returned spaces/tabs for that single host and call service_ensure again with the same launch parameters plus recommendedPlacement ({ space, tab, reason? }).',
    'Every real launch/restart/replace in service_ensure presents a pre-filled Launch Proposal card to the user (unless decisionMode is auto)',
    'so they can review or edit the service name, host, command, and cwd; if the user cancels, respect the cancellation and never fall back to starting the server in bash.',
    'Use service_logs for non-consuming log inspection and service_stop when stopping a managed service.' + sendNote,
  ].join(' ')
}

/** Create the model-facing `service_*` tool definitions for the current host configuration. */
export function createTools(deps: ToolsDeps): readonly ToolDefinition[] {
  const enabledHostIds = deps.manager.getEnabledHosts().map(host => host.id)

  const serviceListTool = {
    name: 'service_list',
    description: [
      'Read-only workspace inspection for external Service Hosts.',
      'Actively probes enabled hosts (active/ready/unavailable without waking cold daemons),',
      'checks running managed service leases in the current workspace, and lists active unmanaged sessions/tabs',
      'whose cwd lies inside the current workspace.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includePreferences: {
          type: 'boolean',
          description: 'Include previously remembered workspace launch defaults (default: true).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['workspace', 'running', 'recentlyExited', 'discovered', 'hiddenOtherWorkspaceCount', 'hosts'],
        properties: {
          workspace: { type: 'string' },
          running: { type: 'array', items: { type: 'object' } },
          recentlyExited: { type: 'array', items: { type: 'object' } },
          discovered: { type: 'array', items: { type: 'object' } },
          hiddenOtherWorkspaceCount: { type: 'integer' },
          preferences: { type: 'array', items: { type: 'object' } },
          hosts: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => renderListResult(value as WorkspaceListResult),
    },
    isConcurrencySafe: () => true,
    async execute(args: unknown, exec: ToolRunContext): Promise<WorkspaceListResult> {
      const parsed = args === undefined ? {} : args
      if (!isRecord(parsed)) throw new Error('service_list arguments must be an object')
      const includePreferences = optionalBoolean(parsed.includePreferences, 'includePreferences')
      const { workspaceRoot } = await resolveLocalWorkspace(deps, exec, 'service_list')
      return deps.manager.listWorkspace(workspaceRoot, {
        ...(includePreferences === undefined ? {} : { includePreferences }),
        signal: exec.signal,
      })
    },
  } as unknown as ToolDefinition

  const recommendedHostSchema: Record<string, unknown> = {
    type: 'string',
    description: 'Suggested Service Host id pre-selected in the Launch Proposal (the user may choose any available host).',
    ...(enabledHostIds.length > 0 ? { enum: enabledHostIds } : {}),
  }

  const serviceEnsureTool = {
    name: 'service_ensure',
    description: [
      'Ensure a named long-running service (dev server, watcher, local daemon) is running in an external Service Host.',
      'Idempotently reuses an already-running managed lease when command and cwd match and restart is false.',
      'Whenever a service must be started, restarted, or replaced, presents a pre-filled Launch Proposal card to the user',
      '(or auto-accepts the recommended defaults when decisionMode is auto), then verifies startup health over a bounded readiness window.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: {
          type: 'string',
          pattern: '^[a-z][a-z0-9-]{0,31}$',
          description: 'Recommended logical service name within this workspace (lowercase letters, digits, hyphens, e.g. "web", "api", "storybook").',
        },
        command: {
          type: 'string',
          description: 'Recommended shell command to launch the service. Optional only when a previous launch default for this name already exists in this workspace.',
        },
        cwd: {
          type: 'string',
          description: 'Recommended working directory inside the current workspace (relative subpath or "."; defaults to ".").',
        },
        recommendedHost: recommendedHostSchema,
        recommendedPlacement: {
          type: 'object',
          additionalProperties: false,
          description: 'Suggested space and tab for a follow-up call after service_ensure returns needs_placement_suggestion.',
          properties: {
            space: {
              type: 'string',
              description: 'Existing space id to open in, or "new" for a new space.',
            },
            tab: {
              type: 'string',
              description: 'Existing tab id inside the chosen space, or "new" for a new tab.',
            },
            reason: {
              type: 'string',
              description: 'Brief one-line reason shown on the launch proposal card.',
            },
          },
        },
        restart: {
          type: 'boolean',
          description: 'Set true to restart an already-running service (triggers a fresh Launch Proposal in ask mode).',
        },
        readyPattern: {
          type: 'string',
          description: 'Optional regular expression matched against captured startup logs to return immediately once the service announces readiness.',
        },
        readyTimeoutMs: {
          type: 'integer',
          minimum: MIN_READINESS_WINDOW_MS,
          maximum: MAX_READINESS_WINDOW_MS,
          description: `Optional readiness observation budget in ms (${MIN_READINESS_WINDOW_MS}–${MAX_READINESS_WINDOW_MS}).`,
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        required: ['status', 'name'],
        properties: {
          status: {
            type: 'string',
            enum: ['already_running', 'started', 'failed', 'needs_placement_suggestion', 'cancelled'],
          },
          readiness: { type: 'string', enum: ['matched', 'alive_after_window'] },
          intent: { type: 'string', enum: ['start', 'restart', 'replace'] },
          name: { type: 'string' },
          host: { type: 'string' },
          hostLabel: { type: 'string' },
          handle: { type: 'string' },
          locationHint: { type: 'string' },
          command: { type: 'string' },
          cwd: { type: 'string' },
          startedAt: { type: 'integer' },
          exitCode: { type: 'integer' },
          logs: { type: 'string' },
          message: { type: 'string' },
          reason: { type: 'string' },
          modifiedByUser: { type: 'boolean' },
          presentation: { type: 'object' },
          activeEntries: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => renderEnsureResult(value as EnsureServiceResult),
    },
    isConcurrencySafe: () => true,
    async execute(args: unknown, exec: ToolRunContext): Promise<EnsureServiceResult> {
      if (!isRecord(args)) throw new Error('service_ensure arguments must be an object')
      const name = requireServiceName(args.name)
      const command = optionalNonEmptyString(args.command, 'command')
      const cwd = optionalNonEmptyString(args.cwd, 'cwd')
      const recommendedHost = optionalNonEmptyString(args.recommendedHost, 'recommendedHost')
      const recommendedPlacement = optionalRecommendedPlacement(args.recommendedPlacement)
      const restart = optionalBoolean(args.restart, 'restart')
      const readyPattern = optionalNonEmptyString(args.readyPattern, 'readyPattern')
      const readyTimeoutMs = optionalPositiveInt(
        args.readyTimeoutMs,
        'readyTimeoutMs',
        MIN_READINESS_WINDOW_MS,
        MAX_READINESS_WINDOW_MS,
      )
      const call: EnsureServiceInput = {
        name,
        ...(command === undefined ? {} : { command }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(recommendedHost === undefined ? {} : { recommendedHost }),
        ...(recommendedPlacement === undefined ? {} : { recommendedPlacement }),
        ...(restart === undefined ? {} : { restart }),
        ...(readyPattern === undefined ? {} : { readyPattern }),
        ...(readyTimeoutMs === undefined ? {} : { readyTimeoutMs }),
      }
      const { agent, workspaceRoot, sessionId } = await resolveLocalWorkspace(deps, exec, 'service_ensure')
      return deps.manager.ensureService(workspaceRoot, sessionId, call, {
        ...(deps.isApprovalNever === undefined ? {} : { isApprovalNever: () => deps.isApprovalNever!(agent) }),
        signal: exec.signal,
      })
    },
  } as unknown as ToolDefinition

  const serviceLogsTool = {
    name: 'service_logs',
    description: 'Read recent tail logs from a managed external service without consuming or clearing the host buffer.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: {
          type: 'string',
          pattern: '^[a-z][a-z0-9-]{0,31}$',
          description: 'Managed service name in the current workspace.',
        },
        lines: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LOG_LINES,
          description: `Number of trailing lines to read (1–${MAX_LOG_LINES}, default ${DEFAULT_LOG_LINES}).`,
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'name', 'logs'],
        properties: {
          status: { type: 'string', enum: ['running', 'stopped', 'not_found'] },
          name: { type: 'string' },
          host: { type: 'string' },
          hostLabel: { type: 'string' },
          handle: { type: 'string' },
          locationHint: { type: 'string' },
          exitCode: { type: 'integer' },
          logs: { type: 'string' },
        },
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => renderLogsResult(value as ReadLogsResult),
    },
    isConcurrencySafe: () => true,
    async execute(args: unknown, exec: ToolRunContext): Promise<ReadLogsResult> {
      if (!isRecord(args)) throw new Error('service_logs arguments must be an object')
      const name = requireServiceName(args.name)
      const lines = optionalPositiveInt(args.lines, 'lines', 1, MAX_LOG_LINES) ?? DEFAULT_LOG_LINES
      const { workspaceRoot } = await resolveLocalWorkspace(deps, exec, 'service_logs')
      return deps.manager.readLogs(workspaceRoot, name, lines, exec.signal)
    },
  } as unknown as ToolDefinition

  const serviceStopTool = {
    name: 'service_stop',
    description: 'Stop a managed service in its external Service Host and release its workspace lease.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: {
          type: 'string',
          pattern: '^[a-z][a-z0-9-]{0,31}$',
          description: 'Managed service name in the current workspace.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'name'],
        properties: {
          status: { type: 'string', enum: ['stopped', 'not_running'] },
          name: { type: 'string' },
          host: { type: 'string' },
          handle: { type: 'string' },
        },
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => renderStopResult(value as StopServiceResult),
    },
    isConcurrencySafe: () => true,
    async execute(args: unknown, exec: ToolRunContext): Promise<StopServiceResult> {
      if (!isRecord(args)) throw new Error('service_stop arguments must be an object')
      const name = requireServiceName(args.name)
      const { workspaceRoot } = await resolveLocalWorkspace(deps, exec, 'service_stop')
      return deps.manager.stopService(workspaceRoot, name, exec.signal)
    },
  } as unknown as ToolDefinition

  const tools: ToolDefinition[] = [serviceListTool, serviceEnsureTool, serviceLogsTool, serviceStopTool]

  if (deps.manager.hasInteractiveSendHost()) {
    const serviceSendTool = {
      name: 'service_send',
      description: [
        'Send interactive text/keystrokes to a running managed service hosted in a PTY-capable Service Host',
        '(such as herdr-core, WezTerm, or tmux). Fails cleanly if the service runs on a headless daemon host like PM2.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'input'],
        properties: {
          name: {
            type: 'string',
            pattern: '^[a-z][a-z0-9-]{0,31}$',
            description: 'Managed service name in the current workspace.',
          },
          input: {
            type: 'string',
            description: 'Text or control sequence to send to the running service PTY.',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['status', 'name', 'host', 'handle', 'logs'],
          properties: {
            status: { type: 'string', enum: ['sent'] },
            name: { type: 'string' },
            host: { type: 'string' },
            handle: { type: 'string' },
            logs: { type: 'string' },
          },
        },
        render: (_args: unknown, value: unknown): ContentBlock[] => renderSendResult(value as SendServiceResult),
      },
      isConcurrencySafe: () => true,
      async execute(args: unknown, exec: ToolRunContext): Promise<SendServiceResult> {
        if (!isRecord(args)) throw new Error('service_send arguments must be an object')
        const name = requireServiceName(args.name)
        if (typeof args.input !== 'string' || args.input.length === 0) {
          throw new Error('input must be a non-empty string')
        }
        const { workspaceRoot } = await resolveLocalWorkspace(deps, exec, 'service_send')
        return deps.manager.sendInput(workspaceRoot, name, args.input, exec.signal)
      },
    } as unknown as ToolDefinition
    tools.push(serviceSendTool)
  }

  return tools
}
