import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { normalizeConfig } from '../lib/config.js'
import type { CommandExecutionResult, SubprocessRunner } from '../lib/driver.js'
import { ServiceManager } from '../lib/manager.js'
import { BUILTIN_PRESETS, HERDR_CORE_PRESET } from '../lib/presets.js'
import type { LaunchDecision, LaunchProposal } from '../lib/protocol.js'
import { ServiceStore } from '../lib/store.js'
import { createTools } from '../lib/tools.js'

interface FakeSlot {
  handle: string
  alive: boolean
  logs: string
  cwd: string
  command: string
  sent: string[]
}

function createFakeTmuxEnv(workspaceDir: string, extraDiscovered: string[] = []) {
  const slots = new Map<string, FakeSlot>()
  let active = true
  let stopCalls = 0
  let nextSlotDeadOnProbe = false

  const runner: SubprocessRunner = {
    async resolveExecutable(program) {
      return program === 'tmux' ? '/opt/homebrew/bin/tmux' : undefined
    },
    async run(spec): Promise<CommandExecutionResult> {
      const argv = spec.argv
      if (argv[0] !== 'tmux') return { exitCode: 127, stdout: '', stderr: 'not found' }
      const cmd = argv[1]
      if (cmd === '-V') return { exitCode: 0, stdout: 'tmux 3.8\n', stderr: '' }
      if (cmd === 'list-sessions') {
        return active || slots.size > 0
          ? { exitCode: 0, stdout: 'dev: 1 windows\n', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'no server running' }
      }
      if (cmd === 'list-panes' && argv[2] === '-a') {
        const lines: string[] = []
        for (const slot of slots.values()) {
          lines.push(`${slot.handle}:0.0\t${slot.handle}\t${slot.handle}\t${slot.cwd}\t${slot.command}\t${slot.alive ? 'running' : 'dead'}`)
        }
        lines.push(...extraDiscovered)
        return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
      }
      if (cmd === 'new-session') {
        const id = argv[4]!
        const cwd = argv[6]!
        slots.set(id, { handle: id, alive: true, logs: '', cwd, command: '', sent: [] })
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      if (cmd === 'set-option') return { exitCode: 0, stdout: '', stderr: '' }
      if (cmd === 'respawn-pane') {
        const handle = argv[4]!
        const command = argv[7]!
        const slot = slots.get(handle)
        if (slot) {
          slot.command = command
          if (nextSlotDeadOnProbe) {
            slot.alive = false
            slot.logs = 'Error: port 3000 already in use\n'
          } else {
            slot.alive = true
            slot.logs = `Starting ${command}\nListening on http://localhost:3000\n`
          }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      if (cmd === 'list-panes' && argv[2] === '-t') {
        const handle = argv[3]!
        const slot = slots.get(handle)
        if (!slot) return { exitCode: 1, stdout: '', stderr: 'can\'t find session' }
        return { exitCode: 0, stdout: slot.alive ? '0\n' : '1\n', stderr: '' }
      }
      if (cmd === 'capture-pane') {
        const handle = argv[5]!
        const slot = slots.get(handle)
        if (!slot) return { exitCode: 1, stdout: '', stderr: 'no pane' }
        return { exitCode: 0, stdout: slot.logs, stderr: '' }
      }
      if (cmd === 'kill-session') {
        stopCalls += 1
        slots.delete(argv[3]!)
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      if (cmd === 'send-keys') {
        const handle = argv[4]!
        const input = argv[5]!
        const slot = slots.get(handle)
        if (!slot) return { exitCode: 1, stdout: '', stderr: 'no pane' }
        slot.sent.push(input)
        slot.logs += `[input:${input}]\n`
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      return { exitCode: 1, stdout: '', stderr: `unhandled tmux command ${cmd}` }
    },
  }

  return {
    runner,
    slots,
    setActive(v: boolean) { active = v },
    setNextCrash(v: boolean) { nextSlotDeadOnProbe = v },
    getStopCalls() { return stopCalls },
  }
}

describe('ServiceManager lifecycle, ask/auto proposals, and workspace discovery', () => {
  test('listWorkspace filters discovered entries to current workspace, deduplicates managed leases, and counts hidden others', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-bsh-mgr-'))
    const otherWs = mkdtempSync(join(tmpdir(), 'dsh-bsh-other-'))
    try {
      const sub = join(ws, 'apps', 'web')
      mkdirSync(sub, { recursive: true })
      const canonWs = realpathSync(ws)
      const canonSub = realpathSync(sub)
      const canonOther = realpathSync(otherWs)

      const env = createFakeTmuxEnv(canonWs, [
        `user-dev:0.0\tvite\tuser-dev\t${canonSub}\tpnpm dev\trunning`,
        `other-proj:0.0\tapi\tother-proj\t${canonOther}\tpython app.py\trunning`,
      ])
      const cfg = normalizeConfig({ decisionMode: 'auto', readinessWindowMs: 500 }, BUILTIN_PRESETS)
      const store = new ServiceStore()
      const manager = new ServiceManager(
        cfg,
        env.runner,
        store,
        { request: async () => { throw new Error('unexpected ask') } },
        { pollIntervalMs: 10, sendSettleMs: 5 },
      )

      const started = await manager.ensureService(canonWs, 's1', {
        name: 'api',
        command: 'node server.js',
        readyPattern: 'Listening',
      })
      assert.equal(started.status, 'started')
      assert.equal(started.readiness, 'matched')

      const list = await manager.listWorkspace(canonWs)
      assert.equal(list.running.length, 1)
      assert.equal(list.running[0]?.name, 'api')
      assert.equal(list.discovered.length, 1)
      assert.equal(list.discovered[0]?.handle, 'user-dev:0.0')
      assert.equal(list.hiddenOtherWorkspaceCount, 1)
      assert.equal(list.hosts.find(h => h.id === 'tmux')?.availability, 'active')
      assert.equal(list.hosts.find(h => h.id === 'herdr-core')?.availability, 'unavailable')

      // Idempotent ensure reuses running lease without prompting
      const again = await manager.ensureService(canonWs, 's1', { name: 'api', command: 'node server.js' })
      assert.equal(again.status, 'already_running')

      // Mark slot externally dead -> pruned into recentlyExited
      for (const slot of env.slots.values()) slot.alive = false
      const afterExit = await manager.listWorkspace(canonWs)
      assert.equal(afterExit.running.length, 0)
      assert.equal(afterExit.recentlyExited.length, 1)
      assert.equal(afterExit.recentlyExited[0]?.name, 'api')
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(otherWs, { recursive: true, force: true })
    }
  })

  test('ask mode supports user edits, cancellation, approval-never fail-closed, preferences, crash capture, and abort cleanup', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-bsh-ask-'))
    try {
      const sub = join(ws, 'packages', 'web')
      mkdirSync(sub, { recursive: true })
      const canonWs = realpathSync(ws)

      const env = createFakeTmuxEnv(canonWs)
      const cfg = normalizeConfig({ decisionMode: 'ask', readinessWindowMs: 500 }, BUILTIN_PRESETS)
      const store = new ServiceStore()
      let nextDecision!: (proposal: LaunchProposal) => LaunchDecision
      const seenProposals: LaunchProposal[] = []

      const manager = new ServiceManager(
        cfg,
        env.runner,
        store,
        {
          async request(proposal) {
            seenProposals.push(proposal)
            return nextDecision(proposal)
          },
        },
        { pollIntervalMs: 10, sendSettleMs: 5 },
      )

      // 1. approval policy 'never' fails closed in ask mode
      await assert.rejects(
        () => manager.ensureService(canonWs, 's1', { name: 'web', command: 'pnpm dev' }, { isApprovalNever: () => true }),
        /approval policy is "never"/,
      )

      // 2. User cancels launch proposal
      nextDecision = p => ({ proposalId: p.proposalId, action: 'cancel', reason: 'not now' })
      const cancelled = await manager.ensureService(canonWs, 's1', { name: 'web', command: 'pnpm dev' })
      assert.deepEqual(cancelled, { status: 'cancelled', name: 'web', reason: 'not now' })

      // 3. User edits name, command, and cwd in proposal card
      nextDecision = p => ({
        proposalId: p.proposalId,
        action: 'confirm',
        name: 'frontend',
        hostId: 'tmux',
        command: 'pnpm dev --port 5173',
        cwd: 'packages/web',
      })
      const edited = await manager.ensureService(canonWs, 's1', {
        name: 'web',
        command: 'pnpm dev',
        readyPattern: 'Listening',
      })
      assert.equal(edited.status, 'started')
      assert.equal(edited.name, 'frontend')
      assert.equal(edited.modifiedByUser, true)
      assert.equal(edited.cwd, realpathSync(sub))

      // 4. Send input & read logs & stop
      const sent = await manager.sendInput(canonWs, 'frontend', 'r\n')
      assert.equal(sent.status, 'sent')
      assert.match(sent.logs, /\[input:r\n\]/)

      const logs = await manager.readLogs(canonWs, 'frontend', 20)
      assert.equal(logs.status, 'running')

      const stopped = await manager.stopService(canonWs, 'frontend')
      assert.equal(stopped.status, 'stopped')
      assert.equal((await manager.stopService(canonWs, 'frontend')).status, 'not_running')

      // 5. Remembered preference pre-fills command/cwd on next proposal for 'frontend'
      nextDecision = p => {
        assert.equal(p.recommendedCommand, 'pnpm dev --port 5173')
        assert.equal(p.recommendedCwd, 'packages/web')
        return { proposalId: p.proposalId, action: 'cancel' }
      }
      await manager.ensureService(canonWs, 's1', { name: 'frontend' })

      // 6. Startup crash during readiness window returns status: 'failed' with crash logs
      env.setNextCrash(true)
      nextDecision = p => ({
        proposalId: p.proposalId,
        action: 'confirm',
        name: 'broken',
        hostId: 'tmux',
        command: 'exit 1',
        cwd: '.',
      })
      const crashed = await manager.ensureService(canonWs, 's1', { name: 'broken', command: 'exit 1' })
      assert.equal(crashed.status, 'failed')
      assert.match(crashed.logs, /EADDRINUSE|already in use/)
      env.setNextCrash(false)

      // 7. Abort during readiness window stops the half-started slot
      const abortController = new AbortController()
      const stopsBefore = env.getStopCalls()
      nextDecision = p => {
        setTimeout(() => abortController.abort(), 30)
        return {
          proposalId: p.proposalId,
          action: 'confirm',
          name: 'slow',
          hostId: 'tmux',
          command: 'sleep 30',
          cwd: '.',
        }
      }
      await assert.rejects(
        () => manager.ensureService(
          canonWs,
          's1',
          { name: 'slow', command: 'sleep 30', readyTimeoutMs: 2000 },
          { signal: abortController.signal },
        ),
        /aborted during the readiness/,
      )
      assert.ok(env.getStopCalls() > stopsBefore, 'abort must stop half-started slot')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('shareWindowContext exposes cross-workspace entries and presentation spaces and honors recommendedPlacement', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-bsh-share-'))
    const otherWs = mkdtempSync(join(tmpdir(), 'dsh-bsh-share-other-'))
    try {
      const canonWs = realpathSync(ws)
      const canonOther = realpathSync(otherWs)
      const spawnArgvs: Array<readonly string[]> = []
      const runner: SubprocessRunner = {
        async resolveExecutable(program) {
          return program === 'hc' ? '/usr/local/bin/hc' : undefined
        },
        async run(spec): Promise<CommandExecutionResult> {
          const argv = spec.argv
          if (argv[0] === 'hc' && argv[1] === '--version') return { exitCode: 0, stdout: 'hc 0.1.0\n', stderr: '' }
          if (argv[0] === '/bin/sh') return { exitCode: 0, stdout: '', stderr: '' }
          if (argv[0] === 'hc' && argv[1] === 'ls') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                terminals: [
                  { address: 't1', name: 'local', cwd: canonWs, state: 'live' },
                  { address: 't2', name: 'other', cwd: canonOther, state: 'live' },
                ],
              }),
              stderr: '',
            }
          }
          if (argv[0] === 'herdr-app' && argv[1] === 'ls') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                spaces: [
                  { id: 'sp-ws', name: 'ws', folder: canonWs, machine: null, tabs: [] },
                  { id: 'sp-other', name: 'other', folder: canonOther, machine: null, tabs: [{ id: 'tab-other', name: 'logs' }] },
                ],
              }),
              stderr: '',
            }
          }
          if (argv[0] === 'hc' && argv[1] === 'run') {
            spawnArgvs.push(argv)
            return { exitCode: 0, stdout: '{"address":"t99","state":"live"}\n', stderr: '' }
          }
          if (argv[0] === 'hc' && argv[1] === 'get') {
            return { exitCode: 0, stdout: '{"address":"t99","state":"live"}\n', stderr: '' }
          }
          if (argv[0] === 'hc' && argv[1] === 'read') return { exitCode: 0, stdout: 'ready\n', stderr: '' }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      }

      const cfg = normalizeConfig({ decisionMode: 'ask', readinessWindowMs: 500 }, [HERDR_CORE_PRESET])
      let seenProposal: LaunchProposal | undefined
      const manager = new ServiceManager(
        cfg,
        runner,
        new ServiceStore(),
        {
          async request(proposal) {
            seenProposal = proposal
            return { proposalId: proposal.proposalId, action: 'cancel' }
          },
        },
        { pollIntervalMs: 10, sendSettleMs: 5 },
      )

      // Default off: hides other-workspace entries, omits presentations, ignores recommendedPlacement.
      const hidden = await manager.listWorkspace(canonWs)
      assert.equal(hidden.discovered.length, 1)
      assert.equal(hidden.hiddenOtherWorkspaceCount, 1)
      assert.equal(hidden.presentations, undefined)
      await manager.ensureService(canonWs, 's1', {
        name: 'web',
        command: 'pnpm dev',
        recommendedPlacement: { space: 'sp-other', tab: 'tab-other' },
      })
      assert.equal(seenProposal?.recommendedPlacement, undefined)

      // Opt-in on: exposes all entries + spaces/tabs, forwards in ask mode, applies in auto mode.
      await manager.updateSettings({ shareWindowContext: true })
      const shared = await manager.listWorkspace(canonWs)
      assert.equal(shared.windowContextShared, true)
      assert.equal(shared.discovered.length, 2)
      assert.equal(shared.hiddenOtherWorkspaceCount, 0)
      assert.equal(shared.presentations?.[0]?.spaces.length, 2)

      await manager.ensureService(canonWs, 's1', {
        name: 'web',
        command: 'pnpm dev',
        recommendedPlacement: { space: 'sp-other', tab: 'tab-other' },
      })
      assert.deepEqual(seenProposal?.recommendedPlacement, { space: 'sp-other', tab: 'tab-other' })

      await manager.updateSettings({ decisionMode: 'auto' })
      const started = await manager.ensureService(canonWs, 's1', {
        name: 'web',
        command: 'pnpm dev',
        recommendedPlacement: { space: 'sp-other', tab: 'tab-other' },
      })
      assert.equal(started.status, 'started')
      assert.deepEqual(spawnArgvs[0]?.slice(10, 14), ['herdr.space=sp-other', '--label', 'herdr.tab=tab-other', '--'])

      // Tool rejects existing tab inside a new space.
      const tools = createTools({
        manager,
        workingDirectory: { ensure: async () => canonWs, host: () => undefined },
      })
      const ensureTool = tools.find(tool => tool.name === 'service_ensure') as unknown as {
        execute: (args: unknown, exec: unknown) => Promise<unknown>
      }
      await assert.rejects(
        () => ensureTool.execute(
          { name: 'api', command: 'node index.js', recommendedPlacement: { space: 'new', tab: 'tab-1' } },
          { agent: { session: { id: 's1' } }, signal: new AbortController().signal },
        ),
        /cannot target an existing tab when space is "new"/,
      )
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(otherWs, { recursive: true, force: true })
    }
  })
})
