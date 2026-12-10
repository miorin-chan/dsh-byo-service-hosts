import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  discoverEntries,
  parseDiscoverOutput,
  probeHostAvailability,
  probeService,
  readServiceLogs,
  sendServiceInput,
  spawnService,
  stopServiceSlot,
  type CommandExecutionResult,
  type SubprocessRunner,
} from '../lib/driver.js'
import { HERDR_PRESET, PM2_PRESET, TMUX_PRESET, WEZTERM_PRESET } from '../lib/presets.js'

function mockRunner(options: {
  executables?: Record<string, string | undefined>
  sockets?: Record<string, boolean>
  onRun?: (argv: readonly string[], cwd: string) => CommandExecutionResult
}): { runner: SubprocessRunner; calls: Array<readonly string[]> } {
  const calls: Array<readonly string[]> = []
  const runner: SubprocessRunner = {
    async resolveExecutable(program) {
      return options.executables?.[program]
    },
    async socketExists(socketPath) {
      return options.sockets?.[socketPath] ?? false
    },
    async run(spec) {
      calls.push(spec.argv)
      return options.onRun?.(spec.argv, spec.cwd) ?? { exitCode: 0, stdout: '', stderr: '' }
    },
  }
  return { runner, calls }
}

describe('driver availability probing, discovery, and lifecycle', () => {
  test('probeHostAvailability distinguishes unavailable, ready, and active without waking cold daemons', async () => {
    // 1. Missing binary -> unavailable
    {
      const { runner, calls } = mockRunner({ executables: {} })
      const res = await probeHostAvailability(runner, TMUX_PRESET)
      assert.equal(res.availability, 'unavailable')
      assert.match(res.reason ?? '', /not found on PATH/)
      assert.equal(calls.length, 0)
    }

    // 2. tmux installed but no running server -> ready
    {
      const { runner } = mockRunner({
        executables: { tmux: '/opt/homebrew/bin/tmux' },
        onRun(argv) {
          if (argv[1] === '-V') return { exitCode: 0, stdout: 'tmux 3.8\n', stderr: '' }
          if (argv[1] === 'list-sessions') return { exitCode: 1, stdout: '', stderr: 'no server running' }
          return { exitCode: 1, stdout: '', stderr: '' }
        },
      })
      const res = await probeHostAvailability(runner, TMUX_PRESET)
      assert.equal(res.availability, 'ready')
    }

    // 3. tmux with active server -> active
    {
      const { runner } = mockRunner({
        executables: { tmux: '/opt/homebrew/bin/tmux' },
        onRun(argv) {
          if (argv[1] === '-V') return { exitCode: 0, stdout: 'tmux 3.8\n', stderr: '' }
          if (argv[1] === 'list-sessions') return { exitCode: 0, stdout: 'dev: 1 windows\n', stderr: '' }
          return { exitCode: 1, stdout: '', stderr: '' }
        },
      })
      const res = await probeHostAvailability(runner, TMUX_PRESET)
      assert.equal(res.availability, 'active')
    }

    // 4. pm2 uses --help (never -v) and checks rpc.sock for active vs ready
    {
      const { runner, calls } = mockRunner({
        executables: { pm2: '/usr/local/bin/pm2' },
        sockets: { '/tmp/pm2-home/rpc.sock': false },
        onRun(argv) {
          if (argv[1] === '--help') return { exitCode: 0, stdout: 'Usage: pm2 [options]', stderr: '' }
          return { exitCode: 1, stdout: '', stderr: '' }
        },
      })
      const readyRes = await probeHostAvailability(runner, PM2_PRESET, undefined, '/tmp/pm2-home')
      assert.equal(readyRes.availability, 'ready')
      assert.deepEqual(calls, [['pm2', '--help']])

      const { runner: warmRunner } = mockRunner({
        executables: { pm2: '/usr/local/bin/pm2' },
        sockets: { '/tmp/pm2-home/rpc.sock': true },
        onRun: () => ({ exitCode: 0, stdout: 'Usage: pm2', stderr: '' }),
      })
      const activeRes = await probeHostAvailability(warmRunner, PM2_PRESET, undefined, '/tmp/pm2-home')
      assert.equal(activeRes.availability, 'active')
    }

    // 5. wezterm without active GUI mux -> unavailable (never auto-starts)
    {
      const { runner } = mockRunner({
        executables: { wezterm: '/opt/homebrew/bin/wezterm' },
        onRun: () => ({ exitCode: 1, stdout: '', stderr: 'no mux socket running' }),
      })
      const res = await probeHostAvailability(runner, WEZTERM_PRESET)
      assert.equal(res.availability, 'unavailable')
      assert.match(res.reason ?? '', /no mux socket/)
    }
  })

  test('discoverEntries skips non-active hosts and parses TSV/JSON outputs across presets', async () => {
    const { runner, calls } = mockRunner({
      onRun: () => ({ exitCode: 0, stdout: 'should-not-run', stderr: '' }),
    })
    assert.deepEqual(await discoverEntries(runner, TMUX_PRESET, 'ready'), [])
    assert.deepEqual(await discoverEntries(runner, PM2_PRESET, 'unavailable'), [])
    assert.equal(calls.length, 0, 'discover must never run on ready or unavailable hosts')

    const tmuxParsed = parseDiscoverOutput(
      'tmux',
      TMUX_PRESET.discover!,
      'work:0.0\tdev\twork\t/tmp/ws\tpnpm dev\trunning\n',
    )
    assert.equal(tmuxParsed.length, 1)
    assert.equal(tmuxParsed[0]?.handle, 'work:0.0')
    assert.equal(tmuxParsed[0]?.container, 'work')
    assert.equal(tmuxParsed[0]?.command, 'pnpm dev')

    const herdrParsed = parseDiscoverOutput(
      'herdr',
      HERDR_PRESET.discover!,
      JSON.stringify({
        workspaces: [{
          id: 'ws-1',
          tabs: [{
            panes: [{
              pane_id: 'pane-9',
              label: 'vite',
              workspace_id: 'ws-1',
              foreground_cwd: '/tmp/ws',
              argv: ['pnpm', 'dev'],
              status: 'running',
            }],
          }],
        }],
      }),
    )
    assert.equal(herdrParsed.length, 1)
    assert.equal(herdrParsed[0]?.handle, 'pane-9')
    assert.equal(herdrParsed[0]?.command, 'pnpm dev')

    const pm2Parsed = parseDiscoverOutput(
      'pm2',
      PM2_PRESET.discover!,
      JSON.stringify([{
        name: 'api-worker',
        pm2_env: { pm_cwd: '/tmp/ws', args: ['-lc', 'node server.js'], status: 'online' },
      }]),
    )
    assert.equal(pm2Parsed.length, 1)
    assert.equal(pm2Parsed[0]?.handle, 'api-worker')
    assert.equal(pm2Parsed[0]?.status, 'online')
  })

  test('spawnService captures handle, runs afterSpawn, and rolls back slot if afterSpawn fails', async () => {
    const { runner, calls } = mockRunner({
      onRun(argv) {
        if (argv[1] === 'tab' && argv[2] === 'create') {
          return { exitCode: 0, stdout: '{"pane_id":"pane-42"}', stderr: '' }
        }
        if (argv[1] === 'pane' && argv[2] === 'run') {
          return { exitCode: 1, stdout: '', stderr: 'pane run failed' }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })

    await assert.rejects(
      () => spawnService(runner, HERDR_PRESET, {
        id: 'dsh-x-web',
        name: 'web',
        title: 'repo:web',
        cwd: '/tmp',
        shell: '/bin/zsh',
        command: 'pnpm dev',
        wrappedCommand: 'pnpm dev',
      }, '/tmp'),
      /afterSpawn step failed on Herdr/,
    )
    assert.deepEqual(calls[2], ['herdr', 'pane', 'close', 'pane-42'])
  })

  test('probeService handles shell exit sentinel and exec stdoutRegex; sendServiceInput rejects PM2', async () => {
    const nonce = '0123456789abcdef'
    const { runner: herdrRunner } = mockRunner({
      onRun(argv) {
        if (argv[2] === 'get') return { exitCode: 0, stdout: '{"pane_id":"p1"}', stderr: '' }
        if (argv[2] === 'read') return { exitCode: 0, stdout: `boom\n[dsh-exit:${nonce}:7]\n`, stderr: '' }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    const herdrProbe = await probeService(herdrRunner, HERDR_PRESET, { handle: 'p1' }, '/tmp', nonce)
    assert.deepEqual(herdrProbe, { alive: false, exitCode: 7 })
    const cleanLogs = await readServiceLogs(herdrRunner, HERDR_PRESET, { handle: 'p1' }, '/tmp', 10)
    assert.equal(cleanLogs, 'boom')

    const { runner: pm2Runner } = mockRunner({
      onRun: () => ({ exitCode: 0, stdout: '0\n', stderr: '' }),
    })
    const pm2Stopped = await probeService(pm2Runner, PM2_PRESET, { handle: 'dsh-x-api' }, '/tmp', '')
    assert.deepEqual(pm2Stopped, { alive: false })

    await assert.rejects(
      () => sendServiceInput(pm2Runner, PM2_PRESET, { handle: 'dsh-x-api' }, '/tmp', 'r\n'),
      /does not support interactive input/,
    )
    await stopServiceSlot(pm2Runner, PM2_PRESET, { handle: 'dsh-x-api' }, '/tmp')
  })
})
