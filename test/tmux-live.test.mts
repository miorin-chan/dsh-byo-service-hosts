import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeConfig, type HostProfile } from '../lib/config.js'
import type { CommandExecutionResult, SubprocessRunner } from '../lib/driver.js'
import { ServiceManager } from '../lib/manager.js'
import { TMUX_PRESET } from '../lib/presets.js'
import { ServiceStore } from '../lib/store.js'

/**
 * A host process without a UTF-8 locale. tmux also assumes UTF-8 when `TMUX` is
 * set, so running the tests from a tmux pane must not hide a locale failure.
 */
const HOST_ENV: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', TMUX: undefined }

function runDirect(argv: readonly string[], cwd: string, timeoutMs = 5_000): Promise<CommandExecutionResult> {
  return new Promise(resolve => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: HOST_ENV, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', err => {
      clearTimeout(timer)
      resolve({ exitCode: 127, stdout, stderr: err.message })
    })
    child.on('close', exitCode => {
      clearTimeout(timer)
      resolve({ exitCode, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) })
    })
  })
}

async function waitForPaneReady(socketName: string, sessionName: string, expectedCwd: string): Promise<void> {
  const deadline = Date.now() + 3_000
  let lastPath = ''
  let lastPane = ''
  while (Date.now() < deadline) {
    const pathRes = await runDirect(
      ['tmux', '-u', '-L', socketName, 'list-panes', '-t', sessionName, '-F', '#{pane_current_path}'],
      tmpdir(),
    )
    const paneRes = await runDirect(
      ['tmux', '-L', socketName, 'capture-pane', '-p', '-t', sessionName],
      tmpdir(),
    )
    lastPath = pathRes.stdout.trim()
    lastPane = paneRes.stdout
    if (pathRes.exitCode === 0 && lastPath === expectedCwd && paneRes.exitCode === 0 && lastPane.includes('PANE_READY')) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(
    `tmux pane "${sessionName}" did not settle in ${expectedCwd} within 3000ms (lastPath=${JSON.stringify(lastPath)}, pane=${JSON.stringify(lastPane.trim())})`,
  )
}

function createIsolatedTmuxProfile(socketName: string): HostProfile {
  const withSocket = (argv: readonly string[]): readonly string[] =>
    argv[0] === 'tmux' ? ['tmux', '-L', socketName, '-f', '/dev/null', ...argv.slice(1)] : argv

  return {
    ...TMUX_PRESET,
    availabilityProbe: { ...TMUX_PRESET.availabilityProbe, argv: ['tmux', '-V'] },
    activityProbe: {
      kind: 'command',
      probe: { argv: ['tmux', '-L', socketName, 'list-sessions'], timeoutMs: 3_000 },
    },
    discover: {
      ...TMUX_PRESET.discover!,
      argv: withSocket(TMUX_PRESET.discover!.argv),
    },
    spawn: { ...TMUX_PRESET.spawn, argv: withSocket(TMUX_PRESET.spawn.argv) },
    afterSpawn: TMUX_PRESET.afterSpawn.map(step => ({ ...step, argv: withSocket(step.argv) })),
    probe: { ...TMUX_PRESET.probe, argv: withSocket(TMUX_PRESET.probe.argv) },
    logs: { ...TMUX_PRESET.logs, argv: withSocket(TMUX_PRESET.logs.argv) },
    stop: { ...TMUX_PRESET.stop, argv: withSocket(TMUX_PRESET.stop.argv) },
    send: { ...TMUX_PRESET.send!, argv: withSocket(TMUX_PRESET.send!.argv) },
  }
}

test('live isolated tmux E2E without a UTF-8 locale: ready -> active, workspace discovery, ensure/logs/send/crash/stop', async t => {
  const versionCheck = await runDirect(['tmux', '-V'], tmpdir())
  if (versionCheck.exitCode !== 0) {
    t.skip('tmux is not installed in this environment')
    return
  }

  const socketName = `dsh-byo-test-${randomUUID().slice(0, 8)}`
  const ws = mkdtempSync(join(tmpdir(), 'dsh-bsh-live-工作区-'))
  const otherWs = mkdtempSync(join(tmpdir(), 'dsh-bsh-live-other-'))
  const sub = join(ws, 'app')
  mkdirSync(sub, { recursive: true })
  const canonWs = realpathSync(ws)
  const canonOther = realpathSync(otherWs)

  const runner: SubprocessRunner = {
    async resolveExecutable(program) {
      return program === 'tmux' ? 'tmux' : undefined
    },
    async run(spec) {
      return runDirect(spec.argv, spec.cwd, spec.timeoutMs)
    },
  }

  const profile = createIsolatedTmuxProfile(socketName)
  const config = normalizeConfig({ decisionMode: 'auto', readinessWindowMs: 1200 }, [profile])
  const manager = new ServiceManager(
    config,
    runner,
    new ServiceStore(),
    { request: async () => { throw new Error('auto mode must not prompt') } },
    { pollIntervalMs: 100, sendSettleMs: 250, shell: '/bin/sh' },
  )

  try {
    // 1. Cold isolated tmux server starts in 'ready' state without waking daemon
    const coldHosts = await manager.probeHosts()
    assert.equal(coldHosts[0]?.availability, 'ready')

    // 2. Verify Unix socket creation is permitted (gracefully skip only inside restricted sandbox)
    const probeSocket = await runDirect(
      ['tmux', '-L', socketName, '-f', '/dev/null', 'new-session', '-d', '-s', 'unmanaged-in', '-c', sub, '/bin/sh', '-c', 'echo PANE_READY; exec sleep 30'],
      tmpdir(),
    )
    if (probeSocket.exitCode !== 0 && /Operation not permitted|EPERM|Permission denied/i.test(probeSocket.stderr)) {
      t.skip(`sandbox blocks tmux Unix socket creation: ${probeSocket.stderr.trim()}`)
      return
    }
    assert.equal(probeSocket.exitCode, 0, `unexpected tmux error: ${probeSocket.stderr}`)

    // Also start an unmanaged session in another workspace to verify cwd scoping
    const otherSession = await runDirect(
      ['tmux', '-L', socketName, '-f', '/dev/null', 'new-session', '-d', '-s', 'unmanaged-out', '-c', canonOther, '/bin/sh', '-c', 'echo PANE_READY; exec sleep 30'],
      tmpdir(),
    )
    if (otherSession.exitCode !== 0 && /Operation not permitted|EPERM|Permission denied|no server running|lost server/i.test(otherSession.stderr)) {
      t.skip(`sandbox blocks tmux server persistence: ${otherSession.stderr.trim()}`)
      return
    }
    assert.equal(otherSession.exitCode, 0, `unexpected tmux error on second session: ${otherSession.stderr}`)

    const canonSub = realpathSync(sub)
    await waitForPaneReady(socketName, 'unmanaged-in', canonSub)
    await waitForPaneReady(socketName, 'unmanaged-out', canonOther)

    // 3. Server is now 'active' and workspace discovery exposes only 'unmanaged-in'
    const warmList = await manager.listWorkspace(canonWs)
    assert.equal(warmList.hosts[0]?.availability, 'active')
    assert.equal(warmList.discovered.some(d => d.container === 'unmanaged-in'), true)
    assert.equal(warmList.discovered.some(d => d.container === 'unmanaged-out'), false)
    assert.equal(warmList.hiddenOtherWorkspaceCount, 1)

    // 4. Start a managed service with readyPattern, verify idempotency, logs, interactive send, and stop
    const started = await manager.ensureService(canonWs, 'live-s1', {
      name: 'echo-svc',
      command: 'echo "SERVER_READY_LIVE"; cat',
      readyPattern: 'SERVER_READY_LIVE',
      readyTimeoutMs: 5000,
    })
    assert.equal(started.status, 'started')
    assert.equal(started.readiness, 'matched')

    const reused = await manager.ensureService(canonWs, 'live-s1', {
      name: 'echo-svc',
      command: 'echo "SERVER_READY_LIVE"; cat',
    })
    assert.equal(reused.status, 'already_running')

    const sent = await manager.sendInput(canonWs, 'echo-svc', 'PING_FROM_SEND 输入\n')
    assert.equal(sent.status, 'sent')
    const logs = await manager.readLogs(canonWs, 'echo-svc', 30)
    assert.equal(logs.status, 'running')
    assert.match(logs.logs, /SERVER_READY_LIVE/)
    assert.match(logs.logs, /PING_FROM_SEND 输入/)

    const stopped = await manager.stopService(canonWs, 'echo-svc')
    assert.equal(stopped.status, 'stopped')

    // 5. Immediate crash preserves crash output via remain-on-exit
    const crashed = await manager.ensureService(canonWs, 'live-s1', {
      name: 'crash-svc',
      command: 'echo "CRASH_MARKER_42"; exit 1',
      readyTimeoutMs: 3000,
    })
    assert.equal(crashed.status, 'failed')
    assert.match(crashed.logs, /CRASH_MARKER_42/)
  } finally {
    await runDirect(['tmux', '-L', socketName, 'kill-server'], tmpdir())
    if (typeof process.getuid === 'function') {
      rmSync(join('/tmp', `tmux-${process.getuid()}`, socketName), { force: true })
    }
    rmSync(ws, { recursive: true, force: true })
    rmSync(otherWs, { recursive: true, force: true })
  }
})
