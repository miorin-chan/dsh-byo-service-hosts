/**
 * Declarative configuration types, validation, and preset-override merging.
 */

import {
  DEFAULT_READINESS_WINDOW_MS,
  HOST_ID_PATTERN,
  MAX_READINESS_WINDOW_MS,
  MIN_READINESS_WINDOW_MS,
  type DecisionMode,
  type LaunchMode,
} from './protocol.js'

export interface CommandStep {
  readonly argv: readonly string[]
  readonly ignoreFailure?: boolean
  readonly timeoutMs?: number
  readonly retries?: number
  readonly retryDelayMs?: number
}

export interface HandleCapture {
  readonly regex?: string
  readonly group?: number
}

export interface ProbeSpec {
  readonly argv: readonly string[]
  readonly stdoutRegex?: string
  readonly timeoutMs?: number
}

export type ActivityProbeSpec =
  | { readonly kind: 'command'; readonly probe: ProbeSpec }
  | { readonly kind: 'socket'; readonly path: string }

export type DiscoverColumn = 'handle' | 'label' | 'container' | 'cwd' | 'command' | 'status'

export interface DiscoverJsonFields {
  readonly handle: readonly string[]
  readonly label?: readonly string[]
  readonly container?: readonly string[]
  readonly cwd?: readonly string[]
  readonly command?: readonly string[]
  readonly status?: readonly string[]
}

export type DiscoverParserSpec =
  | { readonly format: 'tsv'; readonly columns: readonly DiscoverColumn[] }
  | { readonly format: 'json'; readonly itemsPath?: string; readonly fields: DiscoverJsonFields }

export interface DiscoverSpec {
  readonly argv: readonly string[]
  readonly parser: DiscoverParserSpec
  readonly timeoutMs?: number
}

export interface PresentationDiscoverSpec {
  readonly argv: readonly string[]
  readonly timeoutMs?: number
  /** Dot path to the array of existing presentation containers (for example `spaces`). */
  readonly containersPath: string
  /** Candidate object fields carrying each container's id and folder. */
  readonly idFields: readonly string[]
  readonly folderFields: readonly string[]
  /** Candidate object fields carrying each container's display name. */
  readonly nameFields?: readonly string[]
  /** When configured, containers whose field is non-empty belong to another machine and are skipped. */
  readonly machineFields?: readonly string[]
  /** Dot path to a container's tabs array, enabling existing-tab detection for previews. */
  readonly tabsPath?: string
  readonly tabIdFields?: readonly string[]
  readonly tabNameFields?: readonly string[]
}

export interface PresentationSpec {
  /** User-facing name of the app surface, for example `herdr-app`. */
  readonly surfaceLabel?: string
  /** Read-only discovery of the host app's existing containers. Failure falls back to a new container. */
  readonly discover: PresentationDiscoverSpec
  /** Id template for a new container when no discovered container contains the service cwd. */
  readonly newContainerId: string
  /** Id template for the tab/pane group the service terminal joins. */
  readonly leafId: string
  /** Display-name template for a newly created tab/pane group. */
  readonly leafName?: string
  /** Optional command that names the placed tab/pane after adoption; receiving `{{container}}` / `{{leaf}}`. */
  readonly name?: CommandStep
}

export interface HostProfile {
  readonly id: string
  readonly label: string
  readonly formSummary: string
  readonly enabled: boolean
  readonly cli: string
  readonly launchMode: LaunchMode
  readonly exitSentinel: boolean
  readonly cleanupBeforeSpawn: boolean
  readonly availabilityProbe: ProbeSpec
  readonly activityProbe?: ActivityProbeSpec
  readonly discover?: DiscoverSpec
  readonly spawn: CommandStep & { readonly capture?: HandleCapture }
  readonly afterSpawn: readonly CommandStep[]
  readonly presentation?: PresentationSpec
  readonly probe: ProbeSpec
  readonly logs: CommandStep
  readonly stop: CommandStep
  readonly send?: CommandStep
  readonly locationHint: string
}

export interface ByoServiceHostsConfig {
  readonly decisionMode: DecisionMode
  readonly preferredHost: string
  readonly readinessWindowMs: number
  readonly shareWindowContext: boolean
  readonly hosts: readonly HostProfile[]
}

const MAX_STEP_TIMEOUT_MS = 120_000
const DISCOVER_COLUMNS: ReadonlySet<string> = new Set([
  'handle',
  'label',
  'container',
  'cwd',
  'command',
  'status',
])

function invalid(path: string, message: string): never {
  throw new Error(`dsh-byo-service-hosts config: ${path} ${message}`)
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(path, 'must be an object')
  }
  return value as Record<string, unknown>
}

function requireNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') invalid(path, 'must be a non-empty string')
  return value.trim()
}

function optionalNonEmptyString(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.trim() === '') invalid(path, 'must be a non-empty string')
  return value.trim()
}

function optionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalid(path, 'must be a boolean')
  return value
}

function validateRegex(pattern: string, path: string): string {
  try {
    // Compile early so bad regexes fail at config load instead of mid-spawn.
    new RegExp(pattern)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    invalid(path, `is not a valid regular expression: ${detail}`)
  }
  return pattern
}

function parseArgv(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) invalid(path, 'must be a non-empty string array')
  return value.map((item, idx) => {
    if (typeof item !== 'string' || item.length === 0) {
      invalid(`${path}[${idx}]`, 'must be a non-empty string')
    }
    return item
  })
}

function parseTimeoutMs(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 100 || value > MAX_STEP_TIMEOUT_MS) {
    invalid(path, `must be an integer between 100 and ${MAX_STEP_TIMEOUT_MS}`)
  }
  return value
}

function parseBoundedInteger(value: unknown, path: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(path, `must be an integer between ${min} and ${max}`)
  }
  return value
}

function parseCommandStep(value: unknown, path: string): CommandStep {
  const obj = asRecord(value, path)
  const argv = parseArgv(obj.argv, `${path}.argv`)
  const ignoreFailure = optionalBoolean(obj.ignoreFailure, `${path}.ignoreFailure`)
  const timeoutMs = parseTimeoutMs(obj.timeoutMs, `${path}.timeoutMs`)
  const retries = parseBoundedInteger(obj.retries, `${path}.retries`, 0, 20)
  const retryDelayMs = parseBoundedInteger(obj.retryDelayMs, `${path}.retryDelayMs`, 10, 5_000)
  return {
    argv,
    ...(ignoreFailure === undefined ? {} : { ignoreFailure }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(retries === undefined ? {} : { retries }),
    ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
  }
}

function parseHandleCapture(value: unknown, path: string): HandleCapture {
  const obj = asRecord(value, path)
  const regex = obj.regex === undefined ? undefined : validateRegex(requireNonEmptyString(obj.regex, `${path}.regex`), `${path}.regex`)
  let group: number | undefined
  if (obj.group !== undefined) {
    if (typeof obj.group !== 'number' || !Number.isSafeInteger(obj.group) || obj.group < 0 || obj.group > 16) {
      invalid(`${path}.group`, 'must be an integer between 0 and 16')
    }
    group = obj.group
  }
  return {
    ...(regex === undefined ? {} : { regex }),
    ...(group === undefined ? {} : { group }),
  }
}

function parseProbeSpec(value: unknown, path: string): ProbeSpec {
  const obj = asRecord(value, path)
  const argv = parseArgv(obj.argv, `${path}.argv`)
  const stdoutRegex = obj.stdoutRegex === undefined
    ? undefined
    : validateRegex(requireNonEmptyString(obj.stdoutRegex, `${path}.stdoutRegex`), `${path}.stdoutRegex`)
  const timeoutMs = parseTimeoutMs(obj.timeoutMs, `${path}.timeoutMs`)
  return {
    argv,
    ...(stdoutRegex === undefined ? {} : { stdoutRegex }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
}

function parseActivityProbe(value: unknown, path: string): ActivityProbeSpec | undefined {
  if (value === undefined || value === null) return undefined
  const obj = asRecord(value, path)
  if (obj.kind === 'command') {
    return { kind: 'command', probe: parseProbeSpec(obj.probe, `${path}.probe`) }
  }
  if (obj.kind === 'socket') {
    return { kind: 'socket', path: requireNonEmptyString(obj.path, `${path}.path`) }
  }
  invalid(`${path}.kind`, 'must be "command" or "socket"')
}

function parseStringArray(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) invalid(path, 'must be a non-empty string array')
  return value.map((item, idx) => requireNonEmptyString(item, `${path}[${idx}]`))
}

function parseDiscoverSpec(value: unknown, path: string): DiscoverSpec | undefined {
  if (value === undefined || value === null) return undefined
  const obj = asRecord(value, path)
  const argv = parseArgv(obj.argv, `${path}.argv`)
  const timeoutMs = parseTimeoutMs(obj.timeoutMs, `${path}.timeoutMs`)
  const parserObj = asRecord(obj.parser, `${path}.parser`)
  if (parserObj.format === 'tsv') {
    if (!Array.isArray(parserObj.columns) || parserObj.columns.length === 0) {
      invalid(`${path}.parser.columns`, 'must be a non-empty array')
    }
    const columns = parserObj.columns.map((col, idx) => {
      if (typeof col !== 'string' || !DISCOVER_COLUMNS.has(col)) {
        invalid(`${path}.parser.columns[${idx}]`, `must be one of ${[...DISCOVER_COLUMNS].join(', ')}`)
      }
      return col as DiscoverColumn
    })
    return {
      argv,
      parser: { format: 'tsv', columns },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }
  }
  if (parserObj.format === 'json') {
    const itemsPath = optionalNonEmptyString(parserObj.itemsPath, `${path}.parser.itemsPath`)
    const fieldsObj = asRecord(parserObj.fields, `${path}.parser.fields`)
    const fields: DiscoverJsonFields = {
      handle: parseStringArray(fieldsObj.handle, `${path}.parser.fields.handle`),
      ...(fieldsObj.label === undefined ? {} : { label: parseStringArray(fieldsObj.label, `${path}.parser.fields.label`) }),
      ...(fieldsObj.container === undefined ? {} : { container: parseStringArray(fieldsObj.container, `${path}.parser.fields.container`) }),
      ...(fieldsObj.cwd === undefined ? {} : { cwd: parseStringArray(fieldsObj.cwd, `${path}.parser.fields.cwd`) }),
      ...(fieldsObj.command === undefined ? {} : { command: parseStringArray(fieldsObj.command, `${path}.parser.fields.command`) }),
      ...(fieldsObj.status === undefined ? {} : { status: parseStringArray(fieldsObj.status, `${path}.parser.fields.status`) }),
    }
    return {
      argv,
      parser: { format: 'json', ...(itemsPath === undefined ? {} : { itemsPath }), fields },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }
  }
  invalid(`${path}.parser.format`, 'must be "tsv" or "json"')
}

function parsePresentationSpec(value: unknown, path: string): PresentationSpec {
  const obj = asRecord(value, path)
  const discoverObj = asRecord(obj.discover, `${path}.discover`)
  const argv = parseArgv(discoverObj.argv, `${path}.discover.argv`)
  const timeoutMs = parseTimeoutMs(discoverObj.timeoutMs, `${path}.discover.timeoutMs`)
  const containersPath = requireNonEmptyString(discoverObj.containersPath, `${path}.discover.containersPath`)
  const idFields = parseStringArray(discoverObj.idFields, `${path}.discover.idFields`)
  const folderFields = parseStringArray(discoverObj.folderFields, `${path}.discover.folderFields`)
  const nameFields = discoverObj.nameFields === undefined
    ? undefined
    : parseStringArray(discoverObj.nameFields, `${path}.discover.nameFields`)
  const machineFields = discoverObj.machineFields === undefined
    ? undefined
    : parseStringArray(discoverObj.machineFields, `${path}.discover.machineFields`)
  const tabsPath = discoverObj.tabsPath === undefined
    ? undefined
    : requireNonEmptyString(discoverObj.tabsPath, `${path}.discover.tabsPath`)
  const tabIdFields = discoverObj.tabIdFields === undefined
    ? undefined
    : parseStringArray(discoverObj.tabIdFields, `${path}.discover.tabIdFields`)
  const tabNameFields = discoverObj.tabNameFields === undefined
    ? undefined
    : parseStringArray(discoverObj.tabNameFields, `${path}.discover.tabNameFields`)
  const surfaceLabel = obj.surfaceLabel === undefined
    ? undefined
    : requireNonEmptyString(obj.surfaceLabel, `${path}.surfaceLabel`)
  const name = obj.name === undefined ? undefined : parseCommandStep(obj.name, `${path}.name`)
  return {
    ...(surfaceLabel === undefined ? {} : { surfaceLabel }),
    discover: {
      argv,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      containersPath,
      idFields,
      folderFields,
      ...(nameFields === undefined ? {} : { nameFields }),
      ...(machineFields === undefined ? {} : { machineFields }),
      ...(tabsPath === undefined ? {} : { tabsPath }),
      ...(tabIdFields === undefined ? {} : { tabIdFields }),
      ...(tabNameFields === undefined ? {} : { tabNameFields }),
    },
    newContainerId: requireNonEmptyString(obj.newContainerId, `${path}.newContainerId`),
    leafId: requireNonEmptyString(obj.leafId, `${path}.leafId`),
    ...(obj.leafName === undefined ? {} : { leafName: requireNonEmptyString(obj.leafName, `${path}.leafName`) }),
    ...(name === undefined ? {} : { name }),
  }
}

function parseLaunchMode(value: unknown, path: string): LaunchMode {
  if (value !== 'exec' && value !== 'shell') invalid(path, 'must be "exec" or "shell"')
  return value
}

function mergePresetHost(base: HostProfile, raw: Record<string, unknown>, path: string): HostProfile {
  const launchMode = raw.launchMode === undefined ? base.launchMode : parseLaunchMode(raw.launchMode, `${path}.launchMode`)
  const cli = raw.cli === undefined ? base.cli : requireNonEmptyString(raw.cli, `${path}.cli`)
  const spawnRaw = raw.spawn === undefined ? undefined : asRecord(raw.spawn, `${path}.spawn`)
  const spawn = spawnRaw === undefined
    ? base.spawn
    : {
        ...parseCommandStep(spawnRaw, `${path}.spawn`),
        ...(spawnRaw.capture === undefined
          ? {}
          : { capture: parseHandleCapture(spawnRaw.capture, `${path}.spawn.capture`) }),
      }
  const afterSpawn = raw.afterSpawn === undefined
    ? base.afterSpawn
    : Array.isArray(raw.afterSpawn)
      ? raw.afterSpawn.map((step, idx) => parseCommandStep(step, `${path}.afterSpawn[${idx}]`))
      : invalid(`${path}.afterSpawn`, 'must be an array')
  const send = raw.send === undefined
    ? base.send
    : raw.send === null
      ? undefined
      : parseCommandStep(raw.send, `${path}.send`)
  const activityProbe = raw.activityProbe === undefined
    ? base.activityProbe
    : parseActivityProbe(raw.activityProbe, `${path}.activityProbe`)
  const discover = raw.discover === undefined
    ? base.discover
    : parseDiscoverSpec(raw.discover, `${path}.discover`)
  const presentation = raw.presentation === undefined
    ? base.presentation
    : raw.presentation === null
      ? undefined
      : parsePresentationSpec(raw.presentation, `${path}.presentation`)

  return {
    id: base.id,
    label: raw.label === undefined ? base.label : requireNonEmptyString(raw.label, `${path}.label`),
    formSummary: raw.formSummary === undefined ? base.formSummary : requireNonEmptyString(raw.formSummary, `${path}.formSummary`),
    enabled: optionalBoolean(raw.enabled, `${path}.enabled`) ?? base.enabled,
    cli,
    launchMode,
    exitSentinel: optionalBoolean(raw.exitSentinel, `${path}.exitSentinel`) ?? base.exitSentinel,
    cleanupBeforeSpawn: optionalBoolean(raw.cleanupBeforeSpawn, `${path}.cleanupBeforeSpawn`) ?? base.cleanupBeforeSpawn,
    availabilityProbe: raw.availabilityProbe === undefined
      ? base.availabilityProbe
      : parseProbeSpec(raw.availabilityProbe, `${path}.availabilityProbe`),
    ...(activityProbe === undefined ? {} : { activityProbe }),
    ...(discover === undefined ? {} : { discover }),
    spawn,
    afterSpawn,
    ...(presentation === undefined ? {} : { presentation }),
    probe: raw.probe === undefined ? base.probe : parseProbeSpec(raw.probe, `${path}.probe`),
    logs: raw.logs === undefined ? base.logs : parseCommandStep(raw.logs, `${path}.logs`),
    stop: raw.stop === undefined ? base.stop : parseCommandStep(raw.stop, `${path}.stop`),
    ...(send === undefined ? {} : { send }),
    locationHint: raw.locationHint === undefined ? base.locationHint : requireNonEmptyString(raw.locationHint, `${path}.locationHint`),
  }
}

function parseCustomHost(id: string, raw: Record<string, unknown>, path: string): HostProfile {
  const cli = requireNonEmptyString(raw.cli, `${path}.cli`)
  const launchMode = raw.launchMode === undefined ? 'exec' : parseLaunchMode(raw.launchMode, `${path}.launchMode`)
  const spawnObj = asRecord(raw.spawn, `${path}.spawn`)
  const spawn = {
    ...parseCommandStep(spawnObj, `${path}.spawn`),
    ...(spawnObj.capture === undefined
      ? {}
      : { capture: parseHandleCapture(spawnObj.capture, `${path}.spawn.capture`) }),
  }
  const afterSpawn = raw.afterSpawn === undefined
    ? []
    : Array.isArray(raw.afterSpawn)
      ? raw.afterSpawn.map((step, idx) => parseCommandStep(step, `${path}.afterSpawn[${idx}]`))
      : invalid(`${path}.afterSpawn`, 'must be an array')
  const availabilityProbe = raw.availabilityProbe === undefined
    ? { argv: [cli, '--version'] }
    : parseProbeSpec(raw.availabilityProbe, `${path}.availabilityProbe`)
  const activityProbe = parseActivityProbe(raw.activityProbe, `${path}.activityProbe`)
  const discover = parseDiscoverSpec(raw.discover, `${path}.discover`)
  const presentation = raw.presentation === undefined
    ? undefined
    : raw.presentation === null
      ? undefined
      : parsePresentationSpec(raw.presentation, `${path}.presentation`)
  const send = raw.send === undefined || raw.send === null ? undefined : parseCommandStep(raw.send, `${path}.send`)
  const label = optionalNonEmptyString(raw.label, `${path}.label`) ?? id
  const formSummary = optionalNonEmptyString(raw.formSummary, `${path}.formSummary`)
    ?? (launchMode === 'shell' ? 'Custom shell host · shell' : 'Custom process host · exec')

  return {
    id,
    label,
    formSummary,
    enabled: optionalBoolean(raw.enabled, `${path}.enabled`) ?? true,
    cli,
    launchMode,
    exitSentinel: optionalBoolean(raw.exitSentinel, `${path}.exitSentinel`) ?? (launchMode === 'shell'),
    cleanupBeforeSpawn: optionalBoolean(raw.cleanupBeforeSpawn, `${path}.cleanupBeforeSpawn`) ?? false,
    availabilityProbe,
    ...(activityProbe === undefined ? {} : { activityProbe }),
    ...(discover === undefined ? {} : { discover }),
    spawn,
    afterSpawn,
    ...(presentation === undefined ? {} : { presentation }),
    probe: parseProbeSpec(raw.probe, `${path}.probe`),
    logs: parseCommandStep(raw.logs, `${path}.logs`),
    stop: parseCommandStep(raw.stop, `${path}.stop`),
    ...(send === undefined ? {} : { send }),
    locationHint: optionalNonEmptyString(raw.locationHint, `${path}.locationHint`) ?? `${label} · {{handle}}`,
  }
}

export function validateReadinessWindowMs(value: unknown, path = 'readinessWindowMs'): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < MIN_READINESS_WINDOW_MS
    || value > MAX_READINESS_WINDOW_MS
  ) {
    invalid(path, `must be an integer between ${MIN_READINESS_WINDOW_MS} and ${MAX_READINESS_WINDOW_MS}`)
  }
  return value
}

export function validateDecisionMode(value: unknown, path = 'decisionMode'): DecisionMode {
  if (value !== 'ask' && value !== 'auto') invalid(path, 'must be "ask" or "auto"')
  return value
}

export function validateShareWindowContext(value: unknown, path = 'shareWindowContext'): boolean {
  if (typeof value !== 'boolean') invalid(path, 'must be a boolean')
  return value
}

export function normalizeConfig(
  rawConfig: unknown,
  presets: readonly HostProfile[],
): ByoServiceHostsConfig {
  const obj = rawConfig === undefined || rawConfig === null ? {} : asRecord(rawConfig, 'config')
  const decisionMode = obj.decisionMode === undefined
    ? 'ask'
    : validateDecisionMode(obj.decisionMode, 'decisionMode')
  const readinessWindowMs = obj.readinessWindowMs === undefined
    ? DEFAULT_READINESS_WINDOW_MS
    : validateReadinessWindowMs(obj.readinessWindowMs, 'readinessWindowMs')
  const shareWindowContext = obj.shareWindowContext === undefined
    ? false
    : validateShareWindowContext(obj.shareWindowContext, 'shareWindowContext')

  const hostMap = new Map<string, HostProfile>(presets.map(preset => [preset.id, preset]))
  const order: string[] = presets.map(preset => preset.id)

  if (obj.hosts !== undefined) {
    if (!Array.isArray(obj.hosts)) invalid('hosts', 'must be an array of host profile objects')
    const seen = new Set<string>()
    for (let idx = 0; idx < obj.hosts.length; idx += 1) {
      const path = `hosts[${idx}]`
      const entry = asRecord(obj.hosts[idx], path)
      const id = requireNonEmptyString(entry.id, `${path}.id`)
      if (!HOST_ID_PATTERN.test(id)) invalid(`${path}.id`, 'must match /^[a-z][a-z0-9-]{0,31}$/')
      if (seen.has(id)) invalid(`${path}.id`, `duplicate host id "${id}"`)
      seen.add(id)
      const existing = hostMap.get(id)
      if (existing !== undefined) {
        hostMap.set(id, mergePresetHost(existing, entry, path))
      } else {
        hostMap.set(id, parseCustomHost(id, entry, path))
        order.push(id)
      }
    }
  }

  const hosts = order.map(id => hostMap.get(id)!).filter(Boolean)
  const preferredHost = optionalNonEmptyString(obj.preferredHost, 'preferredHost') ?? ''
  if (preferredHost !== '' && !hostMap.has(preferredHost)) {
    invalid('preferredHost', `unknown host "${preferredHost}"; known hosts: ${order.join(', ')}`)
  }

  return {
    decisionMode,
    preferredHost,
    readinessWindowMs,
    shareWindowContext,
    hosts,
  }
}
