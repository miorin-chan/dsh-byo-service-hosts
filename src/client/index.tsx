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
import { PACKAGE_NAME, type LaunchProposal, type ProposalStreamSnapshot } from '../lib/protocol.js'
import { proposalEventsUrl, submitLaunchDecision } from './api.js'
import { ACTIVITY_HUB_SERVICE, isActivityHubV1, type ActivityItem } from './hub-client.js'
import {
  LAUNCH_COMPOSER_STYLES,
  PendingServiceLaunch,
  ServiceLaunchComposer,
} from './launch-composer.js'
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

function proposalTitleKey(intent: LaunchProposal['intent']) {
  if (intent === 'restart') return 'proposalRestartTitle' as const
  if (intent === 'replace') return 'proposalReplaceTitle' as const
  return 'proposalStartTitle' as const
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, labels), `${NS}: locale`)

  let currentProposals: readonly LaunchProposal[] = []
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
      }, ServiceLaunchComposer)),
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
      const published = new Map<string, () => void>()
      const reconcile = (snapshot: ProposalStreamSnapshot): void => {
        currentProposals = snapshot.proposals
        const activeIds = new Set<string>()
        for (const proposal of snapshot.proposals) {
          activeIds.add(proposal.proposalId)
          if (published.has(proposal.proposalId)) continue
          const pending = new PendingServiceLaunch(proposal, submitLaunchDecision)
          const remove = publishPending(pending, async () => {
            await submitLaunchDecision({
              proposalId: proposal.proposalId,
              action: 'cancel',
              reason: 'Client plugin unloaded.',
            }).catch(() => {})
          })
          published.set(proposal.proposalId, remove)
        }
        for (const [proposalId, remove] of [...published.entries()]) {
          if (!activeIds.has(proposalId)) {
            published.delete(proposalId)
            remove()
          }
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
        for (const remove of published.values()) remove()
        published.clear()
        currentProposals = []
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
          items = currentProposals.map((proposal): ActivityItem => {
            const title = `${t(proposalTitleKey(proposal.intent))} ${proposal.recommendedName}`
            const subtitle = readSessionTitle(proposal.sessionId)
            const waiting = t('hubMetaWaiting')
            const meta = proposal.recommendedHostId ? `${proposal.recommendedHostId} · ${waiting}` : waiting
            return {
              id: proposal.proposalId,
              title,
              kindLabel: t('hubKindTag'),
              subtitle,
              meta,
              urgency: 'attention',
              tone: 'warn',
              timestamp: proposal.createdAt,
              interactive: true,
              tooltip: `${title}\n${proposal.recommendedCommand}`,
            }
          })
          for (const listener of listeners) listener()
        }

        proposalListeners.add(rebuild)
        const sessionsList = (ctx.get?.('sessions' as never) as OptionalSessionsService | undefined)?.list
        const unsubSessions = sessionsList?.subscribe(rebuild)
        const unsubLocale = typeof ctx.locale.subscribe === 'function' ? ctx.locale.subscribe(rebuild) : undefined
        rebuild()

        const unregister = candidate.registerSource({
          id: NS,
          order: 15,
          subscribeWhen: 'always',
          items: {
            getSnapshot: () => items,
            subscribe(listener) {
              listeners.add(listener)
              return () => { listeners.delete(listener) }
            },
          },
          onActivate(proposalId, { closePopover }) {
            const target = currentProposals.find(item => item.proposalId === proposalId)
            if (!target) return
            const uiWorkspace = ctx.get?.('uiWorkspace' as never) as OptionalUiWorkspaceService | undefined
            closePopover()
            uiWorkspace?.openSession?.(target.sessionId)
          },
        })

        return () => {
          unregister()
          proposalListeners.delete(rebuild)
          unsubSessions?.()
          unsubLocale?.()
          listeners.clear()
        }
      }, `${NS}: activity hub bridge`)
    })
  }
}

export { PendingServiceLaunch, ServiceLaunchComposer, SettingsPanel }
