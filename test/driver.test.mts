import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  discoverEntries,
  parseDiscoverOutput,
  probeHostAvailability,
  probeService,
  readServiceLogs,
  resolvePresentationPreview,
  sendServiceInput,
  spawnService,
  stopServiceSlot,
  type CommandExecutionResult,
  type SubprocessRunner,
} from '../lib/driver.js'
import { HERDR_CORE_PRESET, PM2_PRESET, TMUX_PRESET, WEZTERM_PRESET } from '../lib/presets.js'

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

    // 6. herdr-core uses the hc CLI; --version must never wake a cold core, while
    //    the core socket distinguishes ready from active without invoking hc.
    {
      const { runner, calls } = mockRunner({
        executables: { hc: '/Users/me/.local/bin/hc' },
        onRun(argv) {
          if (argv[0] === 'hc' && argv[1] === '--version') return { exitCode: 0, stdout: 'hc 0.1.23\n', stderr: '' }
          if (argv[0] === '/bin/sh') return { exitCode: 1, stdout: '', stderr: '' }
          return { exitCode: 1, stdout: '', stderr: '' }
        },
      })
      const res = await probeHostAvailability(runner, HERDR_CORE_PRESET)
      assert.equal(res.availability, 'ready')
      assert.deepEqual(calls[0], ['hc', '--version'])
      assert.equal(calls.some(argv => argv[1] === 'server'), false, 'availability probe must not start the core')

      const { runner: activeRunner, calls: activeCalls } = mockRunner({
        executables: { hc: '/Users/me/.local/bin/hc' },
        onRun(argv) {
          if (argv[0] === 'hc' && argv[1] === '--version') return { exitCode: 0, stdout: 'hc 0.1.23\n', stderr: '' }
          if (argv[0] === '/bin/sh') return { exitCode: 0, stdout: '', stderr: '' }
          return { exitCode: 1, stdout: '', stderr: '' }
        },
      })
      const active = await probeHostAvailability(activeRunner, HERDR_CORE_PRESET)
      assert.equal(active.availability, 'active')
      assert.deepEqual(activeCalls[0], ['hc', '--version'])
      assert.equal(activeCalls[1]?.[0], '/bin/sh')
      assert.match(activeCalls[1]?.[2] ?? '', /herdr-core/)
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

    const herdrCoreParsed = parseDiscoverOutput(
      'herdr-core',
      HERDR_CORE_PRESET.discover!,
      JSON.stringify({
        hidden_finished: 2,
        terminals: [
          {
            address: 't3v',
            agent: 'zsh',
            cwd: '/tmp/dsh-hc-ws',
            state: 'live',
            turn: 0,
            name: 'dsh-web',
            where: 'repo / 1',
          },
          {
            address: 't2q',
            agent: 'node',
            cwd: '/tmp/dsh-hc-ws',
            state: 'live',
            turn: 0,
            where: 'other / 1',
          },
        ],
      }),
    )
    assert.equal(herdrCoreParsed.length, 2)
    assert.equal(herdrCoreParsed[0]?.handle, 't3v')
    assert.equal(herdrCoreParsed[0]?.label, 'dsh-web')
    assert.equal(herdrCoreParsed[0]?.container, 'repo / 1')
    assert.equal(herdrCoreParsed[0]?.cwd, '/tmp/dsh-hc-ws')
    assert.equal(herdrCoreParsed[0]?.command, 'zsh')
    assert.equal(herdrCoreParsed[0]?.status, 'live')
    assert.equal(herdrCoreParsed[1]?.handle, 't2q')
    assert.equal(herdrCoreParsed[1]?.label, 'other / 1')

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

  test('spawnService captures the hc terminal address and rolls back tmux slots when afterSpawn fails', async () => {
    const { runner: hcRunner, calls: hcCalls } = mockRunner({
      onRun(argv) {
        if (argv[0] === 'herdr-app' && argv[1] === 'ls') {
          return { exitCode: 1, stdout: '', stderr: 'herdr-app window is not running' }
        }
        if (argv[0] === 'hc' && argv[1] === 'run') {
          return { exitCode: 0, stdout: '{"address":"t3v","agent":"sh","state":"live"}\n', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected ${argv.join(' ')}` }
      },
    })
    const hcSpawn = await spawnService(hcRunner, HERDR_CORE_PRESET, {
      id: 'dsh-x-web',
      name: 'web',
      title: 'repo:web',
      cwd: '/tmp',
      shell: '/bin/zsh',
      command: 'pnpm dev',
      wrappedCommand: 'pnpm dev',
      workspaceKey: 'abc123def456',
    }, '/tmp')
    assert.deepEqual(hcSpawn, { handle: 't3v' })
    assert.equal(hcCalls.length, 2)
    assert.deepEqual(hcCalls[0], ['herdr-app', 'ls'])
    assert.deepEqual(hcCalls[1], [
      'hc',
      'run',
      '--bg',
      '--json',
      '--keep',
      '--cwd',
      '/tmp',
      '--no-parent',
      '--no-notify',
      '--label',
      'herdr.space=dsh-abc123def456',
      '--label',
      'herdr.tab=dsh-x-web',
      '--',
      '/bin/zsh',
      '-lc',
      'pnpm dev',
    ])

    const { runner, calls } = mockRunner({
      onRun(argv) {
        if (argv[1] === 'new-session') return { exitCode: 0, stdout: '', stderr: '' }
        if (argv[1] === 'set-option') return { exitCode: 0, stdout: '', stderr: '' }
        if (argv[1] === 'respawn-pane') return { exitCode: 1, stdout: '', stderr: 'respawn failed' }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })

    await assert.rejects(
      () => spawnService(runner, TMUX_PRESET, {
        id: 'dsh-x-web',
        name: 'web',
        title: 'repo:web',
        cwd: '/tmp',
        shell: '/bin/zsh',
        command: 'pnpm dev',
        wrappedCommand: 'pnpm dev',
      }, '/tmp'),
      /afterSpawn step failed on tmux/,
    )
    assert.deepEqual(calls[3], ['tmux', 'kill-session', '-t', 'dsh-x-web'])
  })

  test('spawnService discovers herdr-app spaces, chooses the deepest local folder, and retries tab naming', async () => {
    const name = HERDR_CORE_PRESET.presentation!.name!
    const fastProfile = {
      ...HERDR_CORE_PRESET,
      presentation: {
        ...HERDR_CORE_PRESET.presentation!,
        name: { ...name, retries: 2, retryDelayMs: 10 },
      },
    }
    let renames = 0
    const { runner, calls } = mockRunner({
      onRun(argv) {
        if (argv[0] === 'herdr-app' && argv[1] === 'ls') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              spaces: [
                { id: 'sp-root', folder: '/tmp/dsh-pres-ws', machine: null },
                { id: 'sp-nested', folder: '/tmp/dsh-pres-ws/apps/web', machine: null },
                { id: 'sp-remote', folder: '/tmp/dsh-pres-ws/apps/web', machine: 'vps' },
              ],
            }),
            stderr: '',
          }
        }
        if (argv[0] === 'hc' && argv[1] === 'run') {
          return { exitCode: 0, stdout: '{"address":"t55","state":"live"}\n', stderr: '' }
        }
        if (argv[0] === 'herdr-app' && argv[1] === 'do') {
          renames += 1
          return renames === 1
            ? { exitCode: 1, stdout: '', stderr: 'no tab "dsh-x-web"' }
            : { exitCode: 0, stdout: '{"ok":true}\n', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected ${argv.join(' ')}` }
      },
    })
    const result = await spawnService(runner, fastProfile, {
      id: 'dsh-x-web',
      name: 'web',
      title: 'repo:web',
      cwd: '/tmp/dsh-pres-ws/apps/web',
      shell: '/bin/zsh',
      command: 'pnpm dev',
      workspaceKey: 'abc123def456',
    }, '/tmp/dsh-pres-ws/apps/web')
    assert.deepEqual(result, { handle: 't55' })
    assert.deepEqual(calls[0], ['herdr-app', 'ls'])
    assert.deepEqual(calls[1], [
      'hc',
      'run',
      '--bg',
      '--json',
      '--keep',
      '--cwd',
      '/tmp/dsh-pres-ws/apps/web',
      '--no-parent',
      '--no-notify',
      '--label',
      'herdr.space=sp-nested',
      '--label',
      'herdr.tab=dsh-x-web',
      '--',
      '/bin/zsh',
      '-lc',
      'pnpm dev',
    ])
    assert.equal(calls.length, 4)
    assert.deepEqual(calls[2], ['herdr-app', 'do', 'tab.rename', '--id', 'dsh-x-web', '--name', 'repo:web'])
    assert.deepEqual(calls[3], calls[2])
    assert.equal(renames, 2)
  })

  test('spawnService uses a fresh container when no space matches and tolerates exhausted rename retries', async () => {
    const name = HERDR_CORE_PRESET.presentation!.name!
    const fastProfile = {
      ...HERDR_CORE_PRESET,
      presentation: {
        ...HERDR_CORE_PRESET.presentation!,
        name: { ...name, retries: 1, retryDelayMs: 10 },
      },
    }
    let renames = 0
    const { runner, calls } = mockRunner({
      onRun(argv) {
        if (argv[0] === 'herdr-app' && argv[1] === 'ls') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ spaces: [{ id: 'other', folder: '/somewhere/else', machine: null }] }),
            stderr: '',
          }
        }
        if (argv[0] === 'hc' && argv[1] === 'run') {
          return { exitCode: 0, stdout: '{"address":"t56","state":"live"}\n', stderr: '' }
        }
        if (argv[0] === 'herdr-app' && argv[1] === 'do') {
          renames += 1
          return { exitCode: 1, stdout: '', stderr: 'no tab' }
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected ${argv.join(' ')}` }
      },
    })
    const result = await spawnService(runner, fastProfile, {
      id: 'dsh-x-api',
      name: 'api',
      title: 'repo:api',
      cwd: '/tmp/dsh-pres-other',
      shell: '/bin/zsh',
      command: 'node server.js',
      workspaceKey: 'abc123def456',
    }, '/tmp/dsh-pres-other')
    assert.deepEqual(result, { handle: 't56' })
    assert.deepEqual(calls[0], ['herdr-app', 'ls'])
    assert.deepEqual(calls[1].slice(10, 15), [
      'herdr.space=dsh-abc123def456',
      '--label',
      'herdr.tab=dsh-x-api',
      '--',
      '/bin/zsh',
    ])
    assert.equal(renames, 2)
  })

  test('resolvePresentationPreview reports the chosen space, existing or new tab, and new pane', async () => {
    const { runner, calls } = mockRunner({
      onRun(argv) {
        if (argv[0] === 'herdr-app' && argv[1] === 'ls') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              spaces: [
                {
                  id: 'sp-ws',
                  name: 'repo',
                  folder: '/tmp/dsh-prev-ws',
                  machine: null,
                  tabs: [{ id: 'dsh-x-web', name: 'repo:web' }],
                },
                {
                  id: 'sp-remote',
                  name: 'remote',
                  folder: '/tmp/dsh-prev-ws',
                  machine: 'vps',
                  tabs: [],
                },
              ],
            }),
            stderr: '',
          }
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected ${argv.join(' ')}` }
      },
    })
    const baseVars = {
      id: 'dsh-x-web',
      name: 'web',
      title: 'repo:web',
      cwd: '/tmp/dsh-prev-ws',
      workspaceKey: 'abc123def456',
    }
    assert.deepEqual(
      await resolvePresentationPreview(runner, HERDR_CORE_PRESET, baseVars, '/tmp/dsh-prev-ws'),
      {
        hostId: 'herdr-core',
        surfaceLabel: 'herdr-app',
        appAvailable: true,
        space: { id: 'sp-ws', name: 'repo', mode: 'existing', folder: '/tmp/dsh-prev-ws' },
        tab: { id: 'dsh-x-web', name: 'repo:web', mode: 'existing' },
        pane: { mode: 'new' },
        options: {
          spaces: [{
            id: 'sp-ws',
            name: 'repo',
            folder: '/tmp/dsh-prev-ws',
            tabs: [{ id: 'dsh-x-web', name: 'repo:web' }],
          }],
          newSpace: { id: 'dsh-abc123def456', name: 'dsh-prev-ws', folder: '/tmp/dsh-prev-ws' },
          newTab: { id: 'dsh-x-web', name: 'repo:web' },
        },
      },
    )
    const newTab = await resolvePresentationPreview(
      runner,
      HERDR_CORE_PRESET,
      { ...baseVars, id: 'dsh-x-api', name: 'api', title: 'repo:api' },
      '/tmp/dsh-prev-ws',
    )
    assert.equal(newTab?.space.mode, 'existing')
    assert.equal(newTab?.tab.mode, 'new')
    assert.equal(newTab?.tab.name, 'repo:api')

    const newSpace = await resolvePresentationPreview(
      runner,
      HERDR_CORE_PRESET,
      { ...baseVars, cwd: '/tmp/dsh-other', title: 'other:web' },
      '/tmp/dsh-other',
    )
    assert.equal(newSpace?.space.mode, 'new')
    assert.equal(newSpace?.space.id, 'dsh-abc123def456')
    assert.equal(newSpace?.space.name, 'dsh-other')
    assert.equal(newSpace?.space.folder, '/tmp/dsh-other')
    assert.equal(newSpace?.tab.mode, 'new')
    assert.equal(newSpace?.tab.name, 'other:web')
    assert.equal(newSpace?.appAvailable, true)
    assert.equal(calls.length, 3)

    const { runner: closedRunner } = mockRunner({
      onRun: () => ({ exitCode: 1, stdout: '', stderr: 'window is not running' }),
    })
    const closed = await resolvePresentationPreview(closedRunner, HERDR_CORE_PRESET, baseVars, '/tmp/dsh-prev-ws')
    assert.equal(closed?.appAvailable, false)
    assert.equal(closed?.space.mode, 'new')
  })

  test('spawnService honors explicit space and tab selections and rejects stale targets', async () => {
    const presetName = HERDR_CORE_PRESET.presentation!.name!
    const fastProfile = {
      ...HERDR_CORE_PRESET,
      presentation: {
        ...HERDR_CORE_PRESET.presentation!,
        name: { ...presetName, retries: 1, retryDelayMs: 10 },
      },
    }
    const spaces = {
      spaces: [
        {
          id: 'sp-ws',
          name: 'repo',
          folder: '/tmp/dsh-sel-ws',
          machine: null,
          tabs: [
            { id: 'dsh-x-web', name: 'repo:web' },
            { id: 'tab-other', name: 'other' },
          ],
        },
        {
          id: 'sp-alt',
          name: 'alt',
          folder: '/tmp/dsh-other',
          machine: null,
          tabs: [{ id: 'tab-alt', name: 'alt tab' }],
        },
      ],
    }
    const makeRunner = () => {
      let renames = 0
      const { runner, calls } = mockRunner({
        onRun(argv) {
          if (argv[0] === 'herdr-app' && argv[1] === 'ls') {
            return { exitCode: 0, stdout: JSON.stringify(spaces), stderr: '' }
          }
          if (argv[0] === 'hc' && argv[1] === 'run') {
            return { exitCode: 0, stdout: '{"address":"t60","state":"live"}\n', stderr: '' }
          }
          if (argv[0] === 'herdr-app' && argv[1] === 'do') {
            renames += 1
            return { exitCode: 0, stdout: '{"ok":true}\n', stderr: '' }
          }
          return { exitCode: 1, stdout: '', stderr: `unexpected ${argv.join(' ')}` }
        },
      })
      return { runner, calls, getRenames: () => renames }
    }
    const vars = {
      id: 'dsh-x-web',
      name: 'web',
      title: 'repo:web',
      cwd: '/tmp/dsh-sel-ws',
      shell: '/bin/zsh',
      command: 'pnpm dev',
      workspaceKey: 'abc123def456',
    }

    const existing = makeRunner()
    await spawnService(existing.runner, fastProfile, vars, '/tmp/dsh-sel-ws', {
      placement: { spaceMode: 'existing', spaceId: 'sp-alt', tabMode: 'existing', tabId: 'tab-alt' },
    })
    assert.deepEqual(existing.calls[1].slice(10, 15), [
      'herdr.space=sp-alt',
      '--label',
      'herdr.tab=tab-alt',
      '--',
      '/bin/zsh',
    ])
    assert.equal(existing.getRenames(), 0)
    assert.equal(existing.calls.length, 2)

    const collision = makeRunner()
    await spawnService(collision.runner, fastProfile, vars, '/tmp/dsh-sel-ws', {
      placement: { spaceMode: 'existing', spaceId: 'sp-ws', tabMode: 'new', tabId: 'ignored' },
    })
    const tabArg = String(collision.calls[1]![12])
    assert.match(tabArg, /^herdr\.tab=dsh-x-web-[0-9a-f]{6}$/)
    const newTabId = tabArg.slice('herdr.tab='.length)
    assert.notEqual(newTabId, 'dsh-x-web')
    assert.equal(collision.calls.length, 3)
    assert.deepEqual(collision.calls[2], [
      'herdr-app',
      'do',
      'tab.rename',
      '--id',
      newTabId,
      '--name',
      'repo:web',
    ])

    const stale = makeRunner()
    await assert.rejects(
      () => spawnService(stale.runner, fastProfile, vars, '/tmp/dsh-sel-ws', {
        placement: { spaceMode: 'existing', spaceId: 'missing', tabMode: 'new', tabId: 'x' },
      }),
      /no longer available/,
    )
    const invalid = makeRunner()
    await assert.rejects(
      () => spawnService(invalid.runner, fastProfile, vars, '/tmp/dsh-sel-ws', {
        placement: { spaceMode: 'new', spaceId: 'x', tabMode: 'existing', tabId: 'tab-alt' },
      }),
      /cannot choose an existing tab in a new space/,
    )
  })

  test('probeService distinguishes live and finished hc terminals, keeps shell sentinel support, and sends input via hc', async () => {
    const nonce = '0123456789abcdef'
    let hcState: 'live' | 'finished' = 'live'
    const { runner: hcRunner, calls: hcCalls } = mockRunner({
      onRun(argv) {
        if (argv[0] === 'hc' && argv[1] === 'get') {
          return { exitCode: 0, stdout: JSON.stringify({ address: 'p1', state: hcState }), stderr: '' }
        }
        if (argv[0] === 'hc' && argv[1] === 'read') {
          return { exitCode: 0, stdout: 'line1\nline2\nline3\n', stderr: '' }
        }
        if (argv[0] === 'hc' && argv[1] === 'send') {
          return { exitCode: 0, stdout: '{"started":null,"status":null,"turn":0}', stderr: '' }
        }
        if (argv[0] === 'hc' && argv[1] === 'kill') {
          return { exitCode: 0, stdout: '{"address":"p1","state":"finished"}', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected ${argv.join(' ')}` }
      },
    })
    assert.deepEqual(await probeService(hcRunner, HERDR_CORE_PRESET, { handle: 'p1' }, '/tmp', nonce), { alive: true })
    assert.equal(
      await readServiceLogs(hcRunner, HERDR_CORE_PRESET, { handle: 'p1' }, '/tmp', 2),
      'line2\nline3',
    )
    hcState = 'finished'
    assert.deepEqual(await probeService(hcRunner, HERDR_CORE_PRESET, { handle: 'p1' }, '/tmp', nonce), { alive: false })
    await sendServiceInput(hcRunner, HERDR_CORE_PRESET, { handle: 'p1' }, '/tmp', 'r')
    assert.deepEqual(hcCalls.at(-1), ['hc', 'send', '--json', '--', 'p1', 'r'])
    await stopServiceSlot(hcRunner, HERDR_CORE_PRESET, { handle: 'p1' }, '/tmp')
    assert.deepEqual(hcCalls.at(-1), ['hc', 'kill', 'p1', '--json'])

    const shellPreset = {
      ...TMUX_PRESET,
      launchMode: 'shell' as const,
      exitSentinel: true,
      cleanupBeforeSpawn: false,
      probe: { argv: ['shell-probe'] },
      logs: { argv: ['shell-logs'] },
    }
    const { runner: shellRunner } = mockRunner({
      onRun(argv) {
        if (argv[0] === 'shell-probe') return { exitCode: 0, stdout: 'ok', stderr: '' }
        if (argv[0] === 'shell-logs') return { exitCode: 0, stdout: `boom\n[dsh-exit:${nonce}:7]\n`, stderr: '' }
        return { exitCode: 1, stdout: '', stderr: '' }
      },
    })
    assert.deepEqual(
      await probeService(shellRunner, shellPreset, { handle: 'p1' }, '/tmp', nonce),
      { alive: false, exitCode: 7 },
    )
    assert.equal(await readServiceLogs(shellRunner, shellPreset, { handle: 'p1' }, '/tmp', 10), 'boom')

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
