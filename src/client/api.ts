/**
 * Same-origin HTTP & SSE helpers for the `@miorin/dsh-byo-service-hosts`
 * browser half.
 */

import { isHttpBridgeError, requestJsonResult } from '@miorin/dsh-http-bridge/client'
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
  try {
    const result = await requestJsonResult(apiUrl(PROPOSALS_DECIDE_PATH), {
      method: 'POST',
      json: decision,
    })
    const payload = result.data as DecideApiResponse | undefined
    if (payload !== null && typeof payload === 'object' && 'ok' in payload) {
      if (!result.ok && payload.ok !== false) {
        return { ok: false, error: `HTTP ${result.status}` }
      }
      return payload
    }
    return { ok: false, error: `HTTP ${result.status}` }
  } catch (error) {
    if (isHttpBridgeError(error) && error.kind === 'parse') {
      return { ok: false, error: `HTTP ${error.status ?? 0}` }
    }
    throw error
  }
}

export async function fetchSettings(signal?: AbortSignal): Promise<SettingsResponse> {
  const result = await requestJsonResult(apiUrl(SETTINGS_PATH), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  })
  if (!result.ok) throw new Error(`HTTP ${result.status}`)
  return result.data as SettingsResponse
}

export async function saveSettings(patch: Partial<RuntimeSettings>): Promise<SettingsResponse> {
  const result = await requestJsonResult(apiUrl(SETTINGS_PATH), {
    method: 'POST',
    headers: { Accept: 'application/json' },
    json: patch,
  })
  if (!result.ok) {
    const body = result.data as { error?: string } | undefined
    throw new Error(body?.error ?? `HTTP ${result.status}`)
  }
  return result.data as SettingsResponse
}

export async function fetchHostsStatus(signal?: AbortSignal): Promise<HostsStatusResponse> {
  const result = await requestJsonResult(apiUrl(HOSTS_STATUS_PATH), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  })
  if (!result.ok) throw new Error(`HTTP ${result.status}`)
  return result.data as HostsStatusResponse
}

export async function fetchPlacementPreview(
  request: PlacementPreviewRequest,
  signal?: AbortSignal,
): Promise<PlacementPreview | undefined> {
  const result = await requestJsonResult(apiUrl(PLACEMENT_PREVIEW_PATH), {
    method: 'POST',
    headers: { Accept: 'application/json' },
    json: request,
    signal,
  })
  if (!result.ok) throw new Error(`HTTP ${result.status}`)
  const payload = result.data as PlacementPreviewResponse
  return payload.preview ?? undefined
}
