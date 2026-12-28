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
  useKnobField,
  useKnobNumberDraft,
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
.dsh-bsh-select-trigger.dsh-bsh-select-trigger {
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
.dsh-bsh-readiness-input.dsh-bsh-readiness-input {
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

  const modeId = useId()
  const hostId = useId()
  const readinessId = useId()

  useEffect(() => {
    const controller = new AbortController()
    void api.fetchSettings(controller.signal).then(
      response => {
        if (controller.signal.aborted) return
        setSettings(response.settings)
        setHosts(response.hosts)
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
      return true
    } catch {
      return false
    }
  }

  const canEdit = status === 'ready'
  const sourceStatus = status === 'error' ? 'unavailable' : status

  const modeField = useKnobField<DecisionMode>({
    value: settings.decisionMode,
    status: sourceStatus,
    writable: true,
    save: next => persistPatch({ decisionMode: next }),
  })
  const hostField = useKnobField<string>({
    value: settings.preferredHost,
    status: sourceStatus,
    writable: true,
    save: next => persistPatch({ preferredHost: next }),
  })
  const readinessField = useKnobField<number>({
    value: settings.readinessWindowMs,
    status: sourceStatus,
    writable: true,
    save: next => persistPatch({ readinessWindowMs: next }),
  })
  const readinessNumber = useKnobNumberDraft({
    value: settings.readinessWindowMs,
    defaultValue: DEFAULT_READINESS_WINDOW_MS,
    canEdit: canEdit && !readinessField.disabled,
    parse: raw => {
      const trimmed = raw.trim()
      if (trimmed === '') return undefined
      const n = Number(trimmed)
      return Number.isSafeInteger(n) && n >= MIN_READINESS_WINDOW_MS && n <= MAX_READINESS_WINDOW_MS
        ? n
        : undefined
    },
    onCommitValue: next => {
      void readinessField.commit(next)
    },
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

  const selectedHostItem = hosts.find(item => item.id === hostField.value)
  const selectedHostLabel = hostField.value === ''
    ? t('preferredHostNone')
    : selectedHostItem !== undefined
      ? `${selectedHostItem.label} · ${t(availabilityKey(selectedHostItem.availability))}`
      : hostField.value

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

  return (
    <KnobsPanel
      scope={PACKAGE_NAME}
      heading={t('settingsTitle')}
      styles={EXTRA_STYLES}
      data-dsh-byo-service-hosts-settings=""
    >
      <KnobRow
        aria-busy={modeField.busy || undefined}
        wrap="wide"
        title={t('decisionModeLabel')}
        titleFor={`${modeId}-${modeField.value}`}
        indicator={modeField.busy && <StateDot state="ongoing" size={12} />}
        description={t('decisionModeHint')}
        descriptionId={`${modeId}-help`}
        feedback={status === 'error'
          ? { id: `${modeId}-status`, text: t('hostsLoadError'), tone: 'alert' }
          : modeField.rowFeedback(t, `${modeId}-status`)}
        control={
          <SegmentedControl
            id={modeId}
            label={t('decisionModeLabel')}
            value={modeField.value}
            options={modeOptions}
            disabled={modeField.disabled}
            onChange={next => {
              void modeField.commit(next)
            }}
          />
        }
      />

      <KnobRow
        aria-busy={hostField.busy || refreshingHosts || undefined}
        title={t('preferredHostLabel')}
        titleFor={hostId}
        indicator={(hostField.busy || refreshingHosts)
          && <StateDot state="ongoing" size={12} />}
        description={t('preferredHostHint')}
        descriptionId={`${hostId}-help`}
        feedback={hostField.rowFeedback(t, `${hostId}-status`)}
        control={
          <div className="dsh-bsh-host-control">
            <Menu
              open={hostMenuOpen}
              onClose={() => { setHostMenuOpen(false) }}
              portal
              align="end"
              autoFocus
              selectedId={hostField.value}
              items={hostMenuItems}
              onSelect={next => {
                setHostMenuOpen(false)
                void hostField.commit(next)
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
        aria-busy={readinessField.busy || undefined}
        wrap="wide"
        title={t('readinessLabel')}
        titleFor={readinessId}
        indicator={readinessField.busy && <StateDot state="ongoing" size={12} />}
        description={t('readinessHint')}
        descriptionId={`${readinessId}-help`}
        feedback={readinessNumber.invalid
          ? { id: `${readinessId}-status`, text: t('readinessInvalid'), tone: 'alert' }
          : readinessField.rowFeedback(t, `${readinessId}-status`)}
        control={
          <div className={KNOBS_INPUT_GROUP_CLASS}>
            <Input
              {...readinessNumber.fieldProps}
              id={readinessId}
              className="dsh-bsh-readiness-input"
              inputMode="numeric"
              placeholder={`${MIN_READINESS_WINDOW_MS}–${MAX_READINESS_WINDOW_MS}`}
              disabled={readinessField.disabled}
              aria-invalid={readinessNumber.invalid || undefined}
              aria-describedby={`${readinessId}-help`}
            />
            <Button
              variant="outline"
              size="sm"
              className={KNOBS_RESET_BUTTON_CLASS}
              disabled={!canEdit || readinessField.pending !== undefined || !readinessNumber.canReset}
              aria-label={t('readinessReset')}
              title={t('readinessReset')}
              icon={<IconRefreshOutlineRegular size={14} />}
              onMouseDown={event => { event.preventDefault() }}
              onPointerDown={readinessNumber.preventBlurOnPointerDown}
              onClick={readinessNumber.resetToDefault}
            />
          </div>
        }
      />
    </KnobsPanel>
  )
}

export function SettingsPanel(props: SettingsPanelProps) {
  if (props.view !== 'page') return null
  return <SettingsPanelBody t={props.t} api={props.api} />
}