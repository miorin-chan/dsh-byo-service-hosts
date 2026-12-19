/**
 * Same-origin HTTP & SSE helpers for the `@miorin/dsh-byo-service-hosts`
 * browser half.
 */

import {
  HOSTS_STATUS_PATH,
  PLACEMENT_PREVIEW_PATH,
  PROPOSALS_DECIDE_PATH,
  PROPOSALS_EVENTS_PATH,
  SETTINGS_PATH,
  type DecideApiResponse,
  type HostsStatusResponse,
  type LaunchDecision,
  type PlacementPreview,
  type PlacementPreviewRequest,
  type PlacementPreviewResponse,
  type RuntimeSettings,
  type SettingsResponse,
} from '../lib/protocol.js'

export function apiUrl(path: string): string {
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string') {
    return new URL(path, document.baseURI).toString()
  }
  return path
}

export function proposalEventsUrl(): string {
  return apiUrl(PROPOSALS_EVENTS_PATH)
}

export async function submitLaunchDecision(decision: LaunchDecision): Promise<DecideApiResponse> {
  const response = await fetch(apiUrl(PROPOSALS_DECIDE_PATH), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(decision),
  })
  const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` })) as DecideApiResponse
  if (!response.ok && payload.ok !== false) {
    return { ok: false, error: `HTTP ${response.status}` }
  }
  return payload
}

export async function fetchSettings(signal?: AbortSignal): Promise<SettingsResponse> {
  const response = await fetch(apiUrl(SETTINGS_PATH), {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json() as SettingsResponse
}

export async function saveSettings(patch: Partial<RuntimeSettings>): Promise<SettingsResponse> {
  const response = await fetch(apiUrl(SETTINGS_PATH), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(patch),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: string } | undefined
    throw new Error(body?.error ?? `HTTP ${response.status}`)
  }
  return await response.json() as SettingsResponse
}

export async function fetchHostsStatus(signal?: AbortSignal): Promise<HostsStatusResponse> {
  const response = await fetch(apiUrl(HOSTS_STATUS_PATH), {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json() as HostsStatusResponse
}

export async function fetchPlacementPreview(
  request: PlacementPreviewRequest,
  signal?: AbortSignal,
): Promise<PlacementPreview | undefined> {
  const response = await fetch(apiUrl(PLACEMENT_PREVIEW_PATH), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(request),
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const payload = await response.json() as PlacementPreviewResponse
  return payload.preview ?? undefined
}
