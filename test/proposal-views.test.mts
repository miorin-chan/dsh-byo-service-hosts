import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import { act, createElement as h, Fragment } from 'react'
import * as jsx from 'react/jsx-runtime'
import * as React from 'react'

const { window } = new JSDOM('<body/>', { url: 'https://example.invalid/', pretendToBeVisual: true })
const { document } = window
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true })
window.ResizeObserver = class { observe() {} disconnect() {} }
window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
window.HTMLDialogElement.prototype.close = function () { this.open = false }
window.HTMLElement.prototype.getClientRects = () => [{}]
Object.defineProperties(document.documentElement, { clientWidth: { value: 320 }, clientHeight: { value: 540 } })
const { createRoot } = await import('react-dom/client')
const { createPortal } = await import('react-dom')
const Portal = ({ children }) => createPortal(children, document.body)
const el = s => document.querySelector(s)
const click = selector => act(async () => el(selector).click())
const escape = () => act(async () => {
  el('dialog').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
})
const edit = (selector, value) => act(async () => {
  const input = el(selector)
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value)
  input.dispatchEvent(new window.Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
})

// jsdom cannot generate trusted input. Exercise the real handler separately from synthetic DOM clicks.
const handlers = new Map()
const runtime = { ...jsx, jsx(type, props, key) {
  if (type === 'button' && typeof props.children === 'string') handlers.set(props.children, props.onClick)
  return jsx.jsx(type, props, key)
} }
const primitives = {
  Input: ({ className, ...props }) => h('input', props),
  Button: ({ children, ...props }) => h('button', props, children),
  Menu: ({ anchor }) => anchor, MenuItemButton: () => null, StateDot: () => null, IconChevronDownOutlineRegular: () => null,
}
let plugin
window.__ModuleLoader__ = { load({ factory }) {
  plugin = factory(id => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return runtime
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw Error(`Unexpected dependency ${id}`)
  })
} }
await import('../client.js')

function proposal(id, intent = 'start') {
  return { proposalId: id, sessionId: `session-${id}`, workspacePath: `/work/${id}`, intent,
    recommendedName: 'web', recommendedCwd: '.', recommendedCommand: `npm run ${id}`, recommendedHostId: 'tmux', createdAt: 1,
    candidates: [
      { id: 'tmux', label: 'tmux', available: true, availability: 'active' },
      { id: 'custom', label: 'Local', available: true, availability: 'ready', surfaceLabel: 'herdr-app' },
      { id: 'disabled', label: 'Disabled', available: false, availability: 'unavailable' },
    ] }
}
const a = proposal('a'), b = proposal('b', 'restart')
async function fixture(t, failed = false) {
  document.body.innerHTML = '<input id="draft" value="未发送"><button id="row"></button><div id="root"></div>'
  const draft = el('#draft')
  draft.focus(); draft.setSelectionRange(0, 2)
  const root = createRoot(el('#root'))
  const pending = new Map(), disposers = [], decisions = [], previews = [], navigation = []
  let source, composer, labels, stream, stop, attach
  const response = { send: () => Response.json({ ok: true }) }
  const previous = globalThis.fetch, originalES = globalThis.EventSource
  globalThis.EventSource = class extends EventTarget { constructor() { super(); stream = this } close() { this.closed = true } }
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body)
    if (url.endsWith('/placement/preview')) {
      previews.push(body)
      return Response.json({ preview: {
        hostId: body.hostId, surfaceLabel: 'herdr-app', appAvailable: true,
        space: { id: 'sp-studio', name: 'Studio', mode: 'existing', folder: body.cwd },
        tab: { id: 'tab-service', name: body.name, mode: 'new' },
        pane: { mode: 'new' },
        options: {
          spaces: [
            { id: 'sp-studio', name: 'Studio', folder: '/work/a', tabs: [{ id: 'tab-existing', name: 'Existing' }] },
            { id: 'sp-other', name: 'Other', folder: '/work/b', tabs: [{ id: 'tab-other', name: 'Other tab' }] },
          ],
          newSpace: { id: 'dsh-new', name: 'a', folder: '/work/a' },
          newTab: { id: 'tab-service', name: body.name },
        },
      } })
    }
    assert.ok(url.endsWith('/proposals/decide'))
    decisions.push(body)
    return response.send()
  }
  const translate = (k, vars) => labels[k].replace(/\{(\w+)\}/g, (_, key) => vars[key])
  const hub = { version: 1, surface: {}, registerSource(s) {
    if (failed) throw Error('offline')
    source = s
    return () => { source = undefined }
  } }
  const overlay = { closePopover() { navigation.push('close') }, focusHeading() {} }
  plugin.apply({
    effect: install => disposers.push(install()), get: name => name === 'uiWorkspace' ? { openSession: id => navigation.push(id) } : undefined,
    inject: (_, fn) => { attach = () => fn({ get: () => hub, effect: install => { stop = install() } }) },
    locale: { register(_, dict) { labels = dict.zh; return () => {} }, bind: () => translate },
    slots: { inject: (_, fn) => fn(), register(meta, component) { if (meta.name === 'conversation.composer') composer = component; return () => {} } },
    uiSession: { registerPendingInteraction: () => p => { pending.set(p.sessionId, p); return () => pending.delete(p.sessionId) } },
  })
  const render = () => {
    const matched = pending.get('session-a')
    root.render(h(Fragment, null, matched && h(composer, { matched, t: translate, useDocumentPortal: () => Portal }),
      source && h(source.renderOverlay, overlay)))
  }
  const emit = (...proposals) => act(async () => {
    stream.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ proposals }) }))
    render()
  })
  t.after(async () => {
    await act(async () => { root.unmount(); stop?.(); for (const dispose of disposers.reverse()) dispose() })
    globalThis.fetch = previous; globalThis.EventSource = originalES
    assert.ok(stream.closed); assert.equal(pending.size, 0)
  })
  attach(); await emit(a, b)
  return { emit, decisions, response, previews, navigation, pending, draft, get source() { return source },
    disconnect: () => act(async () => { stop(); stop = undefined; render() }),
    connect: () => act(async () => { attach(); render() }),
    open: id => act(async () => source.onActivate(id, { ...overlay, rowElement: el('#row'), event: { detail: 0, clientX: 0, clientY: 0 } })),
  }
}
const name = 'dialog input', cwd = 'dialog .dsh-bsh-field:nth-child(3) input', command = 'dialog textarea'
const trusted = { isTrusted: true, detail: 1 }

test('drawer and hub share the edited proposal, including custom host preview, without stealing the editor', async t => {
  const f = await fixture(t)
  assert.equal(document.activeElement, f.draft)
  assert.equal(el('.diu-notice button').dataset.diuDrawer, 'warn')
  assert.deepEqual(f.source.items.getSnapshot().map(i => [i.id, i.tone, i.ariaHasPopup]), [['a','warn','dialog'],['b','warn','dialog']])
  await click('.diu-notice button')
  assert.equal(el('dialog').dataset.drawer, 'warn'); assert.equal(document.activeElement.tagName, 'H2')
  assert.ok(el('option[value=disabled]').disabled)
  await edit(name, 'Bad name'); assert.ok(el('[data-primary]').disabled)
  await edit(name, 'preview'); await edit(cwd, 'docs'); await edit(command, 'npm run docs -- --port 8800'); await edit('select', 'custom')
  await act(async () => delay(145))
  assert.deepEqual(f.previews.at(-1), { proposalId: 'a', hostId: 'custom', name: 'preview', cwd: 'docs' })
  assert.match(el('.dsh-bsh-placement').textContent, /Studio/)
  await escape(); await f.emit(a, b); await f.open('a')
  const [edited, untouched] = f.source.items.getSnapshot()
  assert.match(edited.title, /preview/); assert.match(edited.meta, /custom/); assert.match(untouched.title, /web/)
  assert.ok(f.source.keepMounted.getSnapshot()); assert.equal(el('dialog').dataset.drawer, undefined)
  assert.equal(el(command).value, 'npm run docs -- --port 8800'); assert.equal(el('select').value, 'custom')
  await click('dialog'); assert.equal(f.source.keepMounted.getSnapshot(), false)
  await f.open('b'); assert.equal(el(name).value, 'web'); assert.equal(el(command).value, 'npm run b')
  assert.equal(el('h2').textContent, '重启服务'); assert.deepEqual(f.navigation, [])
  await click('.diu-source button'); assert.deepEqual(f.navigation, ['close', 'session-b'])
  assert.deepEqual(f.decisions, []); assert.equal(f.draft.selectionEnd, 2)
})

test('drawer placement selects let the user pick another space and an existing tab', async t => {
  const f = await fixture(t)
  await f.open('a')
  await edit('select', 'custom')
  await act(async () => delay(145))
  assert.match(el('.dsh-bsh-placement').textContent, /Studio/)
  await edit('select[data-placement-field="space"]', 'sp-other')
  await edit('select[data-placement-field="tab"]', 'tab-other')
  await act(async () => handlers.get('启动')(trusted))
  assert.deepEqual(f.decisions, [{
    proposalId: 'a',
    action: 'confirm',
    name: 'web',
    hostId: 'custom',
    command: 'npm run a',
    cwd: '.',
    placement: { spaceMode: 'existing', spaceId: 'sp-other', tabMode: 'existing', tabId: 'tab-other' },
  }])
})

test('drawer suggest button submits suggest_placement only on trusted click', async t => {
  const f = await fixture(t)
  await f.open('a')
  await edit('select', 'custom')
  await act(async () => delay(145))
  await click('[data-placement-action="suggest"]')
  assert.deepEqual(f.decisions, [])
  await edit(name, 'api')
  await edit(cwd, 'apps/api')
  await act(async () => delay(145))
  await act(async () => handlers.get('让智能体推荐')(trusted))
  assert.deepEqual(f.decisions, [{
    proposalId: 'a',
    action: 'suggest_placement',
    name: 'api',
    hostId: 'custom',
    command: 'npm run a',
    cwd: 'apps/api',
  }])
})

test('trusted decisions target the selected proposal only, failed edits retry and concurrent submissions lock both views', async t => {
  const f = await fixture(t)
  await f.open('a'); await edit(name, 'app'); await edit('select', 'custom'); await edit(command, 'cmd'); await edit(cwd, 'src')
  await act(async () => delay(145))
  await click('[data-primary]'); assert.deepEqual(f.decisions, [])
  f.response.send = () => Response.json({ ok: false, error: 'retry me' })
  await act(async () => handlers.get('启动')(trusted))
  assert.match(el('dialog [role=alert]').textContent, /retry me/)
  const gate = Promise.withResolvers()
  f.response.send = () => gate.promise
  const start = handlers.get('启动')
  await act(async () => { start(trusted); start(trusted) })
  assert.equal(f.decisions.length, 2)
  assert.deepEqual(f.decisions[1], {
    proposalId: 'a', action: 'confirm', name: 'app', hostId: 'custom', command: 'cmd', cwd: 'src',
    placement: { spaceMode: 'existing', spaceId: 'sp-studio', tabMode: 'new', tabId: 'tab-service' },
  })
  await escape(); await click('.diu-notice button'); assert.ok(el('[data-primary]').disabled)
  await act(async () => gate.resolve(Response.json({ ok: true })))
  assert.equal(el('dialog'), null)
  await f.emit(b); await f.open('b'); await act(async () => handlers.get('取消')(trusted))
  assert.deepEqual(f.decisions.at(-1), { proposalId: 'b', action: 'cancel' })
})

test('withdrawal invalidates the old form and callbacks, even if a new proposal has the same service name', async t => {
  const f = await fixture(t)
  await f.open('b'); const obsolete = handlers.get('重启')
  await f.emit(a, proposal('c', 'replace'))
  assert.match(el('dialog [role=alert]').textContent, /撤回/); assert.equal(el('[data-primary]'), null)
  await act(async () => obsolete(trusted)); await escape(); await f.open('b'); assert.equal(el('dialog'), null)
  await f.open('c'); assert.equal(el('h2').textContent, '替换服务'); assert.deepEqual(f.decisions, [])
})

test('hub disable restores the standalone card with the same draft and reconnect preserves it', async t => {
  const f = await fixture(t)
  await click('.diu-notice button'); await edit(name, 'saved'); await edit(command, 'one\ntwo'); await f.disconnect()
  assert.equal(el('dialog'), null); assert.equal(el('.dsh-bsh-card input').value, 'saved')
  assert.equal(el('.dsh-bsh-card textarea').value, 'one\ntwo')
  await f.connect(); await f.open('a'); assert.equal(el(name).value, 'saved'); assert.deepEqual(f.decisions, [])
})

test('failed registration leaves the standalone editor available', async t => {
  const f = await fixture(t, true)
  assert.ok(el('.dsh-bsh-card')); assert.equal(el('.diu-notice'), null); assert.deepEqual(f.decisions, [])
})

test('without an available host, submission stays blocked even through a stale action or keyboard event', async t => {
  const f = await fixture(t)
  await f.emit({ ...proposal('c'), candidates: [a.candidates[2]] })
  await f.open('c')
  assert.ok(el('option[value=disabled]').disabled); assert.ok(el('[data-primary]').disabled)
  assert.match(el('dialog [role=alert]').textContent, /可用/)
  await act(async () => {
    handlers.get('启动')(trusted)
    el(name).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    el(name).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }))
  })
  assert.ok(el('dialog')); assert.deepEqual(f.decisions, [])
})

test('SSE settlement before the HTTP response closes the right panel and never reopens the old request', async t => {
  const f = await fixture(t)
  const gate = Promise.withResolvers()
  f.response.send = () => gate.promise
  await f.open('b'); const restart = handlers.get('重启')
  await act(async () => restart(trusted))
  await f.emit(a); assert.equal(el('dialog'), null); assert.equal(f.source.keepMounted.getSnapshot(), false)
  await f.open('a')
  await act(async () => { restart(trusted); gate.resolve(Response.json({ ok: true })) })
  assert.equal(el(command).value, 'npm run a'); assert.equal(f.decisions.length, 1)
  assert.equal(f.decisions[0].proposalId, 'b')
})
