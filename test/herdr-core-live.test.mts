import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeConfig } from '../lib/config.js'
import type { CommandExecutionResult, SubprocessRunner } from '../lib/driver.js'
import { ServiceManager } from '../lib/manager.js'
import { HERDR_CORE_PRESET } from '../lib/presets.js'
import { ServiceStore } from '../lib/store.js'

function hcRunner(env: NodeJS.ProcessEnv): SubprocessRunner {
  const runDirect = (argv: readonly string[], cwd: string, timeoutMs = 5_000): Promise<CommandExecutionResult> =>
    new Promise(resolve => {
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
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

  return {
    async resolveExecutable(program) {
      return program === 'hc' ? 'hc' : undefined
    },
    async run(spec) {
      return runDirect(spec.argv, spec.cwd, spec.timeoutMs)
    },
  }
}

function parseAddress(stdout: string): string {
  const parsed = JSON.parse(stdout) as { address?: unknown }
  assert.equal(typeof parsed.address, 'string')
  return parsed.address
}

test('live isolated hc E2E: ready -> active, discovery, ensure/logs/send/crash/stop', async t => {
  const version = spawnSync('hc', ['--version'], { encoding: 'utf8' })
  if (version.status !== 0) {
    t.skip('hc (herdr-core CLI) is not installed in this environment')
    return
  }

  // hc core sockets live under XDG_RUNTIME_DIR and must stay short on macOS.
  const hcHome = mkdtempSync('/tmp/dsh-bsh-hc-')
  const ws = mkdtempSync(join(tmpdir(), 'dsh-bsh-hc-ws-'))
  const otherWs = mkdtempSync(join(tmpdir(), 'dsh-bsh-hc-other-'))
  const sub = join(ws, 'app')
  mkdirSync(sub, { recursive: true })
  const canonWs = realpathSync(ws)
  const canonOther = realpathSync(otherWs)
  const canonSub = realpathSync(sub)
  const session = `dsh-${randomUUID().slice(0, 8)}`
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HC_SESSION: session,
    XDG_CONFIG_HOME: join(hcHome, 'config'),
    XDG_STATE_HOME: join(hcHome, 'state'),
    XDG_RUNTIME_DIR: join(hcHome, 'run'),
    HERDR_APP_HOME: join(hcHome, 'herdr-app'),
  }
  const socketPath = join(hcHome, 'run', 'herdr-core', `${session}.sock`)
  const runner = hcRunner(env)
  const direct = async (argv: readonly string[], cwd = canonWs): Promise<CommandExecutionResult> => {
    const result = await runner.run({ argv, cwd, timeoutMs: 5_000 })
    return result
  }
  const created: string[] = []
  const spawnTerminal = async (name: string, cwd: string, command: string): Promise<string> => {
    const result = await direct([
      'hc',
      'run',
      '--bg',
      '--json',
      '--cwd',
      cwd,
      '--no-parent',
      '--no-notify',
      '--',
      '/bin/sh',
      '-lc',
      command,
    ])
    assert.equal(result.exitCode, 0, `hc run failed: ${result.stderr}`)
    const address = parseAddress(result.stdout)
    created.push(address)
    return address
  }
  const waitForOutput = async (address: string, marker: string): Promise<void> => {
    const deadline = Date.now() + 3_000
    let last = ''
    while (Date.now() < deadline) {
      const result = await direct(['hc', 'read', address, '--lines', '5'])
      last = result.stdout
      if (result.exitCode === 0 && last.includes(marker)) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`hc terminal "${address}" did not print ${JSON.stringify(marker)} within 3000ms (last=${JSON.stringify(last)})`)
  }

  const config = normalizeConfig({ decisionMode: 'auto', readinessWindowMs: 1_200 }, [HERDR_CORE_PRESET])
  const manager = new ServiceManager(
    config,
    runner,
    new ServiceStore(),
    { request: async () => { throw new Error('auto mode must not prompt') } },
    { pollIntervalMs: 100, sendSettleMs: 250, shell: '/bin/sh' },
  )

  try {
    // 1. Cold isolated core: probe reports ready and does not create the socket.
    const coldHosts = await manager.probeHosts()
    assert.equal(coldHosts[0]?.availability, 'ready')
    assert.equal(existsSync(socketPath), false, 'activity probe must not wake the hc core')

    // 2. Start unmanaged terminals inside and outside the workspace.
    const unmanagedResult = await direct([
      'hc',
      'run',
      '--bg',
      '--json',
      '--cwd',
      canonSub,
      '--no-parent',
      '--no-notify',
      '--',
      '/bin/sh',
      '-lc',
      'echo PANE_READY; exec sleep 30',
    ])
    if (
      unmanagedResult.exitCode !== 0
      && /Operation not permitted|EPERM|Permission denied|spawn_failed/i.test(unmanagedResult.stderr)
    ) {
      t.skip(`sandbox blocks hc terminal spawn: ${unmanagedResult.stderr.trim()}`)
      return
    }
    assert.equal(unmanagedResult.exitCode, 0, `hc run failed: ${unmanagedResult.stderr}`)
    const unmanaged = parseAddress(unmanagedResult.stdout)
    created.push(unmanaged)
    await spawnTerminal('unmanaged-out', canonOther, 'echo PANE_READY; exec sleep 30')
    await waitForOutput(unmanaged, 'PANE_READY')

    // 3. Active host + discovery scoped to the workspace.
    const warmList = await manager.listWorkspace(canonWs)
    assert.equal(warmList.hosts[0]?.availability, 'active')
    assert.equal(warmList.discovered.some(entry => entry.handle === unmanaged), true)
    assert.equal(warmList.discovered.some(entry => entry.cwd === canonOther), false)
    assert.equal(warmList.hiddenOtherWorkspaceCount, 1)

    // 4. Managed service lifecycle: start with readyPattern, idempotent reuse, logs, send, stop.
    const started = await manager.ensureService(canonWs, 'live-s1', {
      name: 'echo-svc',
      command: 'echo HC_READY; read line; echo GOT:$line; sleep 30',
      readyPattern: 'HC_READY',
    })
    assert.equal(started.status, 'started')
    if (started.status === 'started') {
      assert.equal(started.readiness, 'matched')
      assert.equal(started.host, 'herdr-core')
      assert.match(started.locationHint, /hc attach /)
      created.push(started.handle)
      const labelsResult = await direct(['hc', 'get', started.handle, '--json'])
      assert.equal(labelsResult.exitCode, 0)
      const labels = (JSON.parse(labelsResult.stdout) as { labels?: Record<string, string> }).labels ?? {}
      assert.match(labels['herdr.space'] ?? '', /^dsh-/)
      assert.ok((labels['herdr.tab'] ?? '').startsWith('dsh-'))
    }
    const again = await manager.ensureService(canonWs, 'live-s1', {
      name: 'echo-svc',
      command: 'echo HC_READY; read line; echo GOT:$line; sleep 30',
    })
    assert.equal(again.status, 'already_running')

    const sent = await manager.sendInput(canonWs, 'echo-svc', 'ping')
    assert.equal(sent.status, 'sent')
    const logsAfterSend = await manager.readLogs(canonWs, 'echo-svc', 30)
    assert.equal(logsAfterSend.status, 'running')
    assert.match(logsAfterSend.logs, /GOT:ping/)

    const stopped = await manager.stopService(canonWs, 'echo-svc')
    assert.equal(stopped.status, 'stopped')
    const listAfterStop = await manager.listWorkspace(canonWs)
    assert.equal(listAfterStop.running.length, 0)

    // 5. Fast crash keeps logs and removes the lease.
    const crashed = await manager.ensureService(canonWs, 'live-s2', {
      name: 'crash-svc',
      command: 'echo CRASH_ME; exit 3',
    })
    assert.equal(crashed.status, 'failed')
    if (crashed.status === 'failed') {
      assert.match(crashed.logs, /CRASH_ME/)
      created.push(crashed.handle)
    }
  } finally {
    for (const address of new Set(created)) {
      await direct(['hc', 'kill', address, '--json'], canonWs)
      await direct(['hc', 'rm', address, '--json'], canonWs)
    }
    spawnSync('hc', ['server', 'stop'], { env, encoding: 'utf8' })
    rmSync(hcHome, { recursive: true, force: true })
    rmSync(ws, { recursive: true, force: true })
    rmSync(otherWs, { recursive: true, force: true })
  }
})
