import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { apply, inject, name } from '../index.js'
import {
  HOSTS_STATUS_PATH,
  PLACEMENT_PREVIEW_PATH,
  PROPOSALS_DECIDE_PATH,
  PROPOSALS_EVENTS_PATH,
  SETTINGS_PATH,
} from '../lib/protocol.js'

interface RouteEntry {
  path: string
  methods: string[]
  fetch: (request: Request) => Promise<Response>
}

function createFakeHostContext(options: {
  workspaceDir: string
  remoteEnv?: { id: string; cwd: string }
  executables?: Record<string, string>
  approvalPolicy?: 'ask' | 'never'
}) {
  const effects: Array<{ label: string; dispose: () => unknown }> = []
  const routes = new Map<string, RouteEntry>()
  const registries: Array<{ get: (n: string, scope?: unknown) => unknown; getAll: (scope?: unknown) => unknown[] }> = []
  const promptSections = new Map<unknown, Array<{ name: string; text: string }>>()
  const eventHandlers = new Map<string, Set<(payload: unknown) => unknown>>()
  const storageTables = new Map<string, Map<string, unknown>>()
  const liveAgents: unknown[] = []
  let subprocessStopCalled = false

  const makeAgent = (id: string, origin: 'user' | 'subagent') => {
    const sections: Array<{ name: string; text: string }> = []
    const agent = {
      session: { id, header: { origin } },
      ctx: {
        systemPrompt: {
          getSectionOrder: () => 2900,
          section(spec: { name: string; text: string }) {
            sections.push(spec)
            promptSections.set(agent, sections)
            return () => {
              const idx = sections.indexOf(spec)
              if (idx >= 0) sections.splice(idx, 1)
            }
          },
        },
        effect(fn: () => () => void) {
          return fn()
        },
      },
    }
    return agent
  }

  const rootAgent = makeAgent('sess-root', 'user')
  const subAgent = makeAgent('sess-sub', 'subagent')
  liveAgents.push(rootAgent, subAgent)

  const ctx = {
    logger: { warn() {} },
    effect(install: () => () => unknown, label = '') {
      const dispose = install()
      effects.push({ label, dispose })
      return dispose
    },
    inject(deps: string[], callback: (scope: typeof ctx) => void) {
      if (deps.includes('storageDomain') || deps.includes('connection')) {
        callback(ctx)
      }
    },
    get(service: string) {
      if (service === 'approval' && options.approvalPolicy !== undefined) {
        return { overrideOf: () => options.approvalPolicy }
      }
      return undefined
    },
    on(event: string, listener: (payload: unknown) => unknown) {
      let set = eventHandlers.get(event)
      if (!set) {
        set = new Set()
        eventHandlers.set(event, set)
      }
      set.add(listener)
      return () => { set.delete(listener) }
    },
    tools: {
      include(registry: (typeof registries)[number]) {
        registries.push(registry)
        return () => {
          const idx = registries.indexOf(registry)
          if (idx >= 0) registries.splice(idx, 1)
        }
      },
    },
    agents: {
      list: () => [...liveAgents],
    },
    systemPrompt: {},
    workingDirectory: {
      ensure: async () => options.workspaceDir,
      host: () => options.remoteEnv,
    },
    subprocess: {
      async resolveExecutable(program: string) {
        const hit = options.executables?.[program]
        if (!hit) throw new Error('ENOENT')
        return hit
      },
      spawn(spec: { argv: readonly string[] }) {
        if (spec.argv.includes('kill-session') || spec.argv.includes('delete')) {
          subprocessStopCalled = true
        }
        const isTmuxVersion = spec.argv[0] === 'tmux' && spec.argv[1] === '-V'
        const isTmuxList = spec.argv[0] === 'tmux' && spec.argv[1] === 'list-sessions'
        const stdout = isTmuxVersion ? 'tmux 3.8\n' : ''
        const exitCode = isTmuxVersion ? 0 : isTmuxList ? 1 : 0
        return {
          done: Promise.resolve({ exitCode, signal: null }),
          collected: {
            stdout: { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) },
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          },
          terminate() {},
          waitForExit: async () => true,
        }
      },
    },
    storageDomain: {
      async open() {
        return {
          table(tableName: string) {
            let map = storageTables.get(tableName)
            if (!map) {
              map = new Map()
              storageTables.set(tableName, map)
            }
            return {
              get: (k: string) => map.get(k),
              put: async (k: string, v: unknown) => { map.set(k, v) },
            }
          },
          async close() {},
        }
      },
    },
    connection: {
      fetch: {
        register(route: RouteEntry) {
          routes.set(route.path, route)
          return async () => { routes.delete(route.path) }
        },
      },
    },
  }

  return {
    ctx,
    rootAgent,
    subAgent,
    effects,
    routes,
    registries,
    promptSections,
    wasSubprocessStopCalled: () => subprocessStopCalled,
  }
}

describe('Host plugin entry', () => {
  test('declares required Host services and gates tools & guidance strictly to root agents', async () => {
    assert.equal(name, 'dsh-byo-service-hosts')
    assert.deepEqual(inject, ['tools', 'subprocess', 'workingDirectory', 'agents', 'systemPrompt'])

    const ws = mkdtempSync(join(tmpdir(), 'dsh-bsh-host-'))
    try {
      const host = createFakeHostContext({
        workspaceDir: ws,
        executables: { tmux: '/opt/homebrew/bin/tmux' },
      })
      apply(host.ctx as never, undefined)

      assert.equal(host.registries.length, 1)
      const rootTools = host.registries[0]!.getAll(host.rootAgent) as Array<{ name: string }>
      const subTools = host.registries[0]!.getAll(host.subAgent) as Array<{ name: string }>
      assert.deepEqual(
        rootTools.map(t => t.name),
        ['service_list', 'service_ensure', 'service_logs', 'service_stop', 'service_send'],
      )
      assert.deepEqual(subTools, [])
      assert.equal(host.promptSections.get(host.rootAgent)?.length, 1)
      assert.equal(host.promptSections.get(host.subAgent), undefined)

      // Check HTTP routes
      assert.ok(host.routes.has(PROPOSALS_EVENTS_PATH))
      assert.ok(host.routes.has(PROPOSALS_DECIDE_PATH))
      assert.ok(host.routes.has(HOSTS_STATUS_PATH))
      assert.ok(host.routes.has(SETTINGS_PATH))
      assert.ok(host.routes.has(PLACEMENT_PREVIEW_PATH))

      const statusRes = await host.routes.get(HOSTS_STATUS_PATH)!.fetch(new Request(`http://localhost${HOSTS_STATUS_PATH}`))
      assert.equal(statusRes.status, 200)
      const statusJson = await statusRes.json() as { hosts: Array<{ id: string; availability: string }> }
      assert.equal(statusJson.hosts.find(h => h.id === 'tmux')?.availability, 'ready')

      // Settings GET & POST persist runtime overrides and reject invalid input
      const badTypePost = await host.routes.get(SETTINGS_PATH)!.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ decisionMode: 'auto' }),
      }))
      assert.equal(badTypePost.status, 415)

      const badPost = await host.routes.get(SETTINGS_PATH)!.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decisionMode: 'invalid' }),
      }))
      assert.equal(badPost.status, 400)

      const goodPost = await host.routes.get(SETTINGS_PATH)!.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decisionMode: 'auto', preferredHost: 'tmux', readinessWindowMs: 2500 }),
      }))
      assert.equal(goodPost.status, 200)

      const badPreview = await host.routes.get(PLACEMENT_PREVIEW_PATH)!.fetch(
        new Request(`http://localhost${PLACEMENT_PREVIEW_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
      )
      assert.equal(badPreview.status, 400)
      const goodJson = await goodPost.json() as { settings: { decisionMode: string; preferredHost: string; readinessWindowMs: number } }
      assert.deepEqual(goodJson.settings, {
        decisionMode: 'auto',
        preferredHost: 'tmux',
        readinessWindowMs: 2500,
      })

      // Teardown cleans up registrations without killing external services
      for (const effect of host.effects) await effect.dispose()
      assert.equal(host.routes.size, 0)
      assert.equal(host.wasSubprocessStopCalled(), false)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('omits service_send when only non-send hosts are enabled and rejects non-local workingDirectory hosts', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-bsh-host2-'))
    try {
      const host = createFakeHostContext({
        workspaceDir: ws,
        remoteEnv: { id: 'docker-dev', cwd: '/workspace' },
      })
      apply(host.ctx as never, {
        hosts: [
          { id: 'herdr-core', enabled: false },
          { id: 'wezterm', enabled: false },
          { id: 'tmux', enabled: false },
          { id: 'pm2', enabled: true },
        ],
      })
      const tools = host.registries[0]!.getAll(host.rootAgent) as Array<{ name: string; execute: (a: unknown, e: unknown) => Promise<unknown> }>
      assert.deepEqual(tools.map(t => t.name), ['service_list', 'service_ensure', 'service_logs', 'service_stop'])

      const listTool = tools.find(t => t.name === 'service_list')!
      await assert.rejects(
        () => listTool.execute({}, { agent: host.rootAgent, signal: new AbortController().signal }),
        /non-local execution host "docker-dev"/,
      )
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })
})
