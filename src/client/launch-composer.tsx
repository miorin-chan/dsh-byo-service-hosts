/**
 * Interactive Launch Proposal card mounted on `conversation.composer`.
 *
 * Pre-fills the recommended service name, Service Host (with 3-state live
 * availability and form summary), command, and working directory while letting
 * the user edit any field before confirming or cancelling.
 */

import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import {
  Button,
  Input,
  StateDot,
  Tag,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  isValidServiceName,
  type DecideApiResponse,
  type HostAvailability,
  type HostCandidate,
  type LaunchDecision,
  type LaunchProposal,
} from '../lib/protocol.js'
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
.dsh-bsh-card {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: var(--dsw-alias-radius-lg, 14px);
  border: 1px solid var(--dsw-alias-border-primary);
  background: var(--dsw-alias-bg-surface, var(--dsw-alias-bg-primary));
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-alias-shadow-sm, none);
}

.dsh-bsh-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.dsh-bsh-title-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.dsh-bsh-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary);
}

.dsh-bsh-subtitle {
  margin: 0;
  font-size: 12px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary);
}

.dsh-bsh-hint {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}

.dsh-bsh-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px 12px;
}

@container (max-width: 520px) {
  .dsh-bsh-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.dsh-bsh-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.dsh-bsh-field-full {
  grid-column: 1 / -1;
}

.dsh-bsh-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}

.dsh-bsh-mono input {
  font-family: var(--dsw-alias-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}

.dsh-bsh-hosts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

@container (max-width: 520px) {
  .dsh-bsh-hosts {
    grid-template-columns: minmax(0, 1fr);
  }
}

.dsh-bsh-host-option {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: var(--dsw-alias-radius-md, 10px);
  border: 1px solid var(--dsw-alias-border-primary);
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}

@media (hover: hover) {
  .dsh-bsh-host-option:not(:disabled):hover {
    border-color: var(--dsw-alias-border-hover, var(--dsw-alias-label-tertiary));
    background: var(--dsw-alias-bg-hover, transparent);
  }
}

.dsh-bsh-host-option[data-selected="true"] {
  border-color: var(--dsw-alias-accent-primary, var(--dsw-alias-label-primary));
  background: var(--dsw-alias-bg-selected, var(--dsw-alias-bg-hover, transparent));
}

.dsh-bsh-host-option:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

.dsh-bsh-host-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.dsh-bsh-host-name-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dsh-bsh-host-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsh-bsh-host-state {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}

.dsh-bsh-host-summary {
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--dsw-alias-label-secondary);
}

.dsh-bsh-host-reason {
  font-size: 11px;
  line-height: 1.35;
  color: var(--dsw-alias-status-danger, var(--dsw-alias-label-tertiary));
}

.dsh-bsh-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.4;
  color: var(--dsw-alias-status-danger, var(--dsw-alias-label-primary));
}

.dsh-bsh-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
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
} & PropsLocale<typeof NS>

export function ServiceLaunchComposer({ matched, t }: ServiceLaunchComposerProps) {
  const { proposal } = matched
  const [name, setName] = useState(proposal.recommendedName)
  const [hostId, setHostId] = useState(() => initialHostId(proposal))
  const [command, setCommand] = useState(proposal.recommendedCommand)
  const [cwd, setCwd] = useState(proposal.recommendedCwd)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const nameId = useId()
  const commandId = useId()
  const cwdId = useId()

  useEffect(() => {
    setName(proposal.recommendedName)
    setHostId(initialHostId(proposal))
    setCommand(proposal.recommendedCommand)
    setCwd(proposal.recommendedCwd)
    setSubmitting(false)
    setError(undefined)
  }, [matched.key, proposal])

  const availableCandidates = proposal.candidates.filter(c => c.available)
  const trimmedName = name.trim()
  const trimmedCommand = command.trim()
  const trimmedCwd = cwd.trim() || '.'
  const selectedCandidate: HostCandidate | undefined = proposal.candidates.find(c => c.id === hostId)

  const nameValid = isValidServiceName(trimmedName)
  const commandValid = trimmedCommand.length > 0
  const hostValid = selectedCandidate !== undefined && selectedCandidate.available
  const canConfirm = !submitting && nameValid && commandValid && hostValid

  const handleConfirm = async (): Promise<void> => {
    if (submitting) return
    if (!nameValid) {
      setError(t('validationName'))
      return
    }
    if (!hostValid) {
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
        hostId,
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
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      void handleCancel()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      const target = event.target as HTMLElement | null
      if (target?.tagName === 'BUTTON') return
      event.preventDefault()
      if (canConfirm) void handleConfirm()
    }
  }

  return (
    <div
      className="dsh-bsh-card"
      data-dsh-byo-service-launch=""
      role="region"
      aria-label={t(titleKeyForIntent(proposal.intent))}
      onKeyDown={onKeyDown}
    >
      <div className="dsh-bsh-header">
        <div className="dsh-bsh-title-group">
          <h3 className="dsh-bsh-title">{t(titleKeyForIntent(proposal.intent))}</h3>
          <p className="dsh-bsh-subtitle">{t('proposalSubtitle')}</p>
        </div>
        <span className="dsh-bsh-hint">{t('shortcutHint')}</span>
      </div>

      <div className="dsh-bsh-field">
        <span className="dsh-bsh-label">{t('fieldHost')}</span>
        {availableCandidates.length === 0 && (
          <p className="dsh-bsh-error" role="alert">{t('noAvailableHost')}</p>
        )}
        <div className="dsh-bsh-hosts" role="radiogroup" aria-label={t('fieldHost')}>
          {proposal.candidates.map(candidate => {
            const selected = candidate.id === hostId && candidate.available
            return (
              <button
                key={candidate.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={submitting || !candidate.available}
                className="dsh-bsh-host-option"
                data-host-id={candidate.id}
                data-availability={candidate.availability}
                data-selected={selected ? 'true' : 'false'}
                onClick={() => {
                  if (!candidate.available || submitting) return
                  setHostId(candidate.id)
                  setError(undefined)
                }}
              >
                <span className="dsh-bsh-host-top">
                  <span className="dsh-bsh-host-name-row">
                    <StateDot state={stateDotForAvailability(candidate.availability)} size={8} />
                    <span className="dsh-bsh-host-name">{candidate.label}</span>
                  </span>
                  <span className="dsh-bsh-host-name-row">
                    {candidate.recommended && candidate.available && (
                      <Tag tone="info">{t('hostRecommended')}</Tag>
                    )}
                    <span className="dsh-bsh-host-state">
                      {t(availabilityLabelKey(candidate.availability))}
                    </span>
                  </span>
                </span>
                <span className="dsh-bsh-host-summary">{candidate.formSummary}</span>
                {!candidate.available && candidate.unavailableReason !== undefined && (
                  <span className="dsh-bsh-host-reason">{candidate.unavailableReason}</span>
                )}
              </button>
            )
          })}
        </div>
      </div>

      <div className="dsh-bsh-grid">
        <div className="dsh-bsh-field">
          <label className="dsh-bsh-label" htmlFor={nameId}>{t('fieldName')}</label>
          <Input
            id={nameId}
            value={name}
            disabled={submitting}
            onChange={event => {
              setName(event.target.value)
              setError(undefined)
            }}
            aria-invalid={!nameValid || undefined}
          />
        </div>

        <div className="dsh-bsh-field">
          <label className="dsh-bsh-label" htmlFor={cwdId}>{t('fieldCwd')}</label>
          <Input
            id={cwdId}
            className="dsh-bsh-mono"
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
            className="dsh-bsh-mono"
            value={command}
            disabled={submitting}
            onChange={event => {
              setCommand(event.target.value)
              setError(undefined)
            }}
            aria-invalid={!commandValid || undefined}
          />
        </div>
      </div>

      {error !== undefined && (
        <p className="dsh-bsh-error" role="alert">{error}</p>
      )}

      <div className="dsh-bsh-actions">
        <Button
          variant="outline"
          size="sm"
          disabled={submitting}
          onClick={() => { void handleCancel() }}
        >
          {t('cancel')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!canConfirm}
          onClick={() => { void handleConfirm() }}
        >
          {submitting ? t('submitting') : t(confirmKeyForIntent(proposal.intent))}
        </Button>
      </div>
    </div>
  )
}
