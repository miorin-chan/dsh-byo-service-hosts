import type { ReactNode } from 'react'
import type { PanelTrigger } from '@miorin/dsh-interaction-ui'

export const ACTIVITY_HUB_SERVICE = 'sidebarActivityHub' as const

export interface ReadableSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface ActivityItem {
  readonly id: string
  readonly title: string
  readonly kindLabel: string
  readonly subtitle?: string
  readonly meta?: string
  readonly urgency: 'attention' | 'warning' | 'active' | 'info'
  readonly tone?: 'warn' | 'business' | 'success' | 'error' | 'neutral'
  readonly timestamp: number
  readonly interactive?: boolean
  readonly ariaHasPopup?: 'dialog'
  readonly tooltip?: string
  readonly sessionId?: string
}

export interface OverlayContext {
  closePopover(): void
  focusHeading(): void
}

export interface ActivitySource {
  readonly id: string
  readonly order?: number
  readonly subscribeWhen?: 'always' | 'surface-visible'
  readonly items: ReadableSource<readonly ActivityItem[]>
  readonly keepMounted: ReadableSource<boolean>
  readonly onActivate: (itemId: string, context: { rowElement: HTMLButtonElement, event: PanelTrigger, closePopover(): void }) => void
  readonly renderOverlay: (context: OverlayContext) => ReactNode
}

export interface SidebarActivityHubV1 {
  readonly version: 1
  readonly surface: ReadableSource<{ readonly wide: boolean, readonly popoverOpen: boolean, readonly listVisible: boolean }>
  registerSource(source: ActivitySource): () => void
}

export function isActivityHubV1(value: unknown): value is SidebarActivityHubV1 {
  return typeof value === 'object' && value !== null
    && 'version' in value && value.version === 1
    && 'registerSource' in value && typeof value.registerSource === 'function'
    && 'surface' in value && typeof value.surface === 'object' && value.surface !== null
}
