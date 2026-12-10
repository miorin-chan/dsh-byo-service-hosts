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

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, labels), `${NS}: locale`)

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
      }
    }, `${NS}: proposal stream`)
  }
}

export { PendingServiceLaunch, ServiceLaunchComposer, SettingsPanel }
