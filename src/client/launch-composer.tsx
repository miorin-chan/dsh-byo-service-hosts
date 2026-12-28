/**
 * Interactive Launch Proposal card mounted on `conversation.composer`.
 *
 * Shows the recommended host, name, command, and working directory in a compact
 * native card so the user can confirm or edit the launch scheme before it starts.
 */

import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { InteractionPanel, InteractionSource, type PanelTrigger } from '@miorin/dsh-interaction-ui'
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
  type PlacementSelection,
  type PlacementSpaceOption,
} from '../lib/protocol.js'
import { fetchPlacementPreview } from './api.js'
import type { LabelKey, NS } from './locales.js'

const NEW_SPACE_VALUE = '__dsh_byo_new_space__'
const NEW_TAB_VALUE = '__dsh_byo_new_tab__'

interface Draft {
  name: string
  selectedHostId: string
  command: string
  cwd: string
  placementChoice?: {
    space?: string | null
    tab?: string | null
  }
}

interface LaunchState extends Draft {
  phase: 'ready' | 'submitting' | 'sent' | 'expired'
  pendingAction?: LaunchDecision['action']
  error?: string
}

/** One instance per proposal, shared by the composer, hub and standalone card. */
export class PendingServiceLaunch implements SessionPendingInteractionBase {
  readonly key: string
  readonly kind = 'byo-service-launch' as const
  readonly sessionId: SessionId
  private state: LaunchState
  private readonly listeners = new Set<() => void>()

  constructor(
    readonly proposal: LaunchProposal,
    private readonly submit: (decision: LaunchDecision) => Promise<DecideApiResponse>,
  ) {
    this.key = `byo-service-launch:${proposal.proposalId}`
    this.sessionId = proposal.sessionId as SessionId
    const selectedHostId = initialHostId(proposal)
    const placementChoice = initialPlacementChoice(proposal, selectedHostId)
    this.state = {
      name: proposal.recommendedName,
      command: proposal.recommendedCommand,
      cwd: proposal.recommendedCwd,
      selectedHostId,
      ...(placementChoice === undefined ? {} : { placementChoice }),
      phase: 'ready',
    }
  }

  readonly getSnapshot = () => this.state
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private update(patch: Partial<LaunchState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  edit(change: Partial<Draft>) {
    if (this.state.phase === 'ready') this.update({ ...change, error: undefined })
  }

  // The SSE removal can arrive before the HTTP result. Close an in-flight review
  // without claiming success, and keep an externally withdrawn review read-only.
  withdraw() {
    const phase = this.state.phase === 'submitting' || this.state.phase === 'sent' ? 'sent' : 'expired'
    this.update({ phase, pendingAction: undefined, error: undefined })
  }

  async decide(
    action: LaunchDecision['action'],
    snapshot: LaunchState,
    placement?: PlacementSelection,
  ) {
    if (this.state !== snapshot || snapshot.phase !== 'ready') return
    const { name, selectedHostId: hostId, command, cwd } = snapshot
    const candidate = this.proposal.candidates.find(c => c.id === hostId)
    if (action === 'confirm' && (!isValidServiceName(name.trim()) || !command.trim()
      || candidate?.available !== true)) return
    if (action === 'suggest_placement' && (!isValidServiceName(name.trim()) || !command.trim()
      || candidate?.available !== true || candidate.surfaceLabel === undefined)) return
    const proposalId = this.proposal.proposalId
    this.update({ phase: 'submitting', pendingAction: action, error: undefined })
    try {
      const payload: LaunchDecision = action === 'cancel'
        ? { proposalId, action }
        : action === 'suggest_placement'
          ? { proposalId, action, name: name.trim(), hostId, command: command.trim(), cwd: cwd.trim() || '.' }
          : {
              proposalId,
              action,
              name: name.trim(),
              hostId,
              command: command.trim(),
              cwd: cwd.trim() || '.',
              ...(placement === undefined ? {} : { placement }),
            }
      const result = await this.submit(payload)
      if (!result.ok) throw new Error(result.error || 'Unknown error')
      if (this.state.phase === 'submitting') this.update({ phase: 'sent', pendingAction: undefined })
    } catch (error) {
      if (this.state.phase === 'submitting') {
        this.update({
          phase: 'ready',
          pendingAction: undefined,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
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

.dsh-bsh-field .dsh-bsh-input {
  display: flex;
  box-sizing: border-box;
  width: 100%;
}

.dsh-bsh-field .dsh-bsh-mono input {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}

.dsh-bsh-card .dsh-bsh-select-wrap {
  display: flex;
  width: 100%;
  min-width: 0;
}

.diu-panel .dsh-bsh-body { padding: 0 0 6px; }
.diu-panel .dsh-bsh-field select {
  box-sizing: border-box; width: 100%; min-width: 0; height: 32px; padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-m, 10px);
  font: inherit; font-size: 13px; color: inherit; background: var(--dsw-specific-input-major);
}
.dsh-bsh-field textarea {
  box-sizing: border-box; width: 100%; color: inherit; background: var(--dsw-specific-input-major);
  border: 1px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-m, 10px);
  height: auto; min-height: 54px; max-height: 24dvh; padding: 8px 10px; resize: vertical;
  font: 13px/19px var(--ds-font-family-code, ui-monospace, monospace); field-sizing: content;
}
.diu-panel .dsh-bsh-action:disabled { opacity: .5; }
.diu-panel .dsh-bsh-field .dsh-bsh-error { overflow-wrap: anywhere; }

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

.dsh-bsh-placement-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.dsh-bsh-placement-title {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsh-bsh-card .dsh-bsh-placement-suggest {
  height: 24px;
  padding: 0 8px;
  font-size: 12px;
  line-height: 16px;
}

.diu-panel button.dsh-bsh-placement-suggest {
  appearance: none;
  box-sizing: border-box;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-s, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  cursor: pointer;
}

@media (hover: hover) {
  .diu-panel button.dsh-bsh-placement-suggest:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-3));
    color: var(--dsw-alias-label-primary);
  }
}

.diu-panel button.dsh-bsh-placement-suggest:focus-visible {
  outline: 2px solid var(--dsw-alias-focus-ring, var(--dsw-alias-border-l3));
  outline-offset: 1px;
}

.diu-panel button.dsh-bsh-placement-suggest:disabled {
  opacity: .5;
  cursor: default;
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

.dsh-bsh-placement-item select {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-m, 8px);
  background: var(--dsw-alias-bg-layer-2, transparent);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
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
  .dsh-bsh-body .dsh-bsh-field :is(input,select,textarea) {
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

function initialPlacementChoice(proposal: LaunchProposal, selectedHostId: string): Draft['placementChoice'] {
  const rec = proposal.recommendedPlacement
  const selectedHost = proposal.candidates.find(c => c.id === selectedHostId && c.available)
  if (rec === undefined || selectedHost?.surfaceLabel === undefined) return undefined
  if (rec.space === undefined && rec.tab === undefined) return undefined
  return {
    ...(rec.space === undefined ? {} : { space: rec.space === 'new' ? null : rec.space }),
    ...(rec.tab === undefined ? {} : { tab: rec.tab === 'new' ? null : rec.tab }),
  }
}

export function titleKeyForIntent(intent: LaunchProposal['intent']): LabelKey {
  if (intent === 'restart') return 'proposalRestartTitle'
  if (intent === 'replace') return 'proposalReplaceTitle'
  return 'proposalStartTitle'
}

function confirmKeyForIntent(intent: LaunchProposal['intent']): LabelKey {
  if (intent === 'restart') return 'confirmRestart'
  if (intent === 'replace') return 'confirmReplace'
  return 'confirmStart'
}

interface EffectivePlacementSpace {
  readonly mode: 'existing' | 'new'
  readonly id: string
  readonly name?: string
  readonly folder?: string
  readonly option?: PlacementSpaceOption
}

interface EffectivePlacementTab {
  readonly mode: 'existing' | 'new'
  readonly id: string
  readonly name?: string
}

interface EffectivePlacement {
  readonly space: EffectivePlacementSpace
  readonly tab: EffectivePlacementTab
}

function newSpaceChoice(options: PlacementPreview['options']): EffectivePlacementSpace {
  return {
    mode: 'new',
    id: options.newSpace.id,
    ...(options.newSpace.name === undefined ? {} : { name: options.newSpace.name }),
    ...(options.newSpace.folder === undefined ? {} : { folder: options.newSpace.folder }),
  }
}

function newTabChoice(options: PlacementPreview['options']): EffectivePlacementTab {
  return {
    mode: 'new',
    id: options.newTab.id,
    ...(options.newTab.name === undefined ? {} : { name: options.newTab.name }),
  }
}

function resolvePlacementChoice(
  preview: PlacementPreview,
  spaceChoice: string | null | undefined,
  tabChoice: string | null | undefined,
): EffectivePlacement {
  const options = preview.options
  const defaultSpaceOption = preview.space.mode === 'existing'
    ? options.spaces.find(space => space.id === preview.space.id)
    : undefined
  let space: EffectivePlacementSpace
  if (preview.space.mode === 'existing' && defaultSpaceOption !== undefined) {
    const name = preview.space.name ?? defaultSpaceOption.name
    const folder = preview.space.folder ?? defaultSpaceOption.folder
    space = {
      mode: 'existing',
      id: defaultSpaceOption.id,
      option: defaultSpaceOption,
      ...(name === undefined ? {} : { name }),
      ...(folder === undefined ? {} : { folder }),
    }
  } else {
    space = newSpaceChoice(options)
  }
  if (spaceChoice === null) {
    space = newSpaceChoice(options)
  } else if (typeof spaceChoice === 'string') {
    const option = options.spaces.find(item => item.id === spaceChoice)
    if (option !== undefined) {
      space = {
        mode: 'existing',
        id: option.id,
        option,
        ...(option.name === undefined ? {} : { name: option.name }),
        ...(option.folder === undefined ? {} : { folder: option.folder }),
      }
    }
  }
  const fallbackNewTab = newTabChoice(options)
  let tab: EffectivePlacementTab = fallbackNewTab
  if (space.mode === 'existing' && space.option !== undefined) {
    if (space.id === preview.space.id && preview.tab.mode === 'existing') {
      const defaultTab = space.option.tabs.find(item => item.id === preview.tab.id)
      if (defaultTab !== undefined) {
        const name = defaultTab.name ?? preview.tab.name
        tab = {
          mode: 'existing',
          id: defaultTab.id,
          ...(name === undefined ? {} : { name }),
        }
      }
    }
    if (tabChoice === null) {
      tab = fallbackNewTab
    } else if (typeof tabChoice === 'string') {
      const selected = space.option.tabs.find(item => item.id === tabChoice)
      if (selected !== undefined) {
        tab = {
          mode: 'existing',
          id: selected.id,
          ...(selected.name === undefined ? {} : { name: selected.name }),
        }
      }
    }
  }
  return { space, tab }
}

export type ServiceLaunchComposerProps = {
  readonly matched: PendingServiceLaunch
  readonly panel?: {
    anchor: HTMLButtonElement
    trigger?: PanelTrigger
    sourceName?: string
    openSource?(): void
    close(): void
    focusHeading?(): void
  }
  readonly requestPlacementPreview?: (
    request: PlacementPreviewRequest,
    signal?: AbortSignal,
  ) => Promise<PlacementPreview | undefined>
} & PropsLocale<typeof NS>

export function ServiceLaunchComposer({
  matched,
  t,
  panel,
  requestPlacementPreview = fetchPlacementPreview,
}: ServiceLaunchComposerProps) {
  const { proposal } = matched
  const state = useSyncExternalStore(matched.subscribe, matched.getSnapshot)
  const { name, selectedHostId, command, cwd, phase } = state
  const [closing, close] = useState(false)
  const navigate = useRef(false)
  const submitting = phase !== 'ready' || closing
  const expired = phase === 'expired'
  const error = state.error ? t('submitFailed', { error: state.error }) : undefined
  const [hostMenuOpen, setHostMenuOpen] = useState(false)
  const [placement, setPlacement] = useState<PlacementPreview | undefined>(undefined)
  const [spaceMenuOpen, setSpaceMenuOpen] = useState(false)
  const [tabMenuOpen, setTabMenuOpen] = useState(false)

  const nameId = useId()
  const hostFieldId = useId()
  const commandId = useId()
  const cwdId = useId()
  const spaceFieldId = useId()
  const tabFieldId = useId()
  const nameInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setHostMenuOpen(false)
    setSpaceMenuOpen(false)
    setTabMenuOpen(false)
    const input = nameInputRef.current
    if (!panel) input?.focus()
  }, [matched])

  const availableCandidates = proposal.candidates.filter(c => c.available)
  const selectedCandidate = proposal.candidates.find(c => c.id === selectedHostId)
  const selectedHost = selectedCandidate?.available === true ? selectedCandidate : undefined
  const trimmedName = name.trim()
  const trimmedCommand = command.trim()
  const trimmedCwd = cwd.trim() || '.'
  const selectedHostIdValue = selectedHost?.id
  const previewEnabled = !expired && !closing && phase !== 'sent' && selectedHost?.surfaceLabel !== undefined
  const spaceChoice = state.placementChoice?.space
  const tabChoice = state.placementChoice?.tab
  const activePlacement = previewEnabled ? placement : undefined
  const effectivePlacement = activePlacement === undefined
    ? undefined
    : resolvePlacementChoice(activePlacement, spaceChoice, tabChoice)
  const placementSelection: PlacementSelection | undefined = effectivePlacement === undefined
    ? undefined
    : {
        spaceMode: effectivePlacement.space.mode,
        spaceId: effectivePlacement.space.id,
        tabMode: effectivePlacement.tab.mode,
        tabId: effectivePlacement.tab.id,
      }

  const nameValid = isValidServiceName(trimmedName)
  const commandValid = trimmedCommand.length > 0
  const hostValid = selectedHost !== undefined
  const canConfirm = !submitting && nameValid && commandValid && hostValid
  const hasAgentRecommendation = proposal.recommendedPlacement !== undefined
    && selectedHostId === proposal.recommendedHostId
  const canShowSuggest = activePlacement !== undefined
    && activePlacement.appAvailable
    && activePlacement.options.spaces.length > 0
    && !hasAgentRecommendation
  const canSuggest = canConfirm && canShowSuggest
  const showNameError = !nameValid && name !== proposal.recommendedName
  const showCommandError = !commandValid && command !== proposal.recommendedCommand
  const nameErrorId = `${nameId}-error`
  const commandErrorId = `${commandId}-error`

  useEffect(() => {
    setPlacement(undefined)
    if (!previewEnabled || !nameValid || selectedHostIdValue === undefined) {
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

  const selectSpace = (value: string | null): void => {
    matched.edit({ placementChoice: { space: value } })
    setSpaceMenuOpen(false)
    setTabMenuOpen(false)
  }
  const selectTab = (value: string | null): void => {
    const spaceKey = effectivePlacement?.space.mode === 'existing' ? effectivePlacement.space.id : null
    matched.edit({ placementChoice: { space: spaceKey, tab: value } })
    setTabMenuOpen(false)
  }

  const handleConfirm = () => matched.decide('confirm', state, placementSelection)
  const handleSuggestPlacement = () => matched.decide('suggest_placement', state)
  const handleCancel = () => matched.decide('cancel', state)

  const newSpaceName = activePlacement?.options.newSpace.name ?? activePlacement?.options.newSpace.id ?? ''
  const newTabName = activePlacement?.options.newTab.name ?? activePlacement?.options.newTab.id ?? ''
  const spaceLabel = effectivePlacement === undefined
    ? ''
    : effectivePlacement.space.mode === 'existing'
      ? t('placementExistingSpace', { name: effectivePlacement.space.name ?? effectivePlacement.space.id })
      : t('placementNewSpace', { name: newSpaceName })
  const tabLabel = effectivePlacement === undefined
    ? ''
    : effectivePlacement.tab.mode === 'existing'
      ? t('placementExistingTab', { name: effectivePlacement.tab.name ?? effectivePlacement.tab.id })
      : t('placementNewTab', { name: newTabName })
  const spaceSelectValue = effectivePlacement?.space.mode === 'existing'
    ? effectivePlacement.space.id
    : NEW_SPACE_VALUE
  const tabSelectValue = effectivePlacement?.tab.mode === 'existing'
    ? effectivePlacement.tab.id
    : NEW_TAB_VALUE

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      void handleCancel()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target !== null && target.closest('button, textarea, a[href], [role="button"], [role="menuitem"]') !== null) return
    event.preventDefault()
    if (canConfirm) void handleConfirm()
  }

  const fields = (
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
            onChange={event => matched.edit({ name: event.target.value })}
            aria-invalid={!nameValid || undefined}
            aria-describedby={showNameError ? nameErrorId : undefined}
          />
          {showNameError && (
            <p id={nameErrorId} className="dsh-bsh-error">{t('validationName')}</p>
          )}
        </div>

        <div className="dsh-bsh-field">
          <label className="dsh-bsh-label" htmlFor={hostFieldId}>{t('fieldHost')}</label>
          {/* A menu portalled to document.body is inert outside a modal dialog. */}
          {panel ? <select id={hostFieldId} value={selectedHostId} disabled={submitting}
            onChange={event => matched.edit({ selectedHostId: event.target.value, placementChoice: undefined })}>
            {!selectedHost && <option value="" disabled>{t('hostSelect')}</option>}
            {proposal.candidates.map(candidate => <option key={candidate.id} value={candidate.id} disabled={!candidate.available}>
              {`${candidate.label} · ${t(availabilityLabelKey(candidate.availability))}`}
            </option>)}
          </select> : <Menu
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
                  matched.edit({ selectedHostId: candidate.id, placementChoice: undefined })
                  setHostMenuOpen(false)
                  setSpaceMenuOpen(false)
                  setTabMenuOpen(false)
                }}
              >
                {`${candidate.label} · ${t(availabilityLabelKey(candidate.availability))}`}
              </MenuItemButton>
            ))}
          </Menu>}
          {availableCandidates.length === 0 && (
            <p className="dsh-bsh-error" role="alert">{t('noAvailableHost')}</p>
          )}
        </div>

        <div className={panel ? 'dsh-bsh-field dsh-bsh-field-full' : 'dsh-bsh-field'}>
          <label className="dsh-bsh-label" htmlFor={cwdId}>{t('fieldCwd')}</label>
          <Input
            id={cwdId}
            className="dsh-bsh-input dsh-bsh-mono"
            value={cwd}
            disabled={submitting}
            onChange={event => matched.edit({ cwd: event.target.value })}
          />
        </div>

        <div className="dsh-bsh-field dsh-bsh-field-full">
          <label className="dsh-bsh-label" htmlFor={commandId}>{t('fieldCommand')}</label>
          {panel || /[\r\n]/.test(command) ? <textarea id={commandId} dir="ltr" spellCheck={false} rows={2} value={command}
            disabled={submitting} onChange={event => matched.edit({ command: event.target.value })}
            aria-invalid={!commandValid || undefined} aria-describedby={showCommandError ? commandErrorId : undefined} /> : <Input
            id={commandId}
            className="dsh-bsh-input dsh-bsh-mono"
            value={command}
            disabled={submitting}
            onChange={event => matched.edit({ command: event.target.value })}
            aria-invalid={!commandValid || undefined}
            aria-describedby={showCommandError ? commandErrorId : undefined}
          />}
          {showCommandError && (
            <p id={commandErrorId} className="dsh-bsh-error">{t('validationCommand')}</p>
          )}
        </div>
      </div>

      {activePlacement !== undefined && effectivePlacement !== undefined && (
        <div className="dsh-bsh-placement" data-dsh-byo-service-placement="">
          <div className="dsh-bsh-placement-header">
            <div className="dsh-bsh-placement-title">
              {t('placementTitle', { surface: activePlacement.surfaceLabel })}
            </div>
            {canShowSuggest && (
              panel ? (
                <button
                  type="button"
                  className="dsh-bsh-placement-suggest"
                  data-placement-action="suggest"
                  disabled={!canSuggest}
                  onClick={e => {
                    if (e.isTrusted && e.detail <= 1) void handleSuggestPlacement()
                  }}
                >
                  {state.pendingAction === 'suggest_placement' ? t('placementSuggesting') : t('placementSuggest')}
                </button>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="dsh-bsh-placement-suggest"
                  data-placement-action="suggest"
                  disabled={!canSuggest}
                  onClick={() => { void handleSuggestPlacement() }}
                >
                  {state.pendingAction === 'suggest_placement' ? t('placementSuggesting') : t('placementSuggest')}
                </Button>
              )
            )}
          </div>
          {hasAgentRecommendation && (
            <p className="dsh-bsh-placement-note" data-placement-suggested="">
              {proposal.recommendedPlacement?.reason
                ? t('placementSuggestedWithReason', { reason: proposal.recommendedPlacement.reason })
                : t('placementSuggested')}
            </p>
          )}
          <div className="dsh-bsh-placement-list">
            <div className="dsh-bsh-placement-item">
              <label className="dsh-bsh-placement-term" htmlFor={spaceFieldId}>{t('placementSpace')}</label>
              {panel ? (
                <select
                  id={spaceFieldId}
                  data-placement-field="space"
                  value={spaceSelectValue}
                  disabled={submitting}
                  onChange={event => selectSpace(event.target.value === NEW_SPACE_VALUE ? null : event.target.value)}
                >
                  {activePlacement.options.spaces.map(space => (
                    <option key={space.id} value={space.id}>
                      {t('placementExistingSpace', { name: space.name ?? space.id })}
                    </option>
                  ))}
                  <option value={NEW_SPACE_VALUE}>{t('placementNewSpace', { name: newSpaceName })}</option>
                </select>
              ) : (
                <Menu
                  open={spaceMenuOpen}
                  onClose={() => { setSpaceMenuOpen(false) }}
                  portal
                  autoFocus
                  minWidthFromAnchor
                  className="dsh-bsh-select-wrap"
                  anchor={
                    <Button
                      id={spaceFieldId}
                      data-placement-field="space"
                      variant="outline"
                      className="dsh-bsh-select"
                      disabled={submitting}
                      aria-haspopup="menu"
                      aria-expanded={spaceMenuOpen}
                      onClick={() => { setSpaceMenuOpen(prev => !prev); setTabMenuOpen(false) }}
                    >
                      <span className="dsh-bsh-select-label">{spaceLabel}</span>
                      <IconChevronDownOutlineRegular size={12} className="dsh-bsh-chevron" aria-hidden="true" />
                    </Button>
                  }
                >
                  {activePlacement.options.spaces.map(space => (
                    <MenuItemButton
                      key={space.id}
                      current={effectivePlacement.space.mode === 'existing' && effectivePlacement.space.id === space.id}
                      disabled={submitting}
                      onSelect={() => selectSpace(space.id)}
                    >
                      {t('placementExistingSpace', { name: space.name ?? space.id })}
                    </MenuItemButton>
                  ))}
                  <MenuItemButton
                    current={effectivePlacement.space.mode === 'new'}
                    disabled={submitting}
                    onSelect={() => selectSpace(null)}
                  >
                    {t('placementNewSpace', { name: newSpaceName })}
                  </MenuItemButton>
                </Menu>
              )}
            </div>
            <div className="dsh-bsh-placement-item">
              {effectivePlacement.space.mode === 'existing' && effectivePlacement.space.option !== undefined ? (
                <>
                  <label className="dsh-bsh-placement-term" htmlFor={tabFieldId}>{t('placementTab')}</label>
                  {panel ? (
                    <select
                      id={tabFieldId}
                      data-placement-field="tab"
                      value={tabSelectValue}
                      disabled={submitting}
                      onChange={event => selectTab(event.target.value === NEW_TAB_VALUE ? null : event.target.value)}
                    >
                      {effectivePlacement.space.option.tabs.map(tab => (
                        <option key={tab.id} value={tab.id}>
                          {t('placementExistingTab', { name: tab.name ?? tab.id })}
                        </option>
                      ))}
                      <option value={NEW_TAB_VALUE}>{t('placementNewTab', { name: newTabName })}</option>
                    </select>
                  ) : (
                    <Menu
                      open={tabMenuOpen}
                      onClose={() => { setTabMenuOpen(false) }}
                      portal
                      autoFocus
                      minWidthFromAnchor
                      className="dsh-bsh-select-wrap"
                      anchor={
                        <Button
                          id={tabFieldId}
                          data-placement-field="tab"
                          variant="outline"
                          className="dsh-bsh-select"
                          disabled={submitting}
                          aria-haspopup="menu"
                          aria-expanded={tabMenuOpen}
                          onClick={() => { setTabMenuOpen(prev => !prev); setSpaceMenuOpen(false) }}
                        >
                          <span className="dsh-bsh-select-label">{tabLabel}</span>
                          <IconChevronDownOutlineRegular size={12} className="dsh-bsh-chevron" aria-hidden="true" />
                        </Button>
                      }
                    >
                      {effectivePlacement.space.option.tabs.map(tab => (
                        <MenuItemButton
                          key={tab.id}
                          current={effectivePlacement.tab.mode === 'existing' && effectivePlacement.tab.id === tab.id}
                          disabled={submitting}
                          onSelect={() => selectTab(tab.id)}
                        >
                          {t('placementExistingTab', { name: tab.name ?? tab.id })}
                        </MenuItemButton>
                      ))}
                      <MenuItemButton
                        current={effectivePlacement.tab.mode === 'new'}
                        disabled={submitting}
                        onSelect={() => selectTab(null)}
                      >
                        {t('placementNewTab', { name: newTabName })}
                      </MenuItemButton>
                    </Menu>
                  )}
                </>
              ) : (
                <>
                  <span className="dsh-bsh-placement-term">{t('placementTab')}</span>
                  <div className="dsh-bsh-placement-value">{tabLabel}</div>
                </>
              )}
            </div>
            <div className="dsh-bsh-placement-item">
              <span className="dsh-bsh-placement-term">{t('placementPane')}</span>
              <div className="dsh-bsh-placement-value">{t('placementNewPane')}</div>
            </div>
          </div>
          {!activePlacement.appAvailable && (
            <p className="dsh-bsh-placement-note">
              {t('placementAppUnavailable', { surface: activePlacement.surfaceLabel })}
            </p>
          )}
        </div>
      )}

      {!panel && error !== undefined && (
        <p className="dsh-bsh-error" role="alert">{error}</p>
      )}
    </div>
  )

  const title = t(titleKeyForIntent(proposal.intent))
  if (panel) {
    return <InteractionPanel anchor={panel.anchor} trigger={panel.trigger} title={title} bodyLabel={title}
      phase={closing || phase === 'sent' ? 'closing' : expired ? 'expired' : submitting ? 'submitting' : 'ready'}
      closeLabel={t('closeProposal')} allowCloseWhileSubmitting onRequestClose={() => close(true)}
      onAfterClose={() => {
        panel.close()
        if (navigate.current) panel.openSource?.()
      }}
      restoreFocus={() => {
        if (navigate.current) return true
        if (panel.anchor.isConnected && panel.anchor.getClientRects().length) return false
        panel.focusHeading?.()
        return true
      }}
      source={panel.openSource && panel.sourceName
        ? <InteractionSource name={panel.sourceName} workspace={proposal.workspacePath} label={t('openSource')}
            disabled={submitting} onOpen={() => { navigate.current = true; close(true) }} />
        : <div className="diu-source"><bdi title={proposal.workspacePath}>{proposal.workspacePath}</bdi></div>}
      feedback={expired ? t('proposalExpired') : error}
      actions={expired ? <button type="button" onClick={() => close(true)}>{t('closeProposal')}</button> : <>
        <button type="button" className="dsh-bsh-action" disabled={submitting} onClick={e => {
          if (e.isTrusted && e.detail <= 1) void handleCancel()
        }}>{t('cancel')}</button>
        <button type="button" className="dsh-bsh-action" data-primary="" disabled={!canConfirm} onClick={e => {
          if (e.isTrusted && e.detail <= 1) void handleConfirm()
        }}>{submitting && state.pendingAction === 'confirm' ? t('submitting') : t(confirmKeyForIntent(proposal.intent))}</button>
      </>}>
      {fields}
    </InteractionPanel>
  }

  return (
    <div className="dsh-bsh-frame">
      <div className="dsh-bsh-card" data-dsh-byo-service-launch="" role="region" aria-label={title} onKeyDown={onKeyDown}>
        <div className="dsh-bsh-header">
          <h3 className="dsh-bsh-title">{title}</h3>
        </div>
        {fields}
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
            {submitting && state.pendingAction === 'confirm' ? t('submitting') : t(confirmKeyForIntent(proposal.intent))}
          </Button>
        </div>
      </div>
    </div>
  )
}
