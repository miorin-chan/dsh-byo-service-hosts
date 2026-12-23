/**
 * Host half of `@miorin/dsh-byo-service-hosts`.
 *
 * Registers workspace-scoped `service_*` tools and one standing guidance
 * section for root agents, persists soft leases / workspace launch defaults /
 * runtime settings via `storageDomain`, and exposes authenticated HTTP + SSE
 * routes on `connection` for the browser Launch Proposal composer and settings
 * panel.
 *
 * Keeps zero runtime `@deepseek-ai/*` imports (`import type` only).
 * Disabling the plugin or restarting DSH withdraws pending UI proposals cleanly
 * and NEVER stops running services in external hosts.
 */

import type { Context, Disposable } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-working-directory'
import { LaunchProposalBroker } from '../lib/broker.js'
import { normalizeConfig } from '../lib/config.js'
import type { CommandExecutionResult, SubprocessRunner } from '../lib/driver.js'
import { ServiceManager } from '../lib/manager.js'
import { BUILTIN_PRESETS } from '../lib/presets.js'
import {
  HOSTS_STATUS_PATH,
  PLACEMENT_PREVIEW_PATH,
  PLUGIN_ID,
  PROPOSALS_DECIDE_PATH,
  PROPOSALS_EVENTS_PATH,
  SETTINGS_PATH,
  type DecisionMode,
  type RuntimeSettings,
} from '../lib/protocol.js'
import { ServiceStore } from '../lib/store.js'
import { SYSTEM_PROMPT_SECTION, buildSystemPromptGuidance, createTools } from '../lib/tools.js'

/** Bundle name and bundle-row id. */
export const name = PLUGIN_ID

/** Required Host services before `apply` runs. */
export const inject = ['tools', 'subprocess', 'workingDirectory', 'agents', 'systemPrompt']

const STDOUT_MAX_BYTES = 131_072
const STDERR_MAX_BYTES = 65_536
const SUBPROCESS_GRACE_MS = 1_500
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Adapt DSH's `ctx.subprocess` capability seam into the plugin's narrow
 * `SubprocessRunner` interface with bounded collected stdio and explicit
 * timeout classification.
 */
export function createDshSubprocessRunner(subprocess: SubprocessRuntime): SubprocessRunner {
  return {
    async resolveExecutable(program: string): Promise<string | undefined> {
      try {
        const resolved = await subprocess.resolveExecutable(program)
        return resolved.trim() === '' ? undefined : resolved
      } catch {
        return undefined
      }
    },
    async run(spec): Promise<CommandExecutionResult> {
      const timeoutController = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        timeoutController.abort()
      }, Math.max(1, spec.timeoutMs))
      timer.unref?.()

      const combinedSignal = spec.signal === undefined
        ? timeoutController.signal
        : AbortSignal.any([timeoutController.signal, spec.signal])

      try {
        const handle = subprocess.spawn({
          argv: spec.argv,
          cwd: spec.cwd,
          stdio: {
            stdin: 'ignore',
            stdout: { maxBytes: STDOUT_MAX_BYTES },
            stderr: { maxBytes: STDERR_MAX_BYTES },
          },
          graceMs: SUBPROCESS_GRACE_MS,
          signal: combinedSignal,
        })
        const outcome = await handle.done
        const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
        const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
        return {
          exitCode: outcome.exitCode,
          stdout,
          stderr,
          ...(timedOut ? { timedOut: true } : {}),
        }
      } catch (error) {
        if (spec.signal?.aborted && !timedOut) throw error
        const detail = error instanceof Error ? error.message : String(error)
        return {
          exitCode: timedOut ? null : 127,
          stdout: '',
          stderr: detail,
          ...(timedOut ? { timedOut: true } : {}),
        }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** Root-session agents only (`origin !== 'subagent'`). Fails open once on schema drift. */
function isRoot(agent: unknown, onUnreadable?: (error: unknown) => void): boolean {
  if (agent === null || agent === undefined) return true
  try {
    if (typeof agent !== 'object' || !('session' in agent)) throw new TypeError('the agent has no session')
    const session = agent.session
    if (session === null || typeof session !== 'object' || !('header' in session)) {
      throw new TypeError('the session has no header')
    }
    const header = session.header
    if (header === null || typeof header !== 'object') {
      throw new TypeError('the session header is unreadable')
    }
    return ('origin' in header ? header.origin : undefined) !== 'subagent'
  } catch (error) {
    onUnreadable?.(error)
    return true
  }
}

function parseSettingsPatch(raw: unknown): Partial<RuntimeSettings> {
  if (!isRecord(raw)) throw new Error('settings payload must be a JSON object')
  const patch: {
    decisionMode?: DecisionMode
    preferredHost?: string
    readinessWindowMs?: number
    shareWindowContext?: boolean
  } = {}
  if ('decisionMode' in raw && raw.decisionMode !== undefined) {
    if (raw.decisionMode !== 'ask' && raw.decisionMode !== 'auto') {
      throw new Error('decisionMode must be "ask" or "auto"')
    }
    patch.decisionMode = raw.decisionMode
  }
  if ('preferredHost' in raw && raw.preferredHost !== undefined) {
    if (typeof raw.preferredHost !== 'string') {
      throw new Error('preferredHost must be a string')
    }
    patch.preferredHost = raw.preferredHost
  }
  if ('readinessWindowMs' in raw && raw.readinessWindowMs !== undefined) {
    if (typeof raw.readinessWindowMs !== 'number' || !Number.isSafeInteger(raw.readinessWindowMs)) {
      throw new Error('readinessWindowMs must be an integer')
    }
    patch.readinessWindowMs = raw.readinessWindowMs
  }
  if ('shareWindowContext' in raw && raw.shareWindowContext !== undefined) {
    if (typeof raw.shareWindowContext !== 'boolean') {
      throw new Error('shareWindowContext must be a boolean')
    }
    patch.shareWindowContext = raw.shareWindowContext
  }
  return patch
}

export function apply(ctx: Context, rawConfig?: unknown): void {
  const warn = (message: string): void => {
    const line = `${PLUGIN_ID}: ${message}`
    try {
      if (typeof ctx.logger?.warn === 'function') {
        ctx.logger.warn(line)
        return
      }
    } catch {
      // Fall back to console when logger is unavailable.
    }
    console.warn(line)
  }

  const config = normalizeConfig(rawConfig, BUILTIN_PRESETS)
  const runner = createDshSubprocessRunner(ctx.subprocess)
  const store = new ServiceStore(warn)
  const broker = new LaunchProposalBroker()
  const manager = new ServiceManager(config, runner, store, broker)

  ctx.effect(() => () => {
    broker.dispose()
  }, `${PLUGIN_ID}: proposal broker`)

  let storageReady: Promise<void> = Promise.resolve()
  ctx.inject(['storageDomain'], scope => {
    let disposed = false
    let detach: (() => Promise<void>) | undefined
    const opening = store.attach(scope.storageDomain).then(async fn => {
      if (disposed) {
        await fn()
        return
      }
      detach = fn
    })
    storageReady = opening
    scope.effect(() => async () => {
      disposed = true
      await opening
      if (detach !== undefined) {
        const fn = detach
        detach = undefined
        await fn()
      }
    }, `${PLUGIN_ID}: storage`)
  })

  ctx.inject(['connection'], scope => {
    const lifetime = new AbortController()
    const disposers: (() => Promise<void>)[] = []
    scope.effect(() => async () => {
      lifetime.abort()
      await Promise.allSettled(disposers.map(dispose => dispose()))
    }, `${PLUGIN_ID}: routes`)

    disposers.push(scope.connection.fetch.register({
      path: PROPOSALS_EVENTS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        const signal = AbortSignal.any([request.signal, lifetime.signal])
        return broker.watchEvents(signal)
      },
    }))

    disposers.push(scope.connection.fetch.register({
      path: PROPOSALS_DECIDE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return jsonResponse({ ok: false, error: 'request body must be valid JSON' }, 400)
        }
        const result = broker.decide(body)
        return jsonResponse(result, result.ok ? 200 : 400)
      },
    }))

    disposers.push(scope.connection.fetch.register({
      path: HOSTS_STATUS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        await storageReady
        const signal = AbortSignal.any([request.signal, lifetime.signal])
        const hosts = await manager.probeHosts(signal)
        return jsonResponse({ hosts })
      },
    }))

    disposers.push(scope.connection.fetch.register({
      path: SETTINGS_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch(request) {
        await storageReady
        const signal = AbortSignal.any([request.signal, lifetime.signal])
        if (request.method === 'GET') {
          const hosts = await manager.probeHosts(signal)
          return jsonResponse({ settings: manager.getEffectiveSettings(), hosts })
        }
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return jsonResponse({ ok: false, error: 'request body must be valid JSON' }, 400)
        }
        try {
          const patch = parseSettingsPatch(body)
          const settings = await manager.updateSettings(patch)
          const hosts = await manager.probeHosts(signal)
          return jsonResponse({ settings, hosts })
        } catch (error) {
          return jsonResponse(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            400,
          )
        }
      },
    }))

    disposers.push(scope.connection.fetch.register({
      path: PLACEMENT_PREVIEW_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return jsonResponse({ ok: false, error: 'request body must be valid JSON' }, 400)
        }
        if (
          !isRecord(body)
          || typeof body.proposalId !== 'string'
          || typeof body.hostId !== 'string'
          || typeof body.name !== 'string'
          || typeof body.cwd !== 'string'
        ) {
          return jsonResponse({ ok: false, error: 'proposalId, hostId, name, and cwd are required' }, 400)
        }
        const proposal = broker.getPendingProposal(body.proposalId)
        if (proposal === undefined) {
          return jsonResponse({ ok: false, error: `proposal "${body.proposalId}" is no longer pending` }, 400)
        }
        try {
          const signal = AbortSignal.any([request.signal, lifetime.signal])
          const preview = await manager.previewPlacement(
            proposal.workspacePath,
            body.hostId,
            body.name,
            body.cwd,
            signal,
          )
          return jsonResponse({ preview: preview ?? null })
        } catch (error) {
          return jsonResponse(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            400,
          )
        }
      },
    }))
  })

  if (manager.getEnabledHosts().length === 0) {
    warn('no enabled service hosts configured; service_* tools are not registered')
    return
  }

  let headerFailureReported = false
  const isRootAgent = (agent: unknown): boolean =>
    isRoot(agent, error => {
      if (headerFailureReported) return
      headerFailureReported = true
      warn(`agent session header unreadable; treating the agent as a root: ${String(error)}`)
    })

  const isApprovalNever = (agent: Agent): boolean => {
    const approval = ctx.get('approval') as
      | { overrideOf?(session: unknown): unknown; config?: { readonly policy?: unknown } }
      | undefined
    if (approval === undefined) return false
    const policy = approval.overrideOf?.(agent.session) ?? approval.config?.policy
    return policy === 'never'
  }

  const tools = createTools({
    manager,
    workingDirectory: {
      ensure: async (agent, signal) => {
        await storageReady
        return ctx.workingDirectory.ensure(agent, signal)
      },
      host: session => ctx.workingDirectory.host(session),
    },
    isApprovalNever,
  })
  const toolsByName = new Map<string, ToolDefinition>(tools.map(tool => [tool.name, tool]))

  const registry: Pick<ToolRegistry, 'get' | 'getAll'> = {
    get(toolName, scope) {
      const def = toolsByName.get(toolName)
      if (def === undefined) return undefined
      if (scope === undefined) return def
      return isRootAgent(scope) ? def : undefined
    },
    getAll(scope) {
      if (scope === undefined) return [...tools]
      return isRootAgent(scope) ? [...tools] : []
    },
  }
  ctx.effect(() => ctx.tools.include(registry), `${PLUGIN_ID}: tools`)

  const guidance = buildSystemPromptGuidance(manager)
  const seen = new WeakSet<object>()
  const installed = new Map<Agent, Disposable<Promise<void>>>()

  const installGuidance = (agent: Agent): void => {
    if (seen.has(agent)) return
    seen.add(agent)
    if (!isRootAgent(agent)) return
    if (installed.has(agent)) return
    try {
      const prompt = agent.ctx.systemPrompt
      const base = prompt.getSectionOrder?.('TOOL_REPORT')
      installed.set(
        agent,
        agent.ctx.effect(
          () => prompt.section({
            name: SYSTEM_PROMPT_SECTION,
            order: typeof base === 'number' ? base + 40 : 2940,
            text: guidance,
          }),
          `${PLUGIN_ID}: guidance`,
        ),
      )
    } catch (error) {
      warn(`guidance not installed: ${String(error)}`)
    }
  }

  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      installGuidance(agent)
      return undefined
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      installed.delete(agent)
    })
    try {
      for (const agent of ctx.agents.list()) installGuidance(agent)
    } catch (error) {
      warn(`could not install guidance on existing agents: ${String(error)}`)
    }
    return () => {
      offCreated()
      offDisposed()
      for (const dispose of installed.values()) {
        try {
          dispose()
        } catch {
          // Agent may already be disposed.
        }
      }
      installed.clear()
    }
  }, `${PLUGIN_ID}: guidance`)
}
