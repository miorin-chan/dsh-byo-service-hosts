import { useState, useSyncExternalStore } from 'react'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ComposerNotice, type PanelTrigger } from '@miorin/dsh-interaction-ui'
import type { OverlayContext } from './hub-client.js'
import { ServiceLaunchComposer, titleKeyForIntent, type PendingServiceLaunch, type ServiceLaunchComposerProps } from './launch-composer.js'

type ComposerProps = ServiceLaunchComposerProps & Pick<GlobalStandardProps, 'useDocumentPortal'>
interface Selection {
  pending: PendingServiceLaunch
  anchor: HTMLButtonElement
  trigger: PanelTrigger
}

function Drawer({ matched, t, useDocumentPortal }: ComposerProps) {
  const Portal = useDocumentPortal()
  const [anchor, setAnchor] = useState<HTMLButtonElement>()
  const { name, selectedHostId, phase } = useSyncExternalStore(matched.subscribe, matched.getSnapshot)
  const { intent, recommendedName } = matched.proposal
  return <>
    <ComposerNotice label={t(titleKeyForIntent(intent))} expanded={!!anchor}
      summary={[name.trim() || recommendedName, selectedHostId].filter(Boolean).join(' · ')}
      onToggle={phase === 'sent' || phase === 'expired' ? undefined : (_, button) => setAnchor(button)} />
    {anchor && <Portal><ServiceLaunchComposer matched={matched} t={t}
      panel={{ anchor, close: () => setAnchor(undefined) }} /></Portal>}
  </>
}

/** Each document mounts its own drawer. Only sidebar activations use the hub overlay. */
export function createProposalViews() {
  let connected = false
  let active: Selection | undefined
  const listeners = new Set<() => void>()
  function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  function select(next?: Selection) {
    active = next
    for (const listener of listeners) listener()
  }
  const current = () => active
  function Composer(props: ComposerProps) {
    const shared = useSyncExternalStore(subscribe, () => connected)
    return shared ? <Drawer key={props.matched.key} {...props} />
      : <ServiceLaunchComposer key={props.matched.key} {...props} />
  }
  function Overlay({ overlay, t, sessionName, navigate }: {
    overlay: OverlayContext
    t: ServiceLaunchComposerProps['t']
    sessionName(id: string): string
    navigate?: (id: string) => void
  }) {
    const selected = useSyncExternalStore(subscribe, current)
    if (!selected) return null
    const { pending, anchor, trigger } = selected
    return <ServiceLaunchComposer key={pending.key} matched={pending} t={t} panel={{
      anchor, trigger, sourceName: sessionName(pending.sessionId), focusHeading: overlay.focusHeading,
      openSource: navigate && (() => { overlay.closePopover(); navigate(pending.sessionId) }),
      close() { if (active === selected) select() },
    }} />
  }
  return {
    Composer, Overlay,
    keepMounted: { subscribe, getSnapshot: () => !!active },
    connect(value: boolean) { connected = value; select() },
    open(selection: Selection) {
      if (connected && !active && selection.pending.getSnapshot().phase === 'ready') select(selection)
    },
  }
}
