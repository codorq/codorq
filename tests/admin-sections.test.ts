import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'

// The web sources are compiled with the classic JSX runtime, so the components resolve React from
// the global scope, exactly as tests/web-cockpit-ui.test.ts arranges it.
;(globalThis as unknown as { React: typeof React }).React = React
import { AdminTab } from '../web/src/AdminTab.js'
import { ADMIN_SECTIONS, adminSectionFromRoute, adminSectionHash, withAdminSectionCrumb } from '../web/src/admin/adminSections.js'
import { ContextLifecycleCycles, ContextPolicyForm, ContextPolicyPanel, describeLifecycleOutcome, draftFromPolicy, type ContextPolicyDraft, type ContextPolicyValues, type ContextPolicyView } from '../web/src/admin/ContextPolicyPanel.js'
import { FamilyAvailabilityPanel } from '../web/src/admin/FamilyAvailabilityPanel.js'

// Task fc417fc7: Admin is a set of focused sections with stable links instead of one long page.

test('Settings registry preserves every legacy page and maps it to its focused category', () => {
  assert.equal(adminSectionHash('context-policy'), 'admin/policies/context-policy')
  assert.equal(adminSectionFromRoute('namespaces'), 'namespaces')
  assert.equal(adminSectionFromRoute('system/namespaces'), 'namespaces')
  assert.equal(adminSectionFromRoute('workspaces/groups'), 'groups')
  assert.equal(adminSectionFromRoute('unknown'), 'overview')
  for (const page of ADMIN_SECTIONS) assert.equal(adminSectionFromRoute(adminSectionHash(page.id).replace(/^admin\/?/, '')), page.id)
  assert.deepEqual(withAdminSectionCrumb([], 'context-policy'), [{ label: 'Settings', hash: 'admin' }, { label: 'Policies', hash: 'admin/policies/context-policy' }, { label: 'Context' }])
})
const renderAdmin = (route: string) => renderToStaticMarkup(React.createElement(AdminTab, { namespace: 'work', availableNamespaces: ['work'], route }))
test('Settings offers four categories and only current category pages while retaining every draft panel', () => {
  const doc = new JSDOM(renderAdmin('runtime')).window.document
  assert.equal(doc.querySelectorAll('.admin-category-nav a').length, 4)
  assert.deepEqual([...doc.querySelectorAll('.admin-section-nav a')].map(a => a.textContent), ['Namespaces', 'Runtime', 'Environment', 'Diagnostics'])
  assert.equal(doc.querySelector('.admin-section-nav [aria-current="page"]')?.textContent, 'Runtime')
  const panels = [...doc.querySelectorAll<HTMLElement>('.admin-section-panel')]
  assert.deepEqual(panels.filter(p => !p.hidden).map(p => p.getAttribute('aria-label')), ['Runtime'])
  assert.ok(panels.length >= ADMIN_SECTIONS.length - 1)
  const ns = new JSDOM(renderAdmin('namespaces')).window.document
  assert.equal(ns.querySelector('.admin-section-nav [aria-current="page"]')?.textContent, 'Namespaces')
  assert.match(ns.body.textContent || '', /Registers a workspace without starting any agents/)
})

const defaults: ContextPolicyValues = { mode: 'advisory', hardWallRecovery: true, softPct: 60, leadSoftPct: 60, hardPct: 90, cooldownMinutes: 20, boundaryClearPct: 45, waitingCompactPct: 80 }
const view: ContextPolicyView = {
  workspaceId: 'ws-demo',
  policy: { ...defaults, families: { codex: { softPct: 75 } } },
  defaults,
  effective: { claude: defaults, codex: { ...defaults, softPct: 75 }, antigravity: defaults, opencode: defaults },
  commandCapabilities: {
    claude: { compact: true, clear: true },
    codex: { compact: false, clear: false },
    antigravity: { compact: false, clear: false },
    opencode: { compact: false, clear: false }
  },
  source: 'workspace',
  configuredKeys: [],
  applyMode: 'next-idle-tick'
}

test('per-family overrides are tabs: one family visible, every family mounted, overrides marked', () => {
  const noop = () => {}
  const html = renderToStaticMarkup(React.createElement(ContextPolicyForm, {
    view, draft: draftFromPolicy(view.policy), errors: {}, busy: false, onChange: noop, onSave: noop, onReset: noop
  }))
  assert.match(html, /role="tablist" aria-label="Agent family"/)
  const tabs = [...html.matchAll(/role="tab" id="context-policy-ws-demo-([a-z]+)-tab" aria-selected="(true|false)"/g)]
  assert.deepEqual(tabs.map((tab) => tab[1]), ['claude', 'codex', 'antigravity', 'opencode'])
  assert.deepEqual(tabs.filter((tab) => tab[2] === 'true').map((tab) => tab[1]), ['claude'])
  const panels = [...html.matchAll(/data-family="([a-z]+)" role="tabpanel"[^>]*?(hidden="")?>/g)]
  assert.deepEqual(panels.map((panel) => [panel[1], Boolean(panel[2])]), [['claude', false], ['codex', true], ['antigravity', true], ['opencode', true]])
  assert.match(html, /codex<span class="context-policy-family-marker"> · overridden<\/span>/)
  assert.doesNotMatch(html, /claude<span class="context-policy-family-marker">/)
})

test('lifecycle cycles show the agent callsign and the outcome in words, keeping the raw values on hover', () => {
  const html = renderToStaticMarkup(React.createElement(ContextLifecycleCycles, {
    busy: false,
    onResolve: () => {},
    cycles: [
      { id: 'c1', agentId: 'claude-codorq-runtime-663', agentDisplayName: 'cl-codorq-alpha', family: 'claude', action: 'clear', status: 'pending', pct: 57, issuedAt: '2026-10-10T10:00:00.000Z', lastOutcome: 'deferred:target_busy_agent_work_visible' },
      { id: 'c2', agentId: 'codex-codorq-runtime-1', family: 'codex', action: 'compact', status: 'pending', pct: 80, issuedAt: '2026-10-10T10:00:00.000Z' }
    ]
  }))
  assert.match(html, /<span title="claude-codorq-runtime-663">cl-codorq-alpha<\/span>/)
  assert.match(html, /<span>codex-codorq-runtime-1<\/span>/, 'a gone agent keeps its id')
  assert.match(html, /title="deferred:target_busy_agent_work_visible">Deferred: agent busy</)
  assert.equal(describeLifecycleOutcome('awaiting_operator:advisory_mode'), 'Waiting for the operator (advisory mode, run it yourself)')
  assert.equal(describeLifecycleOutcome('directive_delivered'), 'Directive delivered')
  assert.equal(describeLifecycleOutcome('something_new:odd_reason'), 'something new (odd reason)')
  assert.equal(describeLifecycleOutcome(undefined), '—')
})

test('a rejected save reveals the family that holds the error, lists it visibly and keeps every draft', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = { window: globalThis.window, document: globalThis.document, act: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  // The container's save path in miniature: the server rejects a Codex hard threshold below soft.
  function Harness() {
    const [draft, setDraft] = React.useState<ContextPolicyDraft>(() => draftFromPolicy(view.policy))
    const [errors, setErrors] = React.useState<Record<string, string>>({})
    return React.createElement(ContextPolicyForm, {
      view, draft, errors, busy: false, onChange: setDraft, onReset: () => {},
      onSave: () => setErrors({ 'families.codex.hardPct': 'families.codex.hardPct (50) must be greater than softPct (60).' })
    })
  }
  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)
  const doc = dom.window.document
  const q = (selector: string) => doc.querySelector(selector) as HTMLElement
  try {
    await act(async () => root.render(React.createElement(Harness)))
    assert.equal(q('form.context-policy-form').hasAttribute('novalidate'), true, 'hidden constrained inputs cannot block Save silently')
    await act(async () => q('#context-policy-ws-demo-codex-tab').click())
    const input = q('#context-policy-ws-demo-codex-hardPct') as HTMLInputElement
    await act(async () => {
      // react-dom loads before this DOM exists, so it tracks text fields with its focus + key
      // polyfill instead of the `input` event (as tests/cockpit-progress.test.ts does).
      input.dispatchEvent(new dom.window.FocusEvent('focusin', { bubbles: true }))
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, '50')
      input.dispatchEvent(new dom.window.KeyboardEvent('keyup', { bubbles: true }))
    })
    await act(async () => q('#context-policy-ws-demo-claude-tab').click())
    assert.equal(q('#context-policy-ws-demo-codex-panel').hidden, true)
    await act(async () => {
      q('form.context-policy-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
    })
    assert.equal(q('#context-policy-ws-demo-codex-panel').hidden, false, 'the family with the error opens')
    assert.equal(q('#context-policy-ws-demo-claude-panel').hidden, true)
    assert.equal(q('#context-policy-ws-demo-codex-tab').getAttribute('aria-selected'), 'true')
    assert.match(q('#context-policy-ws-demo-codex-tab').textContent || '', /has errors/)
    const summary = q('.context-policy-error-summary')
    assert.ok(summary && summary.getAttribute('role') === 'alert', 'a visible alert summarizes the error')
    assert.match(summary.textContent || '', /codex: Hard threshold.*must be greater than softPct/)
    assert.equal((q('#context-policy-ws-demo-codex-hardPct') as HTMLInputElement).value, '50', 'the draft survived switching tabs')
    await act(async () => q('#context-policy-ws-demo-claude-tab').click())
    await act(async () => {
      (summary.querySelector('button') as HTMLElement).click()
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
    assert.equal(q('#context-policy-ws-demo-codex-panel').hidden, false, 'the summary link reopens the family')
    assert.equal(doc.activeElement?.id, 'context-policy-ws-demo-codex-hardPct', 'and focuses the offending field')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: saved.window })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: saved.document })
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = saved.act
  }
})


test('context policy chooses the scoped workspace and rejects stale or mismatched target responses', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/app?workspaceId=ws-b' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const requests: Array<{ url: string; init?: RequestInit }> = []
  let resolveB!: (response: Response) => void
  const delayedB = new Promise<Response>(resolve => { resolveB = resolve })
  let holdB = true
  let mismatchB = false
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const fetchMock = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/admin/workspaces/context-policy/bulk?namespace=work') return json({ namespace: 'work', revision: 'a'.repeat(64), count: 0, inactiveCount: 0, uniformMode: null, mixed: false, targets: [] })
    requests.push({ url, init })
    if (url.startsWith('/api/context-lifecycle?')) return json({ cycles: [] })
    if (init?.method !== 'POST' && url.startsWith('/api/admin/workspaces/context-policy?')) {
      const id = new URL(url, 'http://localhost').searchParams.get('workspaceId')!
      if (id === 'ws-b' && holdB) return delayedB
      return json({ ...view, workspaceId: id === 'ws-b' && mismatchB ? 'ws-a' : id })
    }
    if (url === '/api/admin/workspaces/context-policy?namespace=work' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      return json({ ...view, workspaceId: body.workspaceId })
    }
    throw new Error(`Unexpected request: ${url}`)
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    fetch: { configurable: true, writable: true, value: fetchMock },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  const workspaces = [{ id: 'ws-a', title: 'A' }, { id: 'ws-b', title: 'B' }]
  const renderPanel = (list: typeof workspaces) => root.render(React.createElement(ContextPolicyPanel, { workspaces: list, workspacesState: 'ready', selectedWorkspaceId: 'ws-b' }))
  const select = () => dom.window.document.querySelector<HTMLSelectElement>('#context-policy-workspace')!
  try {
    await act(async () => { renderPanel(workspaces); await Promise.resolve() })
    assert.equal(select().value, 'ws-b', 'the nonfirst global workspace is selected')
    assert.ok(requests.some(request => request.url.includes('context-policy?workspaceId=ws-b')))
    await act(async () => { renderPanel([workspaces[0]]); await Promise.resolve() })
    assert.match(dom.window.document.body.textContent || '', /selected workspace is unavailable/i)
    await act(async () => { select().value = 'ws-a'; select().dispatchEvent(new dom.window.Event('change', { bubbles: true })); await Promise.resolve(); await Promise.resolve() })
    assert.equal(select().value, 'ws-a')
    assert.ok(dom.window.document.querySelector('form[aria-label="Context policy for ws-a"]'))
    await act(async () => { resolveB(json({ ...view, workspaceId: 'ws-b' })); await Promise.resolve(); await Promise.resolve() })
    assert.ok(dom.window.document.querySelector('form[aria-label="Context policy for ws-a"]'), 'late B response cannot replace A')
    assert.equal(dom.window.document.querySelector('form[aria-label="Context policy for ws-b"]'), null)
    await act(async () => { dom.window.document.querySelector('form.context-policy-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await Promise.resolve(); await Promise.resolve() })
    const posts = requests.filter(request => request.url === '/api/admin/workspaces/context-policy?namespace=work' && request.init?.method === 'POST')
    assert.equal(posts.length, 1)
    assert.equal(JSON.parse(String(posts[0].init?.body)).workspaceId, 'ws-a')
    holdB = false
    mismatchB = true
    await act(async () => { renderPanel(workspaces); await Promise.resolve() })
    await act(async () => { select().value = 'ws-b'; select().dispatchEvent(new dom.window.Event('change', { bubbles: true })); await Promise.resolve(); await Promise.resolve() })
    assert.equal(dom.window.document.querySelector('form.context-policy-form'), null, 'mismatched response cannot expose a stale form')
    assert.match(dom.window.document.body.textContent || '', /does not match the selected workspace/)
    assert.equal(requests.filter(request => request.url === '/api/admin/workspaces/context-policy?namespace=work' && request.init?.method === 'POST').length, 1)
  } finally {
    await act(async () => root.unmount())
    for (const key of keys) { const descriptor = saved[key]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    dom.window.close()
  }
})

test('late lifecycle resolution cannot invalidate the new workspace load or busy state', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  let finishResolve!: (value: Response) => void
  let finishBCycles!: (value: Response) => void
  const oldResolve = new Promise<Response>(resolve => { finishResolve = resolve })
  const bCycles = new Promise<Response>(resolve => { finishBCycles = resolve })
  const requests: string[] = []
  const cycle = (id: string) => ({ id, agentId: 'agent', family: 'codex', action: 'compact', status: 'pending', pct: 70, issuedAt: '2026-01-01' })
  const fetchMock = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/admin/workspaces/context-policy/bulk?namespace=work') return json({ namespace: 'work', revision: 'a'.repeat(64), count: 0, inactiveCount: 0, uniformMode: null, mixed: false, targets: [] })
    requests.push(url)
    if (url === '/api/context-lifecycle/resolve?namespace=work') return oldResolve
    if (url.startsWith('/api/context-lifecycle?')) return url.includes('ws-b') ? bCycles : json({ cycles: [cycle('cycle-a')] })
    if (init?.method !== 'POST' && url.startsWith('/api/admin/workspaces/context-policy?')) return json({ ...view, workspaceId: url.includes('ws-b') ? 'ws-b' : 'ws-a' })
    throw new Error(`Unexpected ${url}`)
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window }, document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator }, HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    fetch: { configurable: true, writable: true, value: fetchMock }, IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  const workspaces = [{ id: 'ws-a', title: 'A' }, { id: 'ws-b', title: 'B' }]
  const renderPanel = (rows: typeof workspaces) => root.render(React.createElement(ContextPolicyPanel, { workspaces: rows, workspacesState: 'ready', selectedWorkspaceId: 'ws-a' }))
  try {
    await act(async () => { renderPanel(workspaces); await new Promise(resolve => setTimeout(resolve, 0)) })
    const retry = [...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Retry')!
    assert.ok(retry)
    await act(async () => { retry.click(); await Promise.resolve() })
    await act(async () => { renderPanel([workspaces[1]]); await Promise.resolve() })
    const select = dom.window.document.querySelector<HTMLSelectElement>('#context-policy-workspace')!
    await act(async () => { select.value = 'ws-b'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })); await Promise.resolve() })
    await act(async () => { finishResolve(json({ ok: true })); await Promise.resolve(); await Promise.resolve() })
    assert.equal(requests.filter(url => url.includes('/api/context-lifecycle?workspaceId=ws-a')).length, 1, 'old resolve does not start an A reload')
    await act(async () => { finishBCycles(json({ cycles: [cycle('cycle-b')] })); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.match(dom.window.document.body.textContent || '', /agent/)
    assert.equal(dom.window.document.querySelectorAll('.context-lifecycle-cycles tbody tr').length, 1, 'B cycle response survives late A resolve')
    assert.equal(select.value, 'ws-b')
    assert.equal(select.disabled, false)
  } finally {
    await act(async () => root.unmount())
    for (const key of keys) { const descriptor = previous[key]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    dom.window.close()
  }
})

test('late failed save for removed workspace does not replace the new target state', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  let finishSave!: (value: Response) => void
  const saveResponse = new Promise<Response>(resolve => { finishSave = resolve })
  const fetchMock = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/admin/workspaces/context-policy/bulk?namespace=work') return json({ namespace: 'work', revision: 'a'.repeat(64), count: 0, inactiveCount: 0, uniformMode: null, mixed: false, targets: [] })
    if (url.startsWith('/api/context-lifecycle?')) return json({ cycles: [] })
    if (init?.method !== 'POST' && url.startsWith('/api/admin/workspaces/context-policy?')) return json({ ...view, workspaceId: url.includes('ws-b') ? 'ws-b' : 'ws-a' })
    if (url === '/api/admin/workspaces/context-policy?namespace=work' && init?.method === 'POST') return saveResponse
    throw new Error(`Unexpected ${url}`)
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window }, document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator }, HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    fetch: { configurable: true, writable: true, value: fetchMock }, IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  const workspaces = [{ id: 'ws-a', title: 'A' }, { id: 'ws-b', title: 'B' }]
  const renderPanel = (rows: typeof workspaces) => root.render(React.createElement(ContextPolicyPanel, { workspaces: rows, workspacesState: 'ready', selectedWorkspaceId: 'ws-a' }))
  try {
    await act(async () => { renderPanel(workspaces); await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { dom.window.document.querySelector('form.context-policy-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await Promise.resolve() })
    await act(async () => { renderPanel([workspaces[1]]); await Promise.resolve() })
    const select = dom.window.document.querySelector<HTMLSelectElement>('#context-policy-workspace')!
    await act(async () => { select.value = 'ws-b'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.ok(dom.window.document.querySelector('form[aria-label="Context policy for ws-b"]'))
    await act(async () => { finishSave(json({ error: 'old target failure' }, 500)); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.doesNotMatch(dom.window.document.body.textContent || '', /old target failure/)
    assert.ok(dom.window.document.querySelector('form[aria-label="Context policy for ws-b"]'))
    assert.equal(select.disabled, false)
  } finally {
    await act(async () => root.unmount())
    for (const key of keys) { const descriptor = previous[key]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    dom.window.close()
  }
})

test('an interrupted unavailable-target render does not invalidate committed editor mutations', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  let finishPolicy!: (response: Response) => void
  let finishFamily!: (response: Response) => void
  const policyPost = new Promise<Response>(resolve => { finishPolicy = resolve })
  const familyPost = new Promise<Response>(resolve => { finishFamily = resolve })
  const never = new Promise<void>(() => {})
  let suspendedRenders = 0
  const fetchMock = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/admin/workspaces/context-policy/bulk?namespace=work') return json({ namespace: 'work', revision: 'a'.repeat(64), count: 0, inactiveCount: 0, uniformMode: null, mixed: false, targets: [] })
    if (url === '/api/admin/workspaces/context-policy?namespace=work' && init?.method === 'POST') return policyPost
    if (url === '/api/agent-family-policy' && init?.method === 'POST') return familyPost
    if (init?.method !== 'POST' && url.startsWith('/api/admin/workspaces/context-policy?')) return json({ ...view, workspaceId: 'ws-a' })
    if (url.startsWith('/api/context-lifecycle?')) return json({ cycles: [] })
    if (url.startsWith('/api/admin/agent-family-availability?')) return json({ workspaceId: 'ws-a', globalScopeSupported: false, families: [{ family: 'claude', configured: 'inherit', effective: 'enabled', source: 'default' }] })
    throw new Error(`Unexpected ${url}`)
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window }, document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator }, HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    fetch: { configurable: true, writable: true, value: fetchMock }, IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  const workspaces = [{ id: 'ws-a', title: 'A' }]
  function Suspend({ active }: { active: boolean }) {
    if (active) { suspendedRenders += 1; throw never }
    return null
  }
  const renderEditors = (interrupt: boolean) => root.render(React.createElement(React.Suspense, { fallback: React.createElement('p', null, 'fallback') },
    React.createElement(ContextPolicyPanel, { workspaces: interrupt ? [] : workspaces, workspacesState: 'ready', selectedWorkspaceId: 'ws-a' }),
    React.createElement(FamilyAvailabilityPanel, { workspaces: interrupt ? [] : workspaces, workspacesState: 'ready', selectedWorkspaceId: 'ws-a' }),
    React.createElement(Suspend, { active: interrupt })
  ))
  try {
    await act(async () => { renderEditors(false); await new Promise(resolve => setTimeout(resolve, 0)) })
    const save = dom.window.document.querySelector('form.context-policy-form')!
    const disable = [...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Disable here')!
    assert.ok(save && disable)
    await act(async () => { save.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); disable.click(); await Promise.resolve() })
    await act(async () => { React.startTransition(() => renderEditors(true)); await Promise.resolve() })
    assert.ok(suspendedRenders > 0, 'the unavailable render was attempted but did not commit')
    assert.ok(dom.window.document.querySelector('form[aria-label="Context policy for ws-a"]'))
    await act(async () => { finishPolicy(json({ ...view, workspaceId: 'ws-a' })); finishFamily(json({ ok: true })); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.match(dom.window.document.body.textContent || '', /Saved\. The runtime applies it/)
    assert.match(dom.window.document.body.textContent || '', /disabled for this workspace/)
    assert.equal(dom.window.document.querySelector<HTMLSelectElement>('#context-policy-workspace')!.disabled, false)
    assert.equal(dom.window.document.querySelector<HTMLSelectElement>('#family-availability-workspace')!.disabled, false)
  } finally {
    await act(async () => root.unmount())
    for (const key of keys) { const descriptor = previous[key]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    dom.window.close()
  }
})
