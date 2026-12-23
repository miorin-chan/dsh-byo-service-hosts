/**
 * Shared protocol constants and wire types between the Host and Client halves
 * of `@miorin/dsh-byo-service-hosts`.
 *
 * Kept free of Node and DOM dependencies so `scripts/build.mjs` can bundle it
 * cleanly into `client.js` and compile it standalone to `lib/protocol.js`.
 */

export const PLUGIN_ID = 'dsh-byo-service-hosts' as const
export const PACKAGE_NAME = '@miorin/dsh-byo-service-hosts' as const

export const PROPOSALS_EVENTS_PATH = '/api/byo-service-hosts/proposals/events' as const
export const PROPOSALS_DECIDE_PATH = '/api/byo-service-hosts/proposals/decide' as const
export const HOSTS_STATUS_PATH = '/api/byo-service-hosts/hosts/status' as const
export const SETTINGS_PATH = '/api/byo-service-hosts/settings' as const
export const PLACEMENT_PREVIEW_PATH = '/api/byo-service-hosts/placement/preview' as const

export const SERVICE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u
export const HOST_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u

export const DEFAULT_READINESS_WINDOW_MS = 4_000
export const MIN_READINESS_WINDOW_MS = 500
export const MAX_READINESS_WINDOW_MS = 30_000
export const DEFAULT_LOG_LINES = 80
export const MAX_LOG_LINES = 500

export type LaunchMode = 'exec' | 'shell'
export type DecisionMode = 'ask' | 'auto'
export type HostAvailability = 'active' | 'ready' | 'unavailable'
export type LaunchIntent = 'start' | 'restart' | 'replace'

export interface HostCandidate {
  readonly id: string
  readonly label: string
  readonly launchMode: LaunchMode
  readonly formSummary: string
  readonly availability: HostAvailability
  readonly available: boolean
  readonly unavailableReason?: string
  readonly recommended: boolean
  /** Set when the host can present its terminal in an app surface (for example herdr-app). */
  readonly surfaceLabel?: string
}

export interface DiscoveredEntry {
  readonly hostId: string
  readonly handle: string
  readonly label: string
  readonly container?: string
  readonly cwd?: string
  readonly command?: string
  readonly status?: string
}

export interface RecommendedPlacement {
  /** Existing space id to open in, or `'new'` to open in a new space. */
  readonly space?: string
  /** Existing tab id inside the chosen space, or `'new'` to open in a new tab. */
  readonly tab?: string
  /** Brief explanation shown on the launch card when suggested by the agent. */
  readonly reason?: string
}

export interface HostPresentationSpaces {
  readonly hostId: string
  readonly surfaceLabel: string
  readonly appAvailable: boolean
  readonly spaces: readonly PlacementSpaceOption[]
}

export interface LaunchProposal {
  readonly proposalId: string
  readonly sessionId: string
  readonly workspacePath: string
  readonly intent: LaunchIntent
  readonly recommendedName: string
  readonly recommendedHostId?: string
  readonly recommendedCommand: string
  readonly recommendedCwd: string
  readonly recommendedPlacement?: RecommendedPlacement
  readonly candidates: readonly HostCandidate[]
  readonly createdAt: number
}

export type LaunchDecision =
  | {
      readonly proposalId: string
      readonly action: 'confirm'
      readonly name: string
      readonly hostId: string
      readonly command: string
      readonly cwd: string
      readonly placement?: PlacementSelection
    }
  | {
      readonly proposalId: string
      readonly action: 'suggest_placement'
      readonly name: string
      readonly hostId: string
      readonly command: string
      readonly cwd: string
    }
  | {
      readonly proposalId: string
      readonly action: 'cancel'
      readonly reason?: string
    }

export interface ProposalStreamSnapshot {
  readonly proposals: readonly LaunchProposal[]
}

export interface RuntimeSettings {
  readonly decisionMode: DecisionMode
  readonly preferredHost: string
  readonly readinessWindowMs: number
}

export interface HostStatusItem {
  readonly id: string
  readonly label: string
  readonly launchMode: LaunchMode
  readonly formSummary: string
  readonly availability: HostAvailability
  readonly available: boolean
  readonly unavailableReason?: string
  readonly surfaceLabel?: string
}

export interface PlacementLocation {
  readonly id: string
  readonly name?: string
  readonly mode: 'existing' | 'new'
}

export interface PlacementTabOption {
  readonly id: string
  readonly name?: string
}

export interface PlacementSpaceOption {
  readonly id: string
  readonly name?: string
  readonly folder?: string
  readonly tabs: readonly PlacementTabOption[]
}

export interface PlacementPreviewOptions {
  /** Existing local spaces reachable in the host app. Empty when the app is unavailable. */
  readonly spaces: readonly PlacementSpaceOption[]
  readonly newSpace: {
    readonly id: string
    readonly name?: string
    readonly folder?: string
  }
  readonly newTab: {
    readonly id: string
    readonly name?: string
  }
}

export interface PlacementPreview {
  readonly hostId: string
  readonly surfaceLabel: string
  readonly appAvailable: boolean
  readonly space: PlacementLocation & { readonly folder?: string }
  readonly tab: PlacementLocation
  readonly pane: { readonly mode: 'new' }
  readonly options: PlacementPreviewOptions
}

export interface PlacementSelection {
  readonly spaceMode: 'existing' | 'new'
  readonly spaceId: string
  readonly tabMode: 'existing' | 'new'
  readonly tabId: string
}

export interface PlacementPreviewRequest {
  readonly proposalId: string
  readonly hostId: string
  readonly name: string
  readonly cwd: string
}

export interface PlacementPreviewResponse {
  readonly preview: PlacementPreview | null
}

export interface HostsStatusResponse {
  readonly hosts: readonly HostStatusItem[]
}

export interface SettingsResponse {
  readonly settings: RuntimeSettings
  readonly hosts: readonly HostStatusItem[]
}

export interface DecideApiResponse {
  readonly ok: boolean
  readonly error?: string
}

export function isValidServiceName(value: string): boolean {
  return SERVICE_NAME_PATTERN.test(value)
}
