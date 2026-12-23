/**
 * Plugin detail settings panel (`plugins.bundle.config`) built with
 * `@miorin/dsh-plugin-knobs-ui` and `@deepseek-ai/dsh-client-ui-primitives`.
 */

import { useEffect, useId, useMemo, useState } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconRefreshOutlineRegular,
  Input,
  Menu,
  SegmentedControl,
  StateDot,
  Switch,
  type MenuEntry,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  KNOBS_INPUT_GROUP_CLASS,
  KNOBS_RESET_BUTTON_CLASS,
  KnobRow,
  KnobsPanel,
  knobsFeedbackKey,
  knobsFeedbackTone,
  useKnobSave,
} from '@miorin/dsh-plugin-knobs-ui'
import {
  DEFAULT_READINESS_WINDOW_MS,
  MAX_READINESS_WINDOW_MS,
  MIN_READINESS_WINDOW_MS,
  PACKAGE_NAME,
  type DecisionMode,
  type HostAvailability,
  type HostStatusItem,
  type RuntimeSettings,
  type SettingsResponse,
} from '../lib/protocol.js'
import { fetchHostsStatus, fetchSettings, saveSettings } from './api.js'
import type { LabelKey, NS } from './locales.js'

export interface SettingsApi {
  readonly fetchSettings: (signal?: AbortSignal) => Promise<SettingsResponse>
  readonly saveSettings: (patch: Partial<RuntimeSettings>) => Promise<SettingsResponse>
  readonly fetchHostsStatus: (signal?: AbortSignal) => Promise<{ readonly hosts: readonly HostStatusItem[] }>
}

const DEFAULT_API: SettingsApi = {
  fetchSettings,
  saveSettings,
  fetchHostsStatus,
}

const EXTRA_STYLES = `
.dsh-bsh-host-control {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}
.dsh-bsh-select-trigger {
  gap: 6px;
  max-width: min(260px, 100%);
  min-width: 0;
}
.dsh-bsh-select-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-bsh-select-chevron {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-bsh-readiness-input {
  width: 128px;
}
.dsh-bsh-readiness-input input {
  font-variant-numeric: tabular-nums;
}
`

const DEFAULT_SETTINGS: RuntimeSettings = {
  decisionMode: 'ask',
  preferredHost: '',
  readinessWindowMs: DEFAULT_READINESS_WINDOW_MS,
  shareWindowContext: false,
}

function availabilityKey(availability: HostAvailability): LabelKey {
  if (availability === 'active') return 'hostActive'
  if (availability === 'ready') return 'hostReady'
  return 'hostUnavailable'
}

export type SettingsPanelProps = PluginConfigViewProps & PropsLocale<typeof NS> & {
  readonly api?: SettingsApi
}

function SettingsPanelBody({ t, api = DEFAULT_API }: Omit<SettingsPanelProps, 'view'>) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [settings, setSettings] = useState<RuntimeSettings>(DEFAULT_SETTINGS)
  const [hosts, setHosts] = useState<readonly HostStatusItem[]>([])
  const [hostMenuOpen, setHostMenuOpen] = useState(false)
  const [refreshingHosts, setRefreshingHosts] = useState(false)
  const [readinessDraft, setReadinessDraft] = useState(String(DEFAULT_READINESS_WINDOW_MS))
  const [readinessError, setReadinessError] = useState<string | undefined>(undefined)

  const modeId = useId()
  const hostId = useId()
  const readinessId = useId()
  const windowContextId = useId()

  useEffect(() => {
    const controller = new AbortController()
    void api.fetchSettings(controller.signal).then(
      response => {
        if (controller.signal.aborted) return
        setSettings(response.settings)
        setHosts(response.hosts)
        setReadinessDraft(String(response.settings.readinessWindowMs))
        setStatus('ready')
      },
      () => {
        if (controller.signal.aborted) return
        setStatus('error')
      },
    )
    return () => { controller.abort() }
  }, [api])

  const persistPatch = async (patch: Partial<RuntimeSettings>): Promise<boolean> => {
    try {
      const updated = await api.saveSettings(patch)
      setSettings(updated.settings)
      setHosts(updated.hosts)
      setReadinessDraft(String(updated.settings.readinessWindowMs))
      return true
    } catch {
      return false
    }
  }

  const saveDecisionMode = useKnobSave<DecisionMode>(next => persistPatch({ decisionMode: next }))
  const savePreferredHost = useKnobSave<string>(next => persistPatch({ preferredHost: next }))
  const saveReadiness = useKnobSave<number>(next => persistPatch({ readinessWindowMs: next }))
  const saveShareWindowContext = useKnobSave<boolean>(next => persistPatch({ shareWindowContext: next }))

  const activeMode = saveDecisionMode.pending ?? settings.decisionMode
  const activeHost = savePreferredHost.pending ?? settings.preferredHost
  const activeShareWindowContext = saveShareWindowContext.pending ?? settings.shareWindowContext
  const canEdit = status === 'ready'
  const sourceStatus = status === 'error' ? 'unavailable' : status

  const modeFeedback = knobsFeedbackKey({
    status: sourceStatus,
    writable: true,
    saving: saveDecisionMode.pending !== undefined,
    failed: saveDecisionMode.failed,
  })
  const hostFeedback = knobsFeedbackKey({
    status: sourceStatus,
    writable: true,
    saving: savePreferredHost.pending !== undefined,
    failed: savePreferredHost.failed,
  })
  const readinessFeedback = knobsFeedbackKey({
    status: sourceStatus,
    writable: true,
    saving: saveReadiness.pending !== undefined,
    failed: saveReadiness.failed,
  })
  const windowContextFeedback = knobsFeedbackKey({
    status: sourceStatus,
    writable: true,
    saving: saveShareWindowContext.pending !== undefined,
    failed: saveShareWindowContext.failed,
  })

  const modeOptions = useMemo<readonly SegmentedControlOption<DecisionMode>[]>(() => [
    { value: 'ask', label: t('decisionModeAsk') },
    { value: 'auto', label: t('decisionModeAuto') },
  ], [t])

  const hostMenuItems = useMemo<MenuEntry[]>(() => {
    const items: MenuEntry[] = [{ id: '', label: t('preferredHostNone') }]
    if (hosts.length > 0) {
      items.push({ type: 'separator', id: 'sep:hosts' })
      for (const host of hosts) {
        const stateText = t(availabilityKey(host.availability))
        items.push({
          id: host.id,
          label: `${host.label} · ${stateText}`,
        })
      }
    }
    return items
  }, [hosts, t])

  const selectedHostItem = hosts.find(item => item.id === activeHost)
  const selectedHostLabel = activeHost === ''
    ? t('preferredHostNone')
    : selectedHostItem !== undefined
      ? `${selectedHostItem.label} · ${t(availabilityKey(selectedHostItem.availability))}`
      : activeHost

  const refreshHosts = async (): Promise<void> => {
    if (refreshingHosts) return
    setRefreshingHosts(true)
    try {
      const response = await api.fetchHostsStatus()
      setHosts(response.hosts)
    } catch {
      // Keep existing host list when refresh fails transiently.
    } finally {
      setRefreshingHosts(false)
    }
  }

  const commitReadiness = (): void => {
    const parsed = Number(readinessDraft.trim())
    if (
      !Number.isSafeInteger(parsed)
      || parsed < MIN_READINESS_WINDOW_MS
      || parsed > MAX_READINESS_WINDOW_MS
    ) {
      setReadinessError(t('readinessInvalid'))
      return
    }
    setReadinessError(undefined)
    if (!canEdit || parsed === settings.readinessWindowMs) return
    void saveReadiness.commit(parsed)
  }

  return (
    <KnobsPanel
      scope={PACKAGE_NAME}
      heading={t('settingsTitle')}
      styles={EXTRA_STYLES}
      data-dsh-byo-service-hosts-settings=""
    >
      <KnobRow
        aria-busy={saveDecisionMode.pending !== undefined || status === 'loading' || undefined}
        wrap="wide"
        title={t('decisionModeLabel')}
        titleFor={`${modeId}-${activeMode}`}
        indicator={(saveDecisionMode.pending !== undefined || status === 'loading') && <StateDot state="ongoing" size={12} />}
        description={t('decisionModeHint')}
        descriptionId={`${modeId}-help`}
        feedback={status === 'error'
          ? { id: `${modeId}-status`, text: t('hostsLoadError'), tone: 'alert' }
          : modeFeedback === undefined
            ? undefined
            : { id: `${modeId}-status`, text: t(modeFeedback), tone: knobsFeedbackTone(modeFeedback) }}
        control={
          <SegmentedControl
            id={modeId}
            label={t('decisionModeLabel')}
            value={activeMode}
            options={modeOptions}
            disabled={!canEdit || saveDecisionMode.pending !== undefined}
            onChange={next => {
              if (!canEdit || next === settings.decisionMode) return
              void saveDecisionMode.commit(next)
            }}
          />
        }
      />

      <KnobRow
        aria-busy={savePreferredHost.pending !== undefined || refreshingHosts || status === 'loading' || undefined}
        title={t('preferredHostLabel')}
        titleFor={hostId}
        indicator={(savePreferredHost.pending !== undefined || refreshingHosts || status === 'loading')
          && <StateDot state="ongoing" size={12} />}
        description={t('preferredHostHint')}
        descriptionId={`${hostId}-help`}
        feedback={hostFeedback === undefined
          ? undefined
          : { id: `${hostId}-status`, text: t(hostFeedback), tone: knobsFeedbackTone(hostFeedback) }}
        control={
          <div className="dsh-bsh-host-control">
            <Menu
              open={hostMenuOpen}
              onClose={() => { setHostMenuOpen(false) }}
              portal
              align="end"
              autoFocus
              selectedId={activeHost}
              items={hostMenuItems}
              onSelect={next => {
                setHostMenuOpen(false)
                if (!canEdit || next === settings.preferredHost) return
                void savePreferredHost.commit(next)
              }}
              anchor={
                <Button
                  id={hostId}
                  variant="outline"
                  size="sm"
                  className="dsh-bsh-select-trigger"
                  disabled={!canEdit}
                  aria-haspopup="menu"
                  aria-expanded={hostMenuOpen}
                  aria-describedby={`${hostId}-help`}
                  onClick={() => { setHostMenuOpen(prev => !prev) }}
                >
                  <span className="dsh-bsh-select-label">{selectedHostLabel}</span>
                  <IconChevronDownOutlineRegular size={12} className="dsh-bsh-select-chevron" aria-hidden="true" />
                </Button>
              }
            />
            <Button
              variant="ghost"
              size="sm"
              disabled={!canEdit || refreshingHosts}
              aria-label={t('refreshHosts')}
              title={t('refreshHosts')}
              icon={<IconRefreshOutlineRegular size={14} />}
              onClick={() => { void refreshHosts() }}
            />
          </div>
        }
      />

      <KnobRow
        aria-busy={saveReadiness.pending !== undefined || status === 'loading' || undefined}
        wrap="wide"
        title={t('readinessLabel')}
        titleFor={readinessId}
        indicator={(saveReadiness.pending !== undefined || status === 'loading') && <StateDot state="ongoing" size={12} />}
        description={t('readinessHint')}
        descriptionId={`${readinessId}-help`}
        feedback={readinessError !== undefined
          ? { id: `${readinessId}-status`, text: readinessError, tone: 'alert' }
          : readinessFeedback === undefined
            ? undefined
            : { id: `${readinessId}-status`, text: t(readinessFeedback), tone: knobsFeedbackTone(readinessFeedback) }}
        control={
          <div className={KNOBS_INPUT_GROUP_CLASS}>
            <Input
              id={readinessId}
              className="dsh-bsh-readiness-input"
              inputMode="numeric"
              placeholder={`${MIN_READINESS_WINDOW_MS}–${MAX_READINESS_WINDOW_MS}`}
              value={readinessDraft}
              disabled={!canEdit || saveReadiness.pending !== undefined}
              aria-describedby={`${readinessId}-help`}
              onChange={event => {
                setReadinessDraft(event.target.value)
                setReadinessError(undefined)
              }}
              onBlur={commitReadiness}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitReadiness()
                }
              }}
            />
            <Button
              variant="outline"
              size="sm"
              className={KNOBS_RESET_BUTTON_CLASS}
              disabled={!canEdit || settings.readinessWindowMs === DEFAULT_READINESS_WINDOW_MS}
              aria-label={t('readinessReset')}
              title={t('readinessReset')}
              icon={<IconRefreshOutlineRegular size={14} />}
              onMouseDown={event => { event.preventDefault() }}
              onClick={() => {
                setReadinessError(undefined)
                setReadinessDraft(String(DEFAULT_READINESS_WINDOW_MS))
                void saveReadiness.commit(DEFAULT_READINESS_WINDOW_MS)
              }}
            />
          </div>
        }
      />

      <KnobRow
        aria-busy={saveShareWindowContext.pending !== undefined || status === 'loading' || undefined}
        title={t('shareWindowContextLabel')}
        onTitleClick={!canEdit || saveShareWindowContext.pending !== undefined
          ? undefined
          : () => { void saveShareWindowContext.commit(!activeShareWindowContext) }}
        indicator={(saveShareWindowContext.pending !== undefined || status === 'loading') && <StateDot state="ongoing" size={12} />}
        description={t('shareWindowContextHint')}
        descriptionId={`${windowContextId}-help`}
        feedback={windowContextFeedback === undefined
          ? undefined
          : { id: `${windowContextId}-status`, text: t(windowContextFeedback), tone: knobsFeedbackTone(windowContextFeedback) }}
        control={
          <Switch
            label={t('shareWindowContextLabel')}
            checked={activeShareWindowContext}
            disabled={!canEdit || saveShareWindowContext.pending !== undefined}
            describedBy={`${windowContextId}-help`}
            onChange={next => {
              if (!canEdit || next === settings.shareWindowContext) return
              void saveShareWindowContext.commit(next)
            }}
          />
        }
      />
    </KnobsPanel>
  )
}

export function SettingsPanel(props: SettingsPanelProps) {
  if (props.view !== 'page') return null
  return <SettingsPanelBody t={props.t} api={props.api} />
}