/**
 * Browser half of `@miorin/dsh-byo-service-hosts`.
 *
 * Subscribes to Host-published Launch Proposals over SSE, registers the
 * interactive `ServiceLaunchComposer` on `conversation.composer`, and mounts
 * the plugin detail settings panel on `plugins.bundle.config`.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { PACKAGE_NAME, type ProposalStreamSnapshot } from '../lib/protocol.js'
import { proposalEventsUrl, submitLaunchDecision } from './api.js'
import { ACTIVITY_HUB_SERVICE, isActivityHubV1, type ActivityItem, type ActivitySource } from './hub-client.js'
import {
  LAUNCH_COMPOSER_STYLES,
  PendingServiceLaunch,
  ServiceLaunchComposer,
  titleKeyForIntent,
} from './launch-composer.js'
import { createProposalViews } from './proposal-views.js'
import { NS, labels } from './locales.js'
import { SettingsPanel } from './settings.js'

/** Required Client services before `apply` runs. */
export const inject = ['locale', 'slots', 'uiSession']

const CONFIG_SLOT = 'plugins.bundle.config'

interface OptionalSessionsService {
  readonly list?: {
    getSnapshot(): { readonly byId?: Record<string, { readonly displayTitle?: string } | undefined> }
    subscribe(listener: () => void): () => void
  }
}

interface OptionalUiWorkspaceService {
  openSession?(sessionId: string): void
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, labels), `${NS}: locale`)

  const views = createProposalViews()
  const published = new Map<string, { pending: PendingServiceLaunch, remove(): void }>()
  const proposalListeners = new Set<() => void>()
  const notifyProposals = (): void => {
    for (const listener of proposalListeners) listener()
  }

  if (typeof document !== 'undefined') {
    ctx.effect(() => {
      const style = document.createElement('style')
      style.dataset.plugin = NS
      style.textContent = LAUNCH_COMPOSER_STYLES
      document.head.appendChild(style)
      return () => { style.remove() }
    }, `${NS}: styles`)
  }

  const publishPending = ctx.uiSession.registerPendingInteraction<PendingServiceLaunch>(() => 0)

  ctx.effect(() =>
    ctx.slots.inject('conversation.composer', () =>
      ctx.slots.register({
        name: 'conversation.composer',
        priority: 1,
        locale: NS,
        select: ({ pendingInteraction }: ComposerChainProps): PendingServiceLaunch | null =>
          pendingInteraction instanceof PendingServiceLaunch ? pendingInteraction : null,
      }, views.Composer)),
  `${NS}: launch composer`)

  ctx.effect(() =>
    ctx.slots.inject(CONFIG_SLOT, () =>
      ctx.slots.register({
        name: CONFIG_SLOT,
        key: PACKAGE_NAME,
        locale: NS,
      }, SettingsPanel)),
  `${NS}: settings`)

  if (typeof EventSource !== 'undefined') {
    ctx.effect(() => {
      const reconcile = (snapshot: ProposalStreamSnapshot): void => {
        const activeIds = new Set(snapshot.proposals.map(p => p.proposalId))
        for (const [proposalId, { pending, remove }] of published) {
          if (!activeIds.has(proposalId)) {
            published.delete(proposalId)
            pending.withdraw()
            remove()
          }
        }
        for (const proposal of snapshot.proposals) {
          if (published.has(proposal.proposalId)) continue
          const pending = new PendingServiceLaunch(proposal, submitLaunchDecision)
          const unpublish = publishPending(pending, async () => {
            await submitLaunchDecision({
              proposalId: proposal.proposalId,
              action: 'cancel',
              reason: 'Client plugin unloaded.',
            }).catch(() => {})
          })
          let previous = pending.getSnapshot()
          const unsubscribe = pending.subscribe(() => {
            const next = pending.getSnapshot()
            if (previous.name !== next.name || previous.selectedHostId !== next.selectedHostId || previous.phase !== next.phase) {
              previous = next
              notifyProposals()
            }
          })
          published.set(proposal.proposalId, { pending, remove() { unsubscribe(); unpublish() } })
        }
        notifyProposals()
      }

      const source = new EventSource(proposalEventsUrl(), { withCredentials: true })
      const onMessage = (event: MessageEvent): void => {
        try {
          const parsed = JSON.parse(String(event.data)) as ProposalStreamSnapshot
          if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.proposals)) {
            reconcile(parsed)
          }
        } catch {
          // Ignore malformed SSE frames.
        }
      }
      source.addEventListener('message', onMessage)

      return () => {
        source.removeEventListener('message', onMessage)
        source.close()
        for (const { pending, remove } of published.values()) {
          pending.withdraw()
          remove()
        }
        published.clear()
        notifyProposals()
      }
    }, `${NS}: proposal stream`)
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject([ACTIVITY_HUB_SERVICE] as never, (scope: Context) => {
      const candidate: unknown = scope.get(ACTIVITY_HUB_SERVICE as never)
      if (!isActivityHubV1(candidate)) return

      scope.effect(() => {
        let items: readonly ActivityItem[] = []
        const listeners = new Set<() => void>()
        const readSessionTitle = (sessionId: string): string => {
          const sessions = (ctx.get?.('sessions' as never) as OptionalSessionsService | undefined)?.list
          return sessions?.getSnapshot().byId?.[sessionId]?.displayTitle || sessionId
        }
        const rebuild = (): void => {
          const t = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : ((k: string) => k)
          items = Array.from(published.values(), ({ pending }): ActivityItem => {
            const { proposal } = pending
            const { name, selectedHostId, phase } = pending.getSnapshot()
            const title = `${t(titleKeyForIntent(proposal.intent))} ${name.trim() || proposal.recommendedName}`
            const subtitle = readSessionTitle(proposal.sessionId)
            const waiting = t('hubMetaWaiting')
            const meta = selectedHostId ? `${selectedHostId} · ${waiting}` : waiting
            return {
              id: proposal.proposalId,
              title,
              kindLabel: t('hubKindTag'),
              subtitle,
              meta,
              urgency: 'attention',
              tone: 'warn',
              timestamp: proposal.createdAt,
              interactive: phase === 'ready',
              ariaHasPopup: 'dialog',
              tooltip: `${title}\n${subtitle}`,
              sessionId: proposal.sessionId,
            }
          })
          for (const listener of listeners) listener()
        }

        rebuild()
        const workspace = ctx.get?.('uiWorkspace' as never) as OptionalUiWorkspaceService | undefined
        const navigate = workspace?.openSession?.bind(workspace)
        const source: ActivitySource = {
          id: NS,
          order: 15,
          subscribeWhen: 'always',
          keepMounted: views.keepMounted,
          items: {
            getSnapshot: () => items,
            subscribe(listener) {
              listeners.add(listener)
              return () => { listeners.delete(listener) }
            },
          },
          onActivate(proposalId, { rowElement, event, closePopover }) {
            const target = published.get(proposalId)
            if (!target) return
            if (!rowElement) { closePopover(); navigate?.(target.pending.sessionId); return }
            views.open({ pending: target.pending, anchor: rowElement, trigger: event })
          },
          renderOverlay: overlay => <views.Overlay overlay={overlay} t={ctx.locale.bind(NS)}
            sessionName={readSessionTitle} navigate={navigate} />,
        }
        let unregister: () => void
        try { unregister = candidate.registerSource(source) } catch { return () => {} }
        if (typeof unregister !== 'function') return () => {}
        proposalListeners.add(rebuild)
        const sessionsList = (ctx.get?.('sessions' as never) as OptionalSessionsService | undefined)?.list
        const unsubSessions = sessionsList?.subscribe(rebuild)
        const unsubLocale = typeof ctx.locale.subscribe === 'function' ? ctx.locale.subscribe(rebuild) : undefined
        views.connect(true)

        return () => {
          views.connect(false)
          proposalListeners.delete(rebuild)
          unsubSessions?.()
          unsubLocale?.()
          listeners.clear()
          unregister()
        }
      }, `${NS}: activity hub bridge`)
    })
  }
}

export { PendingServiceLaunch, ServiceLaunchComposer, SettingsPanel }
