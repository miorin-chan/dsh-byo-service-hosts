/**
 * Placeholder expansion, slot-id sanitization, cross-shell exit sentinel
 * framing, and workspace path normalization.
 */

import { createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'

export interface TemplateVars {
  readonly id?: string
  readonly name?: string
  readonly title?: string
  readonly cwd?: string
  readonly shell?: string
  readonly command?: string
  readonly wrappedCommand?: string
  readonly handle?: string
  readonly lines?: number | string
  readonly input?: string
  readonly pm2Home?: string
  readonly workspaceKey?: string
  readonly container?: string
  readonly leaf?: string
}

const PLACEHOLDER_PATTERN = /\{\{([a-zA-Z0-9_]+)\}\}/g
const SENTINEL_LINE_PATTERN = /^\[dsh-exit:[0-9a-f]{16}:\d+\]$/

/** Generate a 16-char lowercase hex nonce unique to one spawned lease. */
export function createLeaseNonce(): string {
  return randomBytes(8).toString('hex')
}

/**
 * Resolve a path through symlinks when it exists on disk (e.g. macOS `/var` ->
 * `/private/var`), falling back to `path.resolve` for paths that do not exist yet.
 */
export function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

/** Stable filename-safe SHA-256 hex key for a workspace root. */
export function workspaceKeyOf(workspaceRoot: string): string {
  return createHash('sha256').update(canonicalizePath(workspaceRoot), 'utf16le').digest('hex')
}

/**
 * Deterministic host-safe slot identifier `dsh-<slug>-<hash6>-<name>` using
 * only `[a-z0-9-]`. Never emits `.` or `:`, avoiding `tmux -t` target parsing
 * ambiguity.
 */
export function sanitizeSlotId(workspaceRoot: string, serviceName: string): string {
  const canonical = canonicalizePath(workspaceRoot)
  const rawSlug = basename(canonical).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const slug = (rawSlug === '' ? 'ws' : rawSlug).slice(0, 18).replace(/-+$/g, '') || 'ws'
  const hash6 = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 6)
  const safeName = serviceName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'svc'
  return `dsh-${slug}-${hash6}-${safeName}`
}

/** Human-readable tab/pane title `<workspaceBase>:<serviceName>`. */
export function makeServiceTitle(workspaceRoot: string, serviceName: string): string {
  const base = basename(canonicalizePath(workspaceRoot)) || 'workspace'
  return `${base}:${serviceName}`
}

/** Default user login shell for `exec` hosts. */
export function defaultUserShell(env: NodeJS.ProcessEnv = process.env): string {
  const candidate = env.SHELL?.trim()
  return candidate && candidate.length > 0 ? candidate : '/bin/sh'
}

/** Resolve PM2 home directory (`$PM2_HOME` or `~/.pm2`). */
export function defaultPm2Home(env: NodeJS.ProcessEnv = process.env): string {
  const candidate = env.PM2_HOME?.trim()
  return candidate && candidate.length > 0 ? candidate : join(homedir(), '.pm2')
}

/**
 * Single-quote a string using `'` -> `'\''`, which evaluates identically in
 * `sh`, `bash`, `zsh`, and `fish`.
 */
export function posixSingleQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * Wrap a command for `launchMode: 'shell'` so an exit sentinel containing the
 * per-lease nonce and numeric exit code is printed once the command finishes,
 * while preserving the outer interactive shell's exported environment and PTY.
 */
export function wrapCommandWithExitSentinel(command: string, nonce: string): string {
  const body = `${command}\nprintf '\\n[dsh-exit:${nonce}:%d]\\n' "$?"`
  return `/bin/sh -c ${posixSingleQuote(body)}`
}

/** Extract the exit code from a pane's output if the lease's exit sentinel has appeared. */
export function parseExitSentinel(output: string, nonce: string): number | undefined {
  const pattern = new RegExp(`\\[dsh-exit:${nonce}:(\\d+)\\]`, 'g')
  let lastCode: number | undefined
  for (const match of output.matchAll(pattern)) {
    const parsed = Number.parseInt(match[1], 10)
    if (Number.isSafeInteger(parsed)) lastCode = parsed
  }
  return lastCode
}

/** Remove internal `[dsh-exit:<nonce>:<code>]` marker lines from captured logs. */
export function stripExitSentinels(output: string): string {
  const lines = output.replace(/\r\n/g, '\n').split('\n')
  const filtered = lines.filter(line => !SENTINEL_LINE_PATTERN.test(line.trim()))
  return filtered.join('\n').trimEnd()
}

/** Expand `{{var}}` tokens inside a single string. Unknown tokens stay untouched. */
export function expandText(template: string, vars: TemplateVars): string {
  const lookup: Readonly<Record<string, string | undefined>> = {
    id: vars.id,
    name: vars.name,
    title: vars.title,
    cwd: vars.cwd,
    shell: vars.shell,
    command: vars.command,
    wrappedCommand: vars.wrappedCommand,
    handle: vars.handle,
    lines: vars.lines === undefined ? undefined : String(vars.lines),
    input: vars.input,
    pm2Home: vars.pm2Home ?? defaultPm2Home(),
    workspaceKey: vars.workspaceKey,
    container: vars.container,
    leaf: vars.leaf,
  }
  return template.replace(PLACEHOLDER_PATTERN, (raw, key: string) => {
    const value = lookup[key]
    return value === undefined ? raw : value
  })
}

/** Expand `{{var}}` tokens element-by-element across an `argv` array without shell parsing. */
export function expandArgv(argv: readonly string[], vars: TemplateVars): string[] {
  return argv.map(token => expandText(token, vars))
}

/**
 * Normalize a discovered working directory from host output.
 * Handles `file://hostname/path` URIs (as emitted by WezTerm on macOS) via
 * `new URL().pathname` + `decodeURIComponent` so non-empty hostnames never
 * trigger `fileURLToPath`'s `ERR_INVALID_FILE_URL_HOST`.
 */
export function normalizeDiscoveredCwd(rawCwd: string | undefined): string | undefined {
  if (rawCwd === undefined) return undefined
  const trimmed = rawCwd.trim()
  if (trimmed === '') return undefined
  let fsPath = trimmed
  if (trimmed.startsWith('file://')) {
    try {
      const parsed = new URL(trimmed)
      fsPath = decodeURIComponent(parsed.pathname)
      if (/^\/[A-Za-z]:\//.test(fsPath)) fsPath = fsPath.slice(1)
    } catch {
      return undefined
    }
  }
  if (!isAbsolute(fsPath)) return undefined
  return canonicalizePath(fsPath)
}

/** Return true iff `candidateCwd` equals `workspaceReal` or lies strictly inside it. */
export function isWithinWorkspace(candidateCwd: string | undefined, workspaceReal: string): boolean {
  if (candidateCwd === undefined) return false
  const rel = relative(workspaceReal, candidateCwd)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Resolve an optional relative `cwd` against `workspaceRoot`, rejecting paths
 * that escape outside the workspace root.
 */
export function resolveWorkspaceSubpath(
  workspaceRoot: string,
  subpath: string | undefined,
): { readonly absoluteCwd: string; readonly normalizedSubpath: string } {
  const rootReal = canonicalizePath(workspaceRoot)
  const trimmed = subpath?.trim()
  if (trimmed === undefined || trimmed === '' || trimmed === '.') {
    return { absoluteCwd: rootReal, normalizedSubpath: '.' }
  }
  const target = isAbsolute(trimmed) ? canonicalizePath(trimmed) : canonicalizePath(resolve(rootReal, trimmed))
  if (!isWithinWorkspace(target, rootReal)) {
    throw new Error(`cwd "${trimmed}" must stay inside the workspace root "${rootReal}"`)
  }
  const rel = relative(rootReal, target)
  return {
    absoluteCwd: target,
    normalizedSubpath: rel === '' ? '.' : rel,
  }
}

/** Keep at most the last `maxLines` lines of text. */
export function tailLines(text: string, maxLines: number): string {
  const normalized = text.replace(/\r\n/g, '\n')
  if (normalized === '') return ''
  const lines = normalized.split('\n')
  if (lines.length <= maxLines) return normalized
  return lines.slice(-maxLines).join('\n')
}
