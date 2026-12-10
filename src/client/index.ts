/**
 * Browser half of `dsh-byo-service-hosts`.
 *
 * Registers localized labels for the bundle and reserves the client entry for
 * lightweight bundle configuration controls without duplicating terminal or
 * process-monitoring UIs that belong to the user's external service host.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'

const NS = 'dsh-byo-service-hosts'
/** Visible text rendered by this module. The plugin manager reads locale/*.json. */
const LABELS = {
  en: { summary: 'BYO service hosts' },
  zh: { summary: '自定义服务宿主' },
  ja: { summary: 'カスタムサービスホスト' },
  de: { summary: 'Eigene Dienst-Hosts' },
  es: { summary: 'Hosts de servicios propios' },
  fr: { summary: 'Hôtes de services personnalisés' },
  pt: { summary: 'Hosts de serviços próprios' },
  ru: { summary: 'Свои хосты сервисов' },
}

export const inject = ['locale']

export function apply(ctx: Context) {
  ctx.effect(() => ctx.locale.register(NS, LABELS))
}
