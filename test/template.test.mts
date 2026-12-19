import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  expandArgv,
  expandText,
  isWithinWorkspace,
  makeServiceTitle,
  normalizeDiscoveredCwd,
  parseExitSentinel,
  resolveWorkspaceSubpath,
  sanitizeSlotId,
  stripExitSentinels,
  tailLines,
  workspaceKeyOf,
  wrapCommandWithExitSentinel,
} from '../lib/template.js'

describe('template & path helpers', () => {
  test('sanitizeSlotId outputs strictly [a-z0-9-] and isolates distinct workspaces', () => {
    const a = sanitizeSlotId('/tmp/proj.a:1', 'web-app')
    const b = sanitizeSlotId('/tmp/proj.b:2', 'web-app')
    assert.match(a, /^[a-z0-9-]+$/)
    assert.match(b, /^[a-z0-9-]+$/)
    assert.notEqual(a, b)
    assert.notEqual(workspaceKeyOf('/tmp/a'), workspaceKeyOf('/tmp/b'))
    assert.equal(makeServiceTitle('/tmp/my-repo', 'api'), 'my-repo:api')
  })

  test('expandArgv preserves metacharacters inside single argv tokens and leaves unknown placeholders intact', () => {
    const argv = expandArgv(
      ['tmux', 'respawn-pane', '-k', '-t', '{{handle}}', '{{shell}}', '-lc', '{{command}}'],
      { handle: 'dsh-abc-web', shell: '/bin/zsh', command: 'echo "a; rm -rf /" && sleep 10' },
    )
    assert.equal(argv.length, 8)
    assert.equal(argv[7], 'echo "a; rm -rf /" && sleep 10')
    assert.equal(expandText('tmux · {{handle}}', { handle: 'dsh-1-api' }), 'tmux · dsh-1-api')
    assert.equal(expandText('{{unknownVar}}', {}), '{{unknownVar}}')
    assert.deepEqual(
      expandArgv(
        ['hc', 'run', '--label', 'herdr.space={{container}}', '--label', 'herdr.tab={{leaf}}', '{{workspaceKey}}'],
        { container: 'sp-1', leaf: 'dsh-web', workspaceKey: 'abc123def456' },
      ),
      ['hc', 'run', '--label', 'herdr.space=sp-1', '--label', 'herdr.tab=dsh-web', 'abc123def456'],
    )
  })

  test('resolveWorkspaceSubpath allows workspace root and nested dirs but rejects traversal and symlink escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-bsh-ws-'))
    const outside = mkdtempSync(join(tmpdir(), 'dsh-bsh-out-'))
    try {
      const sub = join(root, 'apps', 'web')
      mkdirSync(sub, { recursive: true })
      const linkOutside = join(root, 'escape-link')
      symlinkSync(outside, linkOutside)

      const canonicalRoot = realpathSync(root)
      assert.deepEqual(resolveWorkspaceSubpath(root, undefined), {
        absoluteCwd: canonicalRoot,
        normalizedSubpath: '.',
      })
      assert.deepEqual(resolveWorkspaceSubpath(root, 'apps/web'), {
        absoluteCwd: realpathSync(sub),
        normalizedSubpath: 'apps/web',
      })

      assert.throws(() => resolveWorkspaceSubpath(root, '../outside'), /must stay inside the workspace root/)
      assert.throws(() => resolveWorkspaceSubpath(root, outside), /must stay inside the workspace root/)
      assert.throws(() => resolveWorkspaceSubpath(root, 'escape-link'), /must stay inside the workspace root/)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('exit sentinel wraps shell commands safely, parses exit code, and strips internal lines', () => {
    const nonce = 'abcd1234ef567890'
    const wrapped = wrapCommandWithExitSentinel("printf 'hi'", nonce)
    assert.ok(wrapped.startsWith('/bin/sh -c '))
    assert.ok(wrapped.includes("printf '\\''hi'\\''"))
    assert.ok(wrapped.includes(`[dsh-exit:${nonce}:%d]`))

    const rawOutput = [
      'Server starting...',
      'Error: EADDRINUSE',
      `[dsh-exit:${nonce}:42]`,
      'zsh % ',
    ].join('\n')
    assert.equal(parseExitSentinel(rawOutput, nonce), 42)
    assert.equal(parseExitSentinel(rawOutput, '0000000000000000'), undefined)
    assert.equal(stripExitSentinels(rawOutput), 'Server starting...\nError: EADDRINUSE\nzsh %')
    assert.equal(tailLines('a\nb\nc\nd', 2), 'c\nd')
  })

  test('normalizeDiscoveredCwd handles WezTerm remote-host file:// URLs and checks workspace containment', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-bsh-disc-'))
    const nested = join(root, 'packages', 'ui')
    const sibling = mkdtempSync(join(tmpdir(), 'dsh-bsh-disc-sibling-'))
    try {
      mkdirSync(nested, { recursive: true })
      const canonicalRoot = realpathSync(root)
      const canonicalNested = realpathSync(nested)
      const encodedWeztermUrl = `file://Arctic.local${encodeURI(nested)}`

      assert.equal(normalizeDiscoveredCwd(encodedWeztermUrl), canonicalNested)
      assert.equal(isWithinWorkspace(normalizeDiscoveredCwd(encodedWeztermUrl), canonicalRoot), true)
      assert.equal(isWithinWorkspace(normalizeDiscoveredCwd(sibling), canonicalRoot), false)
      assert.equal(isWithinWorkspace(undefined, canonicalRoot), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(sibling, { recursive: true, force: true })
    }
  })
})
