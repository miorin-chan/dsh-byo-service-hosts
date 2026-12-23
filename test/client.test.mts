import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import TestRenderer, { act } from 'react-test-renderer'
import type { LaunchDecision, LaunchProposal, RuntimeSettings, HostStatusItem } from '../lib/protocol.js'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

/** Capture the module registration the DSH browser module loader would receive. */
let registration: { id: string; factory: (req: (name: string) => unknown) => Record<string, unknown> } | undefined
;(globalThis as Record<string, unknown>).window = {
  __ModuleLoader__: {
    load(entry: { id: string; factory: (req: (name: string) => unknown) => Record<string, unknown> }) {
      registration = entry
    },
  },
}
await import('../client.js')

assert.ok(registration !== undefined)
assert.equal(registration.id, '@miorin/dsh-byo-service-hosts')

const IconStub = (props: Record<string, unknown>) => React.createElement('svg', props)
const primitivesStub = {
  Button: ({ children, icon, ...rest }: Record<string, unknown>) =>
    React.createElement('button', rest, icon as React.ReactNode, children as React.ReactNode),
  Input: React.forwardRef(({ icon, className, ...rest }: Record<string, unknown>, ref) =>
    React.createElement('span', { className }, icon as React.ReactNode, React.createElement('input', { ...rest, ref }))),
  StateDot: (props: Record<string, unknown>) => React.createElement('span', { 'data-state': props.state }),
  Switch: ({ checked, onChange, label, disabled }: {
    checked: boolean
    onChange: (next: boolean) => void
    label: string
    disabled?: boolean
  }) => React.createElement('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked,
    'aria-label': label,
    disabled,
    onClick: () => { if (!disabled) onChange(!checked) },
  }),
  Tag: ({ children, tone }: Record<string, unknown>) =>
    React.createElement('span', { 'data-tag-tone': tone }, children as React.ReactNode),
  SegmentedControl: ({ id, value, options, onChange, disabled }: {
    id: string
    value: string
    options: Array<{ value: string; label: string }>
    onChange: (next: string) => void
    disabled?: boolean
  }) => React.createElement(
    'div',
    { role: 'tablist', id },
    ...options.map(opt => React.createElement(
      'button',
      {
        key: opt.value,
        type: 'button',
        role: 'tab',
        'aria-selected': opt.value === value,
        disabled,
        onClick: () => { if (opt.value !== value) onChange(opt.value) },
      },
      opt.label,
    )),
  ),
  Menu: ({ anchor, items = [], children, onSelect }: {
    anchor: React.ReactNode
    items?: Array<{ id: string; label?: string; type?: string }>
    children?: React.ReactNode
    onSelect: (id: string) => void
  }) => React.createElement(
    'div',
    { 'data-menu': 'true' },
    anchor,
    ...items.filter(item => item.type === undefined).map(item =>
      React.createElement('button', {
        key: item.id,
        type: 'button',
        'data-menu-item': item.id,
        onClick: () => onSelect(item.id),
      }, item.label),
    ),
    children,
  ),
  MenuItemButton: ({ children, icon, disabled, disabledReason, current, onSelect }: {
    children?: React.ReactNode
    icon?: React.ReactNode
    disabled?: boolean
    disabledReason?: string
    current?: boolean
    onSelect: () => void
  }) => React.createElement('button', {
    type: 'button',
    role: 'menuitem',
    'data-menu-item': typeof children === 'string' ? children : undefined,
    disabled,
    'data-disabled-reason': disabledReason,
    'data-current': current === true ? 'true' : undefined,
    onClick: () => { if (!disabled) onSelect() },
  }, icon, children),
  IconAlarmClockOutlineMedium: IconStub,
  IconChevronDownOutlineRegular: IconStub,
  IconRefreshOutlineRegular: IconStub,
  IconShieldOutlineMedium: IconStub,
  IconWindowOutlineMedium: IconStub,
}

const plugin = registration.factory(mod => {
  if (mod === 'react') return React
  if (mod === 'react/jsx-runtime') return jsxRuntime
  if (mod === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
  throw new Error(`unexpected client require(${mod})`)
}) as {
  inject: string[]
  apply: (ctx: unknown) => void
  PendingServiceLaunch: new (
    proposal: LaunchProposal,
    submit: (decision: LaunchDecision) => Promise<{ ok: boolean; error?: string }>,
  ) => { key: string; proposal: LaunchProposal }
  ServiceLaunchComposer: React.FC<{
    matched: unknown
    t: (k: string, vars?: Record<string, string>) => string
    requestPlacementPreview?: (
      request: { proposalId: string; hostId: string; name: string; cwd: string },
      signal?: AbortSignal,
    ) => Promise<unknown>
  }>
  SettingsPanel: React.FC<{ view: string; t: (k: string) => string; api?: unknown }>
}

const tStub = (key: string, vars?: Record<string, string>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key

function sampleProposal(): LaunchProposal {
  return {
    proposalId: 'p-1',
    sessionId: 'sess-1',
    workspacePath: '/tmp/ws',
    intent: 'start',
    recommendedName: 'web',
    recommendedHostId: 'tmux',
    recommendedCommand: 'pnpm dev',
    recommendedCwd: '.',
    candidates: [
      {
        id: 'tmux',
        label: 'tmux',
        launchMode: 'exec',
        formSummary: 'Headless terminal session · exec',
        availability: 'active',
        available: true,
        recommended: true,
      },
      {
        id: 'pm2',
        label: 'PM2',
        launchMode: 'exec',
        formSummary: 'Background daemon · exec',
        availability: 'ready',
        available: true,
        recommended: false,
      },
      {
        id: 'herdr-core',
        label: 'herdr-core',
        launchMode: 'exec',
        formSummary: 'Persistent terminal · exec',
        availability: 'unavailable',
        available: false,
        unavailableReason: '"hc" not found on PATH',
        recommended: false,
      },
    ],
    createdAt: 1000,
  }
}

describe('Client bundle registration, ServiceLaunchComposer, and SettingsPanel', () => {
  test('registers locale, composer chain slot, settings slot, and releases cleanly on dispose', () => {
    assert.deepEqual(plugin.inject, ['locale', 'slots', 'uiSession'])
    const effects: Array<() => void> = []
    const locales = new Map<string, Record<string, unknown>>()
    const registeredSlots = new Map<string, Record<string, unknown>>()
    const ctx = {
      effect(install: () => () => void) {
        const dispose = install()
        effects.push(dispose)
        return dispose
      },
      locale: {
        register(ns: string, dict: Record<string, unknown>) {
          locales.set(ns, dict)
          return () => { locales.delete(ns) }
        },
      },
      uiSession: {
        registerPendingInteraction() {
          return () => () => {}
        },
      },
      slots: {
        inject(_name: string, fn: () => () => void) { return fn() },
        register(opts: Record<string, unknown>) {
          registeredSlots.set(String(opts.name), opts)
          return () => { registeredSlots.delete(String(opts.name)) }
        },
      },
    }

    plugin.apply(ctx)
    assert.ok(locales.has('dsh-byo-service-hosts'))
    assert.equal(Object.keys(locales.get('dsh-byo-service-hosts')!).length, 8)
    assert.ok(registeredSlots.has('conversation.composer'))
    assert.ok(registeredSlots.has('plugins.bundle.config'))

    const select = registeredSlots.get('conversation.composer')!.select as (props: { pendingInteraction: unknown }) => unknown
    const pending = new plugin.PendingServiceLaunch(sampleProposal(), async () => ({ ok: true }))
    assert.equal(select({ pendingInteraction: pending }), pending)
    assert.equal(select({ pendingInteraction: { kind: 'other' } }), null)

    for (const dispose of effects) dispose()
    assert.equal(locales.size, 0)
    assert.equal(registeredSlots.size, 0)
  })

  test('ServiceLaunchComposer pre-fills fields, allows editing host/name/command/cwd, blocks unavailable hosts, and submits confirm & cancel', async () => {
    const submitted: LaunchDecision[] = []
    const pending = new plugin.PendingServiceLaunch(sampleProposal(), async decision => {
      submitted.push(decision)
      return { ok: true }
    })

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(plugin.ServiceLaunchComposer, { matched: pending, t: tStub }),
      )
    })

    // Unavailable host option is disabled and explains itself.
    const menuItems = renderer.root.findAll(node => node.type === 'button' && node.props.role === 'menuitem')
    const herdrCoreItem = menuItems.find(node => String(node.props['data-menu-item']).startsWith('herdr-core'))
    assert.ok(herdrCoreItem)
    assert.equal(herdrCoreItem.props.disabled, true)
    assert.equal(herdrCoreItem.props['data-disabled-reason'], 'hostUnavailableHint')

    // Switch to PM2 and edit name + command + cwd.
    const pm2Item = menuItems.find(node => String(node.props['data-menu-item']).startsWith('PM2'))
    assert.ok(pm2Item)
    const inputs = renderer.root.findAllByType('input')
    assert.equal(inputs.length, 3)
    assert.equal(inputs[0]!.props.value, 'web')
    assert.equal(inputs[1]!.props.value, '.')
    assert.equal(inputs[2]!.props.value, 'pnpm dev')

    await act(async () => {
      pm2Item.props.onClick()
      inputs[0]!.props.onChange({ target: { value: 'api-v2' } })
      inputs[1]!.props.onChange({ target: { value: 'apps/api' } })
      inputs[2]!.props.onChange({ target: { value: 'node index.js' } })
    })

    const launchBtn = renderer.root.find(node => node.type === 'button' && node.props.variant === 'primary')
    await act(async () => {
      launchBtn.props.onClick()
    })

    assert.deepEqual(submitted, [{
      proposalId: 'p-1',
      action: 'confirm',
      name: 'api-v2',
      hostId: 'pm2',
      command: 'node index.js',
      cwd: 'apps/api',
    }])

    // Cancel flow on fresh instance
    const cancelled: LaunchDecision[] = []
    const pending2 = new plugin.PendingServiceLaunch(sampleProposal(), async decision => {
      cancelled.push(decision)
      return { ok: true }
    })
    await act(async () => {
      renderer.update(React.createElement(plugin.ServiceLaunchComposer, { matched: pending2, t: tStub }))
    })
    const cancelBtn = renderer.root.find(node =>
      node.type === 'button' && node.props.variant === 'outline' && node.children.includes('cancel'))
    await act(async () => {
      cancelBtn.props.onClick()
    })
    assert.deepEqual(cancelled, [{ proposalId: 'p-1', action: 'cancel' }])
    await act(async () => { renderer.unmount() })
  })

  test('ServiceLaunchComposer shows inline validation feedback for edited invalid fields', async () => {
    const pending = new plugin.PendingServiceLaunch(sampleProposal(), async () => ({ ok: true }))

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(plugin.ServiceLaunchComposer, { matched: pending, t: tStub }),
      )
    })

    const inputs = renderer.root.findAllByType('input')
    await act(async () => {
      inputs[0]!.props.onChange({ target: { value: 'Bad Name' } })
    })
    assert.ok(renderer.root.findAll(node => node.type === 'p' && node.children.includes('validationName')).length > 0)

    await act(async () => {
      inputs[2]!.props.onChange({ target: { value: '' } })
    })
    assert.ok(renderer.root.findAll(node => node.type === 'p' && node.children.includes('validationCommand')).length > 0)

    const launchBtn = renderer.root.find(node => node.type === 'button' && node.props.variant === 'primary')
    assert.equal(launchBtn.props.disabled, true)
    await act(async () => { renderer.unmount() })
  })

  test('ServiceLaunchComposer shows the herdr-app placement target and refreshes it from the host', async () => {
    const base = sampleProposal()
    const proposal = {
      ...base,
      proposalId: 'p-preview',
      recommendedHostId: 'herdr-core',
      candidates: base.candidates.map(candidate => candidate.id === 'herdr-core'
        ? {
            ...candidate,
            availability: 'active' as const,
            available: true,
            unavailableReason: undefined,
            surfaceLabel: 'herdr-app',
            recommended: true,
          }
        : { ...candidate, recommended: false }),
    }
    const requests: Array<{ proposalId: string; hostId: string; name: string; cwd: string }> = []
    const preview = {
      hostId: 'herdr-core',
      surfaceLabel: 'herdr-app',
      appAvailable: true,
      space: { id: 'sp-ws', name: 'repo', mode: 'existing' as const, folder: '/tmp/ws' },
      tab: { id: 'tab-existing', name: 'repo:web', mode: 'existing' as const },
      pane: { mode: 'new' as const },
      options: {
        spaces: [{
          id: 'sp-ws',
          name: 'repo',
          folder: '/tmp/ws',
          tabs: [{ id: 'tab-existing', name: 'repo:web' }],
        }],
        newSpace: { id: 'dsh-new-space', name: 'ws', folder: '/tmp/ws' },
        newTab: { id: 'dsh-web', name: 'repo:web' },
      },
    }
    const pending = new plugin.PendingServiceLaunch(proposal, async () => ({ ok: true }))
    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(plugin.ServiceLaunchComposer, {
          matched: pending,
          t: tStub,
          requestPlacementPreview: async request => {
            requests.push(request)
            if (requests.length === 1) return preview
            return {
              ...preview,
              appAvailable: false,
              space: { id: 'dsh-other', name: 'other', mode: 'new' as const, folder: '/tmp/other' },
              tab: { id: 'dsh-other-api', name: 'other:api', mode: 'new' as const },
              options: {
                spaces: [],
                newSpace: { id: 'dsh-other', name: 'other', folder: '/tmp/other' },
                newTab: { id: 'dsh-other-api', name: 'other:api' },
              },
            }
          },
        }),
      )
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)) })
    const rendered = JSON.stringify(renderer.toJSON()).replaceAll('\\"', '"')
    assert.match(rendered, /placementTitle:\{"surface":"herdr-app"\}/)
    assert.match(rendered, /placementExistingSpace:\{"name":"repo"\}/)
    assert.match(rendered, /placementExistingTab:\{"name":"repo:web"\}/)
    assert.match(rendered, /placementNewPane/)
    assert.deepEqual(requests[0], {
      proposalId: 'p-preview',
      hostId: 'herdr-core',
      name: 'web',
      cwd: '.',
    })

    const inputs = renderer.root.findAllByType('input')
    await act(async () => {
      inputs[1]!.props.onChange({ target: { value: 'apps/web' } })
      inputs[0]!.props.onChange({ target: { value: 'api' } })
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)) })
    assert.deepEqual(requests.at(-1), {
      proposalId: 'p-preview',
      hostId: 'herdr-core',
      name: 'api',
      cwd: 'apps/web',
    })
    const refreshed = JSON.stringify(renderer.toJSON()).replaceAll('\\"', '"')
    assert.match(refreshed, /placementNewSpace:\{"name":"other"\}/)
    assert.match(refreshed, /placementNewTab:\{"name":"other:api"\}/)
    assert.match(refreshed, /placementAppUnavailable:\{"surface":"herdr-app"\}/)
    await act(async () => { renderer.unmount() })
  })

  test('ServiceLaunchComposer lets the user choose the target space and tab and submits that placement', async () => {
    const base = sampleProposal()
    const proposal = {
      ...base,
      proposalId: 'p-place',
      recommendedHostId: 'herdr-core',
      candidates: base.candidates.map(candidate => candidate.id === 'herdr-core'
        ? {
            ...candidate,
            availability: 'active' as const,
            available: true,
            unavailableReason: undefined,
            surfaceLabel: 'herdr-app',
            recommended: true,
          }
        : { ...candidate, recommended: false }),
    }
    const preview = {
      hostId: 'herdr-core',
      surfaceLabel: 'herdr-app',
      appAvailable: true,
      space: { id: 'sp-ws', name: 'repo', mode: 'existing' as const, folder: '/tmp/ws' },
      tab: { id: 'tab-main', name: 'repo:web', mode: 'existing' as const },
      pane: { mode: 'new' as const },
      options: {
        spaces: [
          {
            id: 'sp-ws',
            name: 'repo',
            folder: '/tmp/ws',
            tabs: [{ id: 'tab-main', name: 'repo:web' }, { id: 'tab-logs', name: 'logs' }],
          },
          {
            id: 'sp-other',
            name: 'other',
            folder: '/tmp/other',
            tabs: [{ id: 'tab-other', name: 'other:api' }],
          },
        ],
        newSpace: { id: 'dsh-new-space', name: 'ws', folder: '/tmp/ws' },
        newTab: { id: 'tab-new', name: 'repo:api' },
      },
    }
    const submitted: LaunchDecision[] = []
    const pending = new plugin.PendingServiceLaunch(proposal, async decision => {
      submitted.push(decision)
      return { ok: true }
    })
    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(plugin.ServiceLaunchComposer, {
          matched: pending,
          t: tStub,
          requestPlacementPreview: async () => preview,
        }),
      )
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)) })
    const findItem = (label: string) => renderer.root.find(node =>
      node.type === 'button'
      && node.props.role === 'menuitem'
      && String(node.props['data-menu-item']) === label)
    await act(async () => { findItem('placementExistingTab:{"name":"logs"}').props.onClick() })
    await act(async () => { findItem('placementExistingSpace:{"name":"other"}').props.onClick() })
    await act(async () => { findItem('placementExistingTab:{"name":"other:api"}').props.onClick() })

    const launchBtn = renderer.root.find(node => node.type === 'button' && node.props.variant === 'primary')
    await act(async () => { launchBtn.props.onClick() })
    assert.deepEqual(submitted, [{
      proposalId: 'p-place',
      action: 'confirm',
      name: 'web',
      hostId: 'herdr-core',
      command: 'pnpm dev',
      cwd: '.',
      placement: {
        spaceMode: 'existing',
        spaceId: 'sp-other',
        tabMode: 'existing',
        tabId: 'tab-other',
      },
    }])
    await act(async () => { renderer.unmount() })

    // Clicking "Ask agent to suggest" submits edited draft without placement.
    const suggestSubmitted: LaunchDecision[] = []
    const suggestPending = new plugin.PendingServiceLaunch(proposal, async decision => {
      suggestSubmitted.push(decision)
      return { ok: true }
    })
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(plugin.ServiceLaunchComposer, {
          matched: suggestPending,
          t: tStub,
          requestPlacementPreview: async () => preview,
        }),
      )
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)) })
    const suggestInputs = renderer.root.findAllByType('input')
    await act(async () => {
      suggestInputs[0]!.props.onChange({ target: { value: 'api' } })
      suggestInputs[1]!.props.onChange({ target: { value: 'apps/api' } })
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)) })
    const suggestBtn = renderer.root.find(node => node.type === 'button' && node.props['data-placement-action'] === 'suggest')
    await act(async () => { suggestBtn.props.onClick() })
    assert.deepEqual(suggestSubmitted, [{
      proposalId: 'p-place',
      action: 'suggest_placement',
      name: 'api',
      hostId: 'herdr-core',
      command: 'pnpm dev',
      cwd: 'apps/api',
    }])
    await act(async () => { renderer.unmount() })

    // Pre-selects agent recommendedPlacement, shows reason, hides suggest button, and confirms with it.
    const recommendedSubmitted: LaunchDecision[] = []
    const recommendedPending = new plugin.PendingServiceLaunch(
      {
        ...proposal,
        proposalId: 'p-rec',
        recommendedPlacement: { space: 'sp-other', tab: 'tab-other', reason: 'Matches dev logs' },
      },
      async decision => {
        recommendedSubmitted.push(decision)
        return { ok: true }
      },
    )
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(plugin.ServiceLaunchComposer, {
          matched: recommendedPending,
          t: tStub,
          requestPlacementPreview: async () => preview,
        }),
      )
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)) })
    const recRendered = JSON.stringify(renderer.toJSON()).replaceAll('\\"', '"')
    assert.match(recRendered, /placementSuggestedWithReason:\{"reason":"Matches dev logs"\}/)
    assert.equal(
      renderer.root.findAll(node => node.type === 'button' && node.props['data-placement-action'] === 'suggest').length,
      0,
    )
    const recLaunchBtn = renderer.root.find(node => node.type === 'button' && node.props.variant === 'primary')
    await act(async () => { recLaunchBtn.props.onClick() })
    assert.deepEqual(recommendedSubmitted[0]?.action === 'confirm' ? recommendedSubmitted[0].placement : undefined, {
      spaceMode: 'existing',
      spaceId: 'sp-other',
      tabMode: 'existing',
      tabId: 'tab-other',
    })
    await act(async () => { renderer.unmount() })
  })

  test('SettingsPanel returns null for card view and loads/persists settings in page view', async () => {
    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(plugin.SettingsPanel, { view: 'card', t: tStub }))
    })
    assert.equal(renderer.toJSON(), null)
    await act(async () => { renderer.unmount() })

    let current: RuntimeSettings = {
      decisionMode: 'ask',
      preferredHost: '',
      readinessWindowMs: 4000,
    }
    const hosts: HostStatusItem[] = [{
      id: 'tmux',
      label: 'tmux',
      launchMode: 'exec',
      formSummary: 'Headless terminal session · exec',
      availability: 'active',
      available: true,
    }]
    const patches: Array<Partial<RuntimeSettings>> = []
    const api = {
      async fetchSettings() { return { settings: current, hosts } },
      async saveSettings(patch: Partial<RuntimeSettings>) {
        patches.push(patch)
        current = { ...current, ...patch }
        return { settings: current, hosts }
      },
      async fetchHostsStatus() { return { hosts } },
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(plugin.SettingsPanel, { view: 'page', t: tStub, api }))
    })

    const autoTab = renderer.root.find(node => node.type === 'button' && node.props.role === 'tab' && node.children.includes('decisionModeAuto'))
    await act(async () => {
      autoTab.props.onClick()
    })
    assert.deepEqual(patches[0], { decisionMode: 'auto' })

    const tmuxMenuItem = renderer.root.find(node => node.type === 'button' && node.props['data-menu-item'] === 'tmux')
    await act(async () => {
      tmuxMenuItem.props.onClick()
    })
    assert.deepEqual(patches[1], { preferredHost: 'tmux' })

    const readinessInput = renderer.root.findByType('input')
    await act(async () => {
      readinessInput.props.onChange({ target: { value: '2500' } })
    })
    await act(async () => {
      readinessInput.props.onBlur()
    })
    assert.deepEqual(patches[2], { readinessWindowMs: 2500 })

    await act(async () => { renderer.unmount() })
  })

  test('optionally publishes pending launch proposals to sidebarActivityHub and opens session on activate', () => {
    const prevES = (globalThis as Record<string, unknown>).EventSource
    let esListener: ((ev: { data: string }) => void) | undefined
    class MockEventSource {
      addEventListener(type: string, cb: (ev: { data: string }) => void) {
        if (type === 'message') esListener = cb
      }
      removeEventListener() {}
      close() {}
    }
    ;(globalThis as Record<string, unknown>).EventSource = MockEventSource
    try {
      const effects: Array<() => void> = []
      const hubEffects: Array<() => void> = []
      const registered = new Map<string, Record<string, unknown>>()
      const opened: string[] = []
      let injectCb: ((scope: unknown) => void) | undefined

      plugin.apply({
        effect(install: () => () => void) { effects.push(install()) },
        inject(names: string[], cb: (scope: unknown) => void) {
          assert.deepEqual(names, ['sidebarActivityHub'])
          injectCb = cb
        },
        get(name: string) {
          if (name === 'sessions') {
            return { list: { getSnapshot: () => ({ byId: { 'sess-1': { displayTitle: 'Web Preview' } } }), subscribe: () => () => {} } }
          }
          if (name === 'uiWorkspace') return { openSession: (id: string) => { opened.push(id) } }
          return undefined
        },
        locale: {
          register: () => () => {},
          bind: () => (k: string) => k === 'hubKindTag' ? '服务' : k === 'hubMetaWaiting' ? '待确认' : k,
          subscribe: () => () => {},
        },
        slots: { inject: (_n: string, install: () => () => void) => install(), register: () => () => {} },
        uiSession: { registerPendingInteraction: () => () => () => {} },
      })

      assert.ok(injectCb)
      const hubApi = {
        version: 1,
        surface: { getSnapshot: () => ({ wide: true, popoverOpen: false, listVisible: true }), subscribe: () => () => {} },
        registerSource(src: Record<string, unknown>) {
          registered.set(String(src.id), src)
          return () => { registered.delete(String(src.id)) }
        },
      }
      injectCb({
        get: (name: string) => name === 'sidebarActivityHub' ? hubApi : undefined,
        effect(install: () => () => void) { hubEffects.push(install()) },
      })

      esListener?.({ data: JSON.stringify({ proposals: [sampleProposal()] }) })
      const src = registered.get('dsh-byo-service-hosts') as {
        items: { getSnapshot: () => Array<Record<string, unknown>> }
        onActivate: (id: string, ctx: { closePopover: () => void }) => void
      }
      assert.ok(src)
      const items = src.items.getSnapshot()
      assert.equal(items.length, 1)
      assert.equal(items[0].kindLabel, '服务')
      assert.equal(items[0].subtitle, 'Web Preview')
      assert.equal(items[0].urgency, 'attention')

      let closed = 0
      src.onActivate('p-1', { closePopover: () => { closed += 1 } })
      assert.deepEqual(opened, ['sess-1'])
      assert.equal(closed, 1)

      for (const dispose of hubEffects.reverse()) dispose()
      assert.equal(registered.size, 0)
      for (const dispose of effects.reverse()) dispose()
    } finally {
      ;(globalThis as Record<string, unknown>).EventSource = prevES
    }
  })
})
