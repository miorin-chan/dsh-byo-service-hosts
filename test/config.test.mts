import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  normalizeConfig,
  validateDecisionMode,
  validateReadinessWindowMs,
  validateShareWindowContext,
} from '../lib/config.js'
import { BUILTIN_PRESETS } from '../lib/presets.js'
import { DEFAULT_READINESS_WINDOW_MS } from '../lib/protocol.js'

describe('normalizeConfig', () => {
  test('returns default ask mode, empty preferredHost, and all 4 orthogonal built-in presets', () => {
    const cfg = normalizeConfig(undefined, BUILTIN_PRESETS)
    assert.equal(cfg.decisionMode, 'ask')
    assert.equal(cfg.preferredHost, '')
    assert.equal(cfg.readinessWindowMs, DEFAULT_READINESS_WINDOW_MS)
    assert.equal(cfg.shareWindowContext, false)
    assert.deepEqual(cfg.hosts.map(h => h.id), ['herdr-core', 'wezterm', 'tmux', 'pm2'])
    assert.equal(cfg.hosts.find(h => h.id === 'herdr-core')?.cli, 'hc')
    assert.equal(cfg.hosts.find(h => h.id === 'herdr-core')?.launchMode, 'exec')
    const herdr = cfg.hosts.find(h => h.id === 'herdr-core')
    assert.equal(herdr?.presentation?.surfaceLabel, 'herdr-app')
    assert.deepEqual(herdr?.presentation?.discover.argv, ['herdr-app', 'ls'])
    assert.equal(herdr?.presentation?.discover.containersPath, 'spaces')
    assert.deepEqual(herdr?.presentation?.discover.nameFields, ['name'])
    assert.equal(herdr?.presentation?.discover.tabsPath, 'tabs')
    assert.equal(herdr?.presentation?.newContainerId, 'dsh-{{workspaceKey}}')
    assert.equal(herdr?.presentation?.leafId, '{{id}}')
    assert.equal(herdr?.presentation?.leafName, '{{title}}')
    assert.equal(herdr?.presentation?.name?.retries, 12)
    assert.equal(cfg.hosts.find(h => h.id === 'pm2')?.send, undefined)
    assert.equal(cfg.hosts.find(h => h.id === 'tmux')?.cleanupBeforeSpawn, true)
  })

  test('merges partial overrides into built-in presets and appends custom HostProfiles', () => {
    const cfg = normalizeConfig({
      decisionMode: 'auto',
      preferredHost: 'custom-pueue',
      readinessWindowMs: 2500,
      hosts: [
        { id: 'tmux', enabled: false, label: 'Disabled tmux' },
        { id: 'pm2', send: null, label: 'Local PM2' },
        {
          id: 'custom-pueue',
          label: 'Pueue',
          cli: 'pueue',
          launchMode: 'exec',
          availabilityProbe: { argv: ['pueue', 'status'], timeoutMs: 2000 },
          discover: {
            argv: ['pueue', 'status', '--json'],
            parser: {
              format: 'json',
              itemsPath: 'tasks',
              fields: { handle: ['id'], label: ['label'], cwd: ['path'], command: ['command'] },
            },
          },
          spawn: { argv: ['pueue', 'add', '-p', '--', '{{command}}'], capture: { regex: '^(\\d+)$', group: 1 } },
          probe: { argv: ['pueue', 'status', '{{handle}}'] },
          logs: { argv: ['pueue', 'log', '{{handle}}', '--lines', '{{lines}}'] },
          stop: { argv: ['pueue', 'kill', '{{handle}}'] },
        },
      ],
    }, BUILTIN_PRESETS)

    assert.equal(cfg.decisionMode, 'auto')
    assert.equal(cfg.preferredHost, 'custom-pueue')
    assert.equal(cfg.readinessWindowMs, 2500)
    assert.equal(cfg.hosts.find(h => h.id === 'tmux')?.enabled, false)
    assert.equal(cfg.hosts.find(h => h.id === 'pm2')?.label, 'Local PM2')
    const custom = cfg.hosts.find(h => h.id === 'custom-pueue')
    assert.ok(custom !== undefined)
    assert.equal(custom.cli, 'pueue')
    assert.equal(custom.exitSentinel, false)
    assert.equal(custom.discover?.parser.format, 'json')
  })

  test('allows overriding or disabling presentation and rejects malformed presentation specs', () => {
    const disabled = normalizeConfig({ hosts: [{ id: 'herdr-core', presentation: null }] }, BUILTIN_PRESETS)
    assert.equal(disabled.hosts.find(h => h.id === 'herdr-core')?.presentation, undefined)

    assert.throws(
      () => normalizeConfig({
        hosts: [{
          id: 'bad-presentation',
          cli: 'x',
          presentation: {
            discover: { argv: ['x', 'ls'], containersPath: 'spaces', idFields: ['id'], folderFields: [] },
            newContainerId: 'x-{{workspaceKey}}',
            leafId: '{{id}}',
          },
          spawn: { argv: ['x', 'start'] },
          probe: { argv: ['x', 'probe'] },
          logs: { argv: ['x', 'logs'] },
          stop: { argv: ['x', 'stop'] },
        }],
      }, BUILTIN_PRESETS),
      /folderFields/,
    )
    assert.throws(
      () => normalizeConfig({
        hosts: [{
          id: 'bad-retries',
          cli: 'x',
          spawn: { argv: ['x', 'start'], retries: 21 },
          probe: { argv: ['x', 'probe'] },
          logs: { argv: ['x', 'logs'] },
          stop: { argv: ['x', 'stop'] },
        }],
      }, BUILTIN_PRESETS),
      /retries/,
    )
  })

  test('rejects invalid decisionMode, readinessWindowMs, preferredHost, duplicate ids, bad regexes, and malformed discover specs', () => {
    assert.throws(() => validateDecisionMode('silent'), /decisionMode/)
    assert.throws(() => validateShareWindowContext('yes'), /shareWindowContext/)
    assert.throws(() => validateReadinessWindowMs(100), /readinessWindowMs/)
    assert.throws(() => validateReadinessWindowMs(60_000), /readinessWindowMs/)
    assert.throws(() => validateReadinessWindowMs(1234.5), /readinessWindowMs/)

    assert.throws(
      () => normalizeConfig({ preferredHost: 'nonexistent' }, BUILTIN_PRESETS),
      /unknown host "nonexistent"/,
    )
    assert.throws(
      () => normalizeConfig({ hosts: [{ id: 'Bad_ID', cli: 'x' }] }, BUILTIN_PRESETS),
      /must match/,
    )
    assert.throws(
      () => normalizeConfig({ hosts: [{ id: 'tmux', enabled: true }, { id: 'tmux', enabled: false }] }, BUILTIN_PRESETS),
      /duplicate host id "tmux"/,
    )
    assert.throws(
      () => normalizeConfig({
        hosts: [{
          id: 'broken',
          cli: 'broken',
          spawn: { argv: ['broken', 'run'], capture: { regex: '[unterminated' } },
          probe: { argv: ['broken', 'ps'] },
          logs: { argv: ['broken', 'logs'] },
          stop: { argv: ['broken', 'stop'] },
        }],
      }, BUILTIN_PRESETS),
      /not a valid regular expression/,
    )
    assert.throws(
      () => normalizeConfig({
        hosts: [{
          id: 'bad-discover',
          cli: 'x',
          discover: { argv: ['x', 'ls'], parser: { format: 'tsv', columns: ['handle', 'unknown_col'] } },
          spawn: { argv: ['x', 'start'] },
          probe: { argv: ['x', 'probe'] },
          logs: { argv: ['x', 'logs'] },
          stop: { argv: ['x', 'stop'] },
        }],
      }, BUILTIN_PRESETS),
      /must be one of/,
    )
    assert.throws(
      () => normalizeConfig({ hosts: [{ id: 'missing-ops', cli: 'x', spawn: { argv: ['x'] } }] }, BUILTIN_PRESETS),
      /probe must be an object/,
    )
  })
})
