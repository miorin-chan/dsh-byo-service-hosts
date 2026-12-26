/**
 * Built-in orthogonal Host Presets (`herdr-core`, `wezterm`, `tmux`, `pm2`).
 *
 * Every preset is expressed purely in the declarative `HostProfile` contract —
 * the driver contains zero preset-specific branches.
 */

import type { HostProfile } from './config.js'

/**
 * `hc` (the current herdr-core CLI) auto-starts its core on any API command,
 * so an activity probe cannot call it without waking a cold core. Check the
 * core's Unix socket directly instead, mirroring hc's own resolution order.
 */
const HC_SOCKET_CHECK = [
  's="${HC_SESSION:-default}"',
  'if [ -n "${HC_SOCKET:-}" ]; then',
  '  p="$HC_SOCKET"',
  'elif [ -n "${XDG_RUNTIME_DIR:-}" ]; then',
  '  p="$XDG_RUNTIME_DIR/herdr-core/$s.sock"',
  'else',
  '  p="${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core/$s/$s.sock"',
  'fi',
  '[ -S "$p" ]',
].join('\n')

export const HERDR_CORE_PRESET: HostProfile = {
  id: 'herdr-core',
  label: 'herdr-core',
  formSummary: 'Persistent terminal · exec',
  enabled: true,
  cli: 'hc',
  launchMode: 'exec',
  exitSentinel: false,
  cleanupBeforeSpawn: false,
  availabilityProbe: {
    argv: ['hc', '--version'],
    timeoutMs: 3_000,
  },
  activityProbe: {
    kind: 'command',
    probe: {
      argv: ['/bin/sh', '-c', HC_SOCKET_CHECK],
      timeoutMs: 3_000,
    },
  },
  discover: {
    argv: ['hc', 'ls', '--json'],
    timeoutMs: 3_000,
    parser: {
      format: 'json',
      itemsPath: 'terminals',
      fields: {
        handle: ['address'],
        label: ['name', 'where'],
        container: ['where'],
        cwd: ['cwd'],
        command: ['agent'],
        status: ['state'],
      },
    },
  },
  spawn: {
    argv: [
      'hc',
      'run',
      '--bg',
      '--json',
      '--keep',
      '--cwd',
      '{{cwd}}',
      '--no-parent',
      '--no-notify',
      '--label',
      'herdr.space={{container}}',
      '--label',
      'herdr.tab={{leaf}}',
      '--',
      '{{shell}}',
      '-lc',
      '{{command}}',
    ],
    capture: {
      regex: '"address"\\s*:\\s*"([^"]+)"',
      group: 1,
    },
  },
  afterSpawn: [],
  presentation: {
    surfaceLabel: 'herdr-app',
    discover: {
      argv: ['herdr-app', 'ls'],
      timeoutMs: 3_000,
      containersPath: 'spaces',
      idFields: ['id'],
      folderFields: ['folder'],
      nameFields: ['name'],
      machineFields: ['machine'],
      tabsPath: 'tabs',
      tabIdFields: ['id'],
      tabNameFields: ['name'],
    },
    newContainerId: 'dsh-{{workspaceKey}}',
    leafId: '{{id}}',
    leafName: '{{title}}',
    name: {
      argv: ['herdr-app', 'do', 'tab.rename', '--id', '{{leaf}}', '--name', '{{title}}'],
      timeoutMs: 3_000,
      retries: 12,
      retryDelayMs: 150,
      ignoreFailure: true,
    },
  },
  probe: {
    argv: ['hc', 'get', '{{handle}}', '--json'],
    stdoutRegex: '"state"\\s*:\\s*"live"',
    timeoutMs: 3_000,
  },
  logs: {
    argv: ['hc', 'read', '{{handle}}', '--lines', '{{lines}}'],
    timeoutMs: 5_000,
  },
  stop: {
    argv: ['hc', 'kill', '{{handle}}', '--json'],
    timeoutMs: 5_000,
  },
  send: {
    argv: ['hc', 'send', '--json', '--', '{{handle}}', '{{input}}'],
    timeoutMs: 5_000,
  },
  locationHint: 'herdr-core · terminal {{handle}} (hc attach {{handle}})',
}

export const WEZTERM_PRESET: HostProfile = {
  id: 'wezterm',
  label: 'WezTerm',
  formSummary: 'GUI terminal tab · exec',
  enabled: true,
  cli: 'wezterm',
  launchMode: 'exec',
  exitSentinel: false,
  cleanupBeforeSpawn: false,
  availabilityProbe: {
    argv: ['wezterm', 'cli', '--no-auto-start', 'list', '--format', 'json'],
    timeoutMs: 3_000,
  },
  discover: {
    argv: ['wezterm', 'cli', '--no-auto-start', 'list', '--format', 'json'],
    timeoutMs: 3_000,
    parser: {
      format: 'json',
      fields: {
        handle: ['pane_id'],
        label: ['tab_title', 'title'],
        container: ['workspace'],
        cwd: ['cwd'],
        command: ['title'],
      },
    },
  },
  spawn: {
    argv: ['wezterm', 'cli', '--no-auto-start', 'spawn', '--cwd', '{{cwd}}', '--', '{{shell}}', '-lc', '{{command}}'],
    capture: {
      regex: '^\\s*(\\d+)\\s*$',
      group: 1,
    },
  },
  afterSpawn: [
    {
      argv: ['wezterm', 'cli', '--no-auto-start', 'set-tab-title', '--pane-id', '{{handle}}', '{{title}}'],
      ignoreFailure: true,
      timeoutMs: 3_000,
    },
  ],
  probe: {
    argv: ['wezterm', 'cli', '--no-auto-start', 'get-text', '--pane-id', '{{handle}}', '--start-line', '0', '--end-line', '1'],
    timeoutMs: 3_000,
  },
  logs: {
    argv: ['wezterm', 'cli', '--no-auto-start', 'get-text', '--pane-id', '{{handle}}', '--start-line', '-{{lines}}'],
    timeoutMs: 5_000,
  },
  stop: {
    argv: ['wezterm', 'cli', '--no-auto-start', 'kill-pane', '--pane-id', '{{handle}}'],
    timeoutMs: 5_000,
  },
  send: {
    argv: ['wezterm', 'cli', '--no-auto-start', 'send-text', '--no-paste', '--pane-id', '{{handle}}', '{{input}}'],
    timeoutMs: 5_000,
  },
  locationHint: 'wezterm · pane {{handle}} (tab "{{title}}")',
}

export const TMUX_PRESET: HostProfile = {
  id: 'tmux',
  label: 'tmux',
  formSummary: 'Headless terminal session · exec',
  enabled: true,
  cli: 'tmux',
  launchMode: 'exec',
  exitSentinel: false,
  cleanupBeforeSpawn: true,
  availabilityProbe: {
    argv: ['tmux', '-V'],
    timeoutMs: 3_000,
  },
  activityProbe: {
    kind: 'command',
    probe: {
      argv: ['tmux', 'list-sessions'],
      timeoutMs: 3_000,
    },
  },
  // `-u`: without a UTF-8 locale in its environment, tmux prints `_` in place of
  // every tab and non-ASCII character in `-F` output.
  discover: {
    argv: [
      'tmux',
      '-u',
      'list-panes',
      '-a',
      '-F',
      '#{session_name}:#{window_index}.#{pane_index}\t#{window_name}\t#{session_name}\t#{pane_current_path}\t#{?pane_start_command,#{pane_start_command},#{pane_current_command}}\t#{?pane_dead,dead,running}',
    ],
    timeoutMs: 3_000,
    parser: {
      format: 'tsv',
      columns: ['handle', 'label', 'container', 'cwd', 'command', 'status'],
    },
  },
  spawn: {
    argv: ['tmux', 'new-session', '-d', '-s', '{{id}}', '-c', '{{cwd}}'],
    timeoutMs: 5_000,
  },
  afterSpawn: [
    {
      argv: ['tmux', 'set-option', '-t', '{{handle}}', 'remain-on-exit', 'on'],
      timeoutMs: 3_000,
    },
    {
      argv: ['tmux', 'respawn-pane', '-k', '-t', '{{handle}}', '{{shell}}', '-lc', '{{command}}'],
      timeoutMs: 5_000,
    },
  ],
  probe: {
    argv: ['tmux', 'list-panes', '-t', '{{handle}}', '-F', '#{pane_dead}'],
    stdoutRegex: '^0$',
    timeoutMs: 3_000,
  },
  logs: {
    argv: ['tmux', 'capture-pane', '-p', '-J', '-t', '{{handle}}', '-S', '-{{lines}}'],
    timeoutMs: 5_000,
  },
  stop: {
    argv: ['tmux', 'kill-session', '-t', '{{handle}}'],
    timeoutMs: 5_000,
  },
  send: {
    argv: ['tmux', 'send-keys', '-l', '-t', '{{handle}}', '{{input}}'],
    timeoutMs: 5_000,
  },
  locationHint: 'tmux · session {{handle}} (tmux attach -t {{handle}})',
}

export const PM2_PRESET: HostProfile = {
  id: 'pm2',
  label: 'PM2',
  formSummary: 'Background daemon · exec',
  enabled: true,
  cli: 'pm2',
  launchMode: 'exec',
  exitSentinel: false,
  cleanupBeforeSpawn: true,
  availabilityProbe: {
    argv: ['pm2', '--help'],
    timeoutMs: 5_000,
  },
  activityProbe: {
    kind: 'socket',
    path: '{{pm2Home}}/rpc.sock',
  },
  discover: {
    argv: ['pm2', 'jlist'],
    timeoutMs: 5_000,
    parser: {
      format: 'json',
      fields: {
        handle: ['name'],
        label: ['name'],
        cwd: ['pm2_env.pm_cwd', 'pm_cwd'],
        command: ['pm2_env.args', 'pm2_env.pm_exec_path'],
        status: ['pm2_env.status'],
      },
    },
  },
  spawn: {
    argv: [
      'pm2',
      'start',
      '{{shell}}',
      '--name',
      '{{id}}',
      '--cwd',
      '{{cwd}}',
      '--interpreter',
      'none',
      '--no-autorestart',
      '--',
      '-lc',
      '{{command}}',
    ],
    timeoutMs: 10_000,
  },
  afterSpawn: [],
  probe: {
    argv: ['pm2', 'pid', '{{handle}}'],
    stdoutRegex: '^[1-9]\\d*$',
    timeoutMs: 5_000,
  },
  logs: {
    argv: ['pm2', 'logs', '{{handle}}', '--lines', '{{lines}}', '--nostream', '--raw'],
    timeoutMs: 5_000,
  },
  stop: {
    argv: ['pm2', 'delete', '{{handle}}'],
    timeoutMs: 5_000,
  },
  locationHint: 'pm2 · app {{handle}} (pm2 monit / pm2 logs {{handle}})',
}

export const BUILTIN_PRESETS: readonly HostProfile[] = [
  HERDR_CORE_PRESET,
  WEZTERM_PRESET,
  TMUX_PRESET,
  PM2_PRESET,
]
