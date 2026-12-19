/**
 * Interactive Launch Proposal card mounted on `conversation.composer`.
 *
 * Shows the recommended host, name, command, and working directory in a compact
 * native card so the user can confirm or edit the launch scheme before it starts.
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  Input,
  Menu,
  MenuItemButton,
  StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  isValidServiceName,
  type DecideApiResponse,
  type HostAvailability,
  type LaunchDecision,
  type LaunchProposal,
  type PlacementPreview,
  type PlacementPreviewRequest,
} from '../lib/protocol.js'
import { fetchPlacementPreview } from './api.js'
import type { LabelKey, NS } from './locales.js'

/** Session-scoped pending interaction representing one awaiting Launch Proposal. */
export class PendingServiceLaunch implements SessionPendingInteractionBase {
  readonly key: string
  readonly kind = 'byo-service-launch' as const
  readonly sessionId: SessionId

  constructor(
    readonly proposal: LaunchProposal,
    readonly submit: (decision: LaunchDecision) => Promise<DecideApiResponse>,
  ) {
    this.key = `byo-service-launch:${proposal.proposalId}`
    this.sessionId = proposal.sessionId as SessionId
  }
}

declare module '@deepseek-ai/dsh-client-ui-session/client' {
  interface SessionPendingInteractionMap {
    byoServiceLaunch: PendingServiceLaunch
  }
}

export const LAUNCH_COMPOSER_STYLES = `
.dsh-bsh-frame {
  display: flex;
  justify-content: center;
  padding: 6px calc(var(--dsh-composer-side-clearance, 16px) + 16px) 10px;
}

.dsh-bsh-card {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  max-width: var(--dsh-chat-content-width, 760px);
  min-width: 0;
  overflow: hidden;
  border-radius: var(--dsw-radius-xl, 16px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-3));
  box-shadow: var(--dsw-elevation-panel, 0 0 0 0.5px var(--dsw-alias-border-l2));
  color: var(--dsw-alias-label-primary);
}

.dsh-bsh-header {
  padding: 18px 24px 0;
}

.dsh-bsh-title {
  margin: 0;
  font-size: 15px;
  font-weight: 500;
  line-height: 24px;
  color: var(--dsw-alias-label-primary);
}

.dsh-bsh-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  padding: 10px 24px 0;
}

.dsh-bsh-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr));
  gap: 12px;
  min-width: 0;
}

.dsh-bsh-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.dsh-bsh-field-full {
  grid-column: 1 / -1;
}

.dsh-bsh-label {
  font-size: 13px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}

.dsh-bsh-card .dsh-bsh-input {
  display: flex;
  box-sizing: border-box;
  width: 100%;
}

.dsh-bsh-card .dsh-bsh-mono input {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}

.dsh-bsh-card .dsh-bsh-select-wrap {
  display: flex;
  width: 100%;
  min-width: 0;
}

.dsh-bsh-card .dsh-bsh-select {
  width: 100%;
  height: 32px;
  justify-content: space-between;
  gap: 8px;
  padding: 0 10px;
  font-size: 13px;
  font-weight: 400;
  line-height: 16px;
}

.dsh-bsh-select-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-bsh-chevron {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-bsh-error {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}

.dsh-bsh-placement {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-m, 10px);
  background: var(--dsw-alias-bg-layer-2, transparent);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
}

.dsh-bsh-placement-title {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsh-bsh-placement-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr));
  gap: 6px 12px;
  margin: 0;
}

.dsh-bsh-placement-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.dsh-bsh-placement-term {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-bsh-placement-value {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsh-bsh-placement-note {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-bsh-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 16px 24px 18px;
}

@media (pointer: coarse) {
  .dsh-bsh-card .dsh-bsh-field input {
    font-size: 16px;
  }
}
`

function stateDotForAvailability(availability: HostAvailability): StateDotState {
  if (availability === 'active') return 'done'
  if (availability === 'ready') return 'idle'
  return 'error'
}

function availabilityLabelKey(availability: HostAvailability): LabelKey {
  if (availability === 'active') return 'hostActive'
  if (availability === 'ready') return 'hostReady'
  return 'hostUnavailable'
}

function initialHostId(proposal: LaunchProposal): string {
  if (
    proposal.recommendedHostId !== undefined
    && proposal.candidates.some(c => c.id === proposal.recommendedHostId && c.available)
  ) {
    return proposal.recommendedHostId
  }
  return proposal.candidates.find(c => c.available)?.id ?? ''
}

function titleKeyForIntent(intent: LaunchProposal['intent']): LabelKey {
  if (intent === 'restart') return 'proposalRestartTitle'
  if (intent === 'replace') return 'proposalReplaceTitle'
  return 'proposalStartTitle'
}

function confirmKeyForIntent(intent: LaunchProposal['intent']): LabelKey {
  if (intent === 'restart') return 'confirmRestart'
  if (intent === 'replace') return 'confirmReplace'
  return 'confirmStart'
}

export type ServiceLaunchComposerProps = {
  readonly matched: PendingServiceLaunch
  readonly requestPlacementPreview?: (
    request: PlacementPreviewRequest,
    signal?: AbortSignal,
  ) => Promise<PlacementPreview | undefined>
} & PropsLocale<typeof NS>

export function ServiceLaunchComposer({
  matched,
  t,
  requestPlacementPreview = fetchPlacementPreview,
}: ServiceLaunchComposerProps) {
  const { proposal } = matched
  const [name, setName] = useState(proposal.recommendedName)
  const [selectedHostId, setSelectedHostId] = useState(() => initialHostId(proposal))
  const [command, setCommand] = useState(proposal.recommendedCommand)
  const [cwd, setCwd] = useState(proposal.recommendedCwd)
  const [hostMenuOpen, setHostMenuOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [placement, setPlacement] = useState<PlacementPreview | undefined>(undefined)

  const nameId = useId()
  const hostFieldId = useId()
  const commandId = useId()
  const cwdId = useId()
  const nameInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setName(proposal.recommendedName)
    setSelectedHostId(initialHostId(proposal))
    setCommand(proposal.recommendedCommand)
    setCwd(proposal.recommendedCwd)
    setHostMenuOpen(false)
    setSubmitting(false)
    setError(undefined)
    const input = nameInputRef.current
    if (input !== null && typeof input.focus === 'function') input.focus()
  }, [matched.key, proposal])

  const availableCandidates = proposal.candidates.filter(c => c.available)
  const selectedCandidate = proposal.candidates.find(c => c.id === selectedHostId)
  const selectedHost = selectedCandidate?.available === true ? selectedCandidate : undefined
  const trimmedName = name.trim()
  const trimmedCommand = command.trim()
  const trimmedCwd = cwd.trim() || '.'
  const selectedHostIdValue = selectedHost?.id
  const previewEnabled = selectedHost !== undefined && selectedHost.surfaceLabel !== undefined

  const nameValid = isValidServiceName(trimmedName)
  const commandValid = trimmedCommand.length > 0
  const hostValid = selectedHost !== undefined
  const canConfirm = !submitting && nameValid && commandValid && hostValid
  const showNameError = !nameValid && name !== proposal.recommendedName
  const showCommandError = !commandValid && command !== proposal.recommendedCommand
  const nameErrorId = `${nameId}-error`
  const commandErrorId = `${commandId}-error`

  useEffect(() => {
    if (!previewEnabled || !nameValid || selectedHostIdValue === undefined) {
      setPlacement(undefined)
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void requestPlacementPreview({
        proposalId: proposal.proposalId,
        hostId: selectedHostIdValue,
        name: trimmedName,
        cwd: trimmedCwd,
      }, controller.signal)
        .then(result => {
          if (!controller.signal.aborted) setPlacement(result)
        })
        .catch(() => {
          if (!controller.signal.aborted) setPlacement(undefined)
        })
    }, 120)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [
    matched.key,
    proposal.proposalId,
    previewEnabled,
    selectedHostIdValue,
    trimmedName,
    trimmedCwd,
    nameValid,
    requestPlacementPreview,
  ])

  const selectedHostLabel = selectedHost !== undefined
    ? `${selectedHost.label} · ${t(availabilityLabelKey(selectedHost.availability))}`
    : t('hostSelect')

  const handleConfirm = async (): Promise<void> => {
    if (submitting) return
    if (!nameValid) {
      setError(t('validationName'))
      return
    }
    if (selectedHost === undefined) {
      setError(t('validationHost'))
      return
    }
    if (!commandValid) {
      setError(t('validationCommand'))
      return
    }
    setSubmitting(true)
    setError(undefined)
    try {
      const response = await matched.submit({
        proposalId: proposal.proposalId,
        action: 'confirm',
        name: trimmedName,
        hostId: selectedHost.id,
        command: trimmedCommand,
        cwd: trimmedCwd,
      })
      if (!response.ok) {
        setSubmitting(false)
        setError(t('submitFailed', { error: response.error ?? 'unknown error' }))
      }
    } catch (err) {
      setSubmitting(false)
      setError(t('submitFailed', { error: err instanceof Error ? err.message : String(err) }))
    }
  }

  const handleCancel = async (): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    setError(undefined)
    try {
      const response = await matched.submit({
        proposalId: proposal.proposalId,
        action: 'cancel',
      })
      if (!response.ok) {
        setSubmitting(false)
        setError(t('submitFailed', { error: response.error ?? 'unknown error' }))
      }
    } catch (err) {
      setSubmitting(false)
      setError(t('submitFailed', { error: err instanceof Error ? err.message : String(err) }))
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      void handleCancel()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target !== null && target.closest('button, a[href], [role="button"], [role="menuitem"]') !== null) return
    event.preventDefault()
    if (canConfirm) void handleConfirm()
  }

  return (
    <div className="dsh-bsh-frame">
      <div
        className="dsh-bsh-card"
        data-dsh-byo-service-launch=""
        role="region"
        aria-label={t(titleKeyForIntent(proposal.intent))}
        onKeyDown={onKeyDown}
      >
        <div className="dsh-bsh-header">
          <h3 className="dsh-bsh-title">{t(titleKeyForIntent(proposal.intent))}</h3>
        </div>

        <div className="dsh-bsh-body">
          <div className="dsh-bsh-grid">
            <div className="dsh-bsh-field">
              <label className="dsh-bsh-label" htmlFor={nameId}>{t('fieldName')}</label>
              <Input
                ref={nameInputRef}
                id={nameId}
                className="dsh-bsh-input"
                value={name}
                disabled={submitting}
                onChange={event => {
                  setName(event.target.value)
                  setError(undefined)
                }}
                aria-invalid={!nameValid || undefined}
                aria-describedby={showNameError ? nameErrorId : undefined}
              />
              {showNameError && (
                <p id={nameErrorId} className="dsh-bsh-error">{t('validationName')}</p>
              )}
            </div>

            <div className="dsh-bsh-field">
              <label className="dsh-bsh-label" htmlFor={hostFieldId}>{t('fieldHost')}</label>
              <Menu
                open={hostMenuOpen}
                onClose={() => { setHostMenuOpen(false) }}
                portal
                autoFocus
                minWidthFromAnchor
                className="dsh-bsh-select-wrap"
                anchor={
                  <Button
                    id={hostFieldId}
                    variant="outline"
                    className="dsh-bsh-select"
                    disabled={submitting}
                    aria-haspopup="menu"
                    aria-expanded={hostMenuOpen}
                    onClick={() => { setHostMenuOpen(prev => !prev) }}
                  >
                    <span className="dsh-bsh-select-label">{selectedHostLabel}</span>
                    <IconChevronDownOutlineRegular size={12} className="dsh-bsh-chevron" aria-hidden="true" />
                  </Button>
                }
              >
                {proposal.candidates.map(candidate => (
                  <MenuItemButton
                    key={candidate.id}
                    icon={<StateDot state={stateDotForAvailability(candidate.availability)} size={8} />}
                    current={candidate.id === selectedHostId && candidate.available}
                    disabled={!candidate.available || submitting}
                    disabledReason={!candidate.available ? t('hostUnavailableHint') : undefined}
                    onSelect={() => {
                      if (!candidate.available || submitting) return
                      setSelectedHostId(candidate.id)
                      setHostMenuOpen(false)
                      setError(undefined)
                    }}
                  >
                    {`${candidate.label} · ${t(availabilityLabelKey(candidate.availability))}`}
                  </MenuItemButton>
                ))}
              </Menu>
              {availableCandidates.length === 0 && (
                <p className="dsh-bsh-error" role="alert">{t('noAvailableHost')}</p>
              )}
            </div>

            <div className="dsh-bsh-field">
              <label className="dsh-bsh-label" htmlFor={cwdId}>{t('fieldCwd')}</label>
              <Input
                id={cwdId}
                className="dsh-bsh-input dsh-bsh-mono"
                value={cwd}
                disabled={submitting}
                onChange={event => {
                  setCwd(event.target.value)
                  setError(undefined)
                }}
              />
            </div>

            <div className="dsh-bsh-field dsh-bsh-field-full">
              <label className="dsh-bsh-label" htmlFor={commandId}>{t('fieldCommand')}</label>
              <Input
                id={commandId}
                className="dsh-bsh-input dsh-bsh-mono"
                value={command}
                disabled={submitting}
                onChange={event => {
                  setCommand(event.target.value)
                  setError(undefined)
                }}
                aria-invalid={!commandValid || undefined}
                aria-describedby={showCommandError ? commandErrorId : undefined}
              />
              {showCommandError && (
                <p id={commandErrorId} className="dsh-bsh-error">{t('validationCommand')}</p>
              )}
            </div>
          </div>

          {placement !== undefined && (
            <div className="dsh-bsh-placement" data-dsh-byo-service-placement="">
              <div className="dsh-bsh-placement-title">
                {t('placementTitle', { surface: placement.surfaceLabel })}
              </div>
              <dl className="dsh-bsh-placement-list">
                <div className="dsh-bsh-placement-item">
                  <dt className="dsh-bsh-placement-term">{t('placementSpace')}</dt>
                  <dd className="dsh-bsh-placement-value">
                    {placement.space.mode === 'existing'
                      ? t('placementExistingSpace', { name: placement.space.name ?? placement.space.id })
                      : t('placementNewSpace', { name: placement.space.name ?? placement.space.id })}
                  </dd>
                </div>
                <div className="dsh-bsh-placement-item">
                  <dt className="dsh-bsh-placement-term">{t('placementTab')}</dt>
                  <dd className="dsh-bsh-placement-value">
                    {placement.tab.mode === 'existing'
                      ? t('placementExistingTab', { name: placement.tab.name ?? placement.tab.id })
                      : t('placementNewTab', { name: placement.tab.name ?? placement.tab.id })}
                  </dd>
                </div>
                <div className="dsh-bsh-placement-item">
                  <dt className="dsh-bsh-placement-term">{t('placementPane')}</dt>
                  <dd className="dsh-bsh-placement-value">{t('placementNewPane')}</dd>
                </div>
              </dl>
              {!placement.appAvailable && (
                <p className="dsh-bsh-placement-note">
                  {t('placementAppUnavailable', { surface: placement.surfaceLabel })}
                </p>
              )}
            </div>
          )}

          {error !== undefined && (
            <p className="dsh-bsh-error" role="alert">{error}</p>
          )}
        </div>

        <div className="dsh-bsh-actions">
          <Button
            variant="outline"
            disabled={submitting}
            onClick={() => { void handleCancel() }}
          >
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={!canConfirm}
            onClick={() => { void handleConfirm() }}
          >
            {submitting ? t('submitting') : t(confirmKeyForIntent(proposal.intent))}
          </Button>
        </div>
      </div>
    </div>
  )
}
