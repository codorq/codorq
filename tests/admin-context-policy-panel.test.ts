import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { JSDOM } from 'jsdom'

// The web sources are compiled with the classic JSX runtime, so the components resolve React from
// the global scope, exactly as tests/web-cockpit-ui.test.ts arranges it.
;(globalThis as unknown as { React: typeof React }).React = React
import {
  ContextLifecycleCycles,
  ContextPolicyForm,
  ContextPolicyPanel,
  draftFromPolicy,
  parseServerErrors,
  patchFromDraft,
  type ContextPolicyValues,
  type ContextPolicyView
} from '../web/src/admin/ContextPolicyPanel.js'

const defaults: ContextPolicyValues = { mode: 'advisory', hardWallRecovery: true, softPct: 60, leadSoftPct: 60, hardPct: 90, cooldownMinutes: 20, boundaryClearPct: 45, waitingCompactPct: 80 }
const view: ContextPolicyView = {
  workspaceId: 'ws-demo',
  policy: { ...defaults, families: {} },
  defaults,
  effective: { claude: defaults, codex: defaults, antigravity: defaults, opencode: defaults },
  commandCapabilities: {
    claude: { compact: true, clear: true },
    codex: { compact: false, clear: false },
    antigravity: { compact: false, clear: false },
    opencode: { compact: false, clear: false }
  },
  source: 'default',
  configuredKeys: [],
  applyMode: 'next-idle-tick'
}
const noop = () => {}
const render = (props: Partial<Parameters<typeof ContextPolicyForm>[0]> = {}) => renderToStaticMarkup(
  React.createElement(ContextPolicyForm, { view, draft: draftFromPolicy(view.policy), errors: {}, busy: false, onChange: noop, onSave: noop, onReset: noop, ...props })
)

test('the context policy form shows the workspace default, its source, and the default next to each field', () => {
  const html = render()
  assert.match(html, /product defaults/)
  for (const label of ['Lifecycle mode', 'Hard-wall emergency recovery', 'Soft threshold', 'Lead soft threshold', 'Hard threshold', 'Cooldown \\(minutes\\)', 'Boundary clear threshold']) {
    assert.match(html, new RegExp(label))
  }
  assert.match(html, /<option value="advisory" selected="">Advisory \(checkpoint only\)/)
  assert.match(html, /value="60"/)
  assert.match(html, /value="90"/)
  assert.match(html, /Default 20\./)
  assert.match(html, /type="checkbox"[^>]*checked/)
  assert.match(html, /next idle-wake tick, no restart/)
})

test('every family gets its own mode, recovery and threshold overrides, blank meaning inherit', () => {
  const html = render()
  for (const family of ['claude', 'codex', 'antigravity', 'opencode']) {
    assert.match(html, new RegExp(`data-family="${family}"`))
    assert.match(html, new RegExp(`id="context-policy-ws-demo-${family}-mode"`))
    assert.match(html, new RegExp(`id="context-policy-ws-demo-${family}-softPct"[^>]*value=""`))
  }
  assert.match(html, /Inherit \(Advisory \(checkpoint only\)\)/)
  // The capability allowlist is stated per family, so automatic mode never over-promises.
  assert.match(html, /Automatic mode can drive \/compact and \/clear for this family/)
  assert.match(html, /No command is allowlisted for this family/)
})

test('a disabled default says usage and ordinary wakes continue and switches the recovery override off', () => {
  const disabledView = { ...view, source: 'workspace' as const, policy: { ...view.policy, mode: 'disabled' as const } }
  const html = render({ view: disabledView, draft: draftFromPolicy(disabledView.policy) })
  assert.match(html, /workspace override/)
  assert.match(html, /Disabled: no directives, commands or operator items/)
  assert.match(html, /ordinary task wakes continue/)
  assert.match(html, /type="checkbox"[^>]*disabled=""/)
})

test('validation errors render next to their field, including a family field, with alert semantics', () => {
  const draft = draftFromPolicy(view.policy)
  const html = render({
    draft: { ...draft, families: { ...draft.families, codex: { ...draft.families.codex, hardPct: '50' } } },
    errors: { 'families.codex.hardPct': 'families.codex.hardPct (50) must be greater than softPct (60).' }
  })
  assert.match(html, /aria-invalid="true"/)
  assert.match(html, /role="alert"[^>]*>families\.codex\.hardPct \(50\) must be greater than softPct \(60\)\./)
  assert.match(html, /aria-describedby="context-policy-ws-demo-codex-hardPct-error"/)
})

test('the draft becomes a numeric patch whose blank family fields inherit, and server messages map back to fields', () => {
  const draft = draftFromPolicy(view.policy)
  const good = patchFromDraft({
    workspace: { ...draft.workspace, softPct: '65' },
    families: { ...draft.families, codex: { ...draft.families.codex, mode: 'automatic', softPct: '70' } }
  })
  assert.deepEqual(good.errors, {})
  assert.deepEqual(good.patch, {
    mode: 'advisory', hardWallRecovery: true, softPct: 65, leadSoftPct: 60, hardPct: 90, cooldownMinutes: 20, boundaryClearPct: 45, waitingCompactPct: 80,
    families: {
      claude: null,
      codex: { mode: 'automatic', hardWallRecovery: null, softPct: 70, leadSoftPct: null, hardPct: null, cooldownMinutes: null, boundaryClearPct: null, waitingCompactPct: null },
      antigravity: null,
      opencode: null
    }
  })

  const bad = patchFromDraft({ ...draft, workspace: { ...draft.workspace, cooldownMinutes: 'soon' } })
  assert.equal(bad.patch, undefined)
  assert.match(bad.errors.cooldownMinutes, /must be a number/)
  const badFamily = patchFromDraft({ ...draft, families: { ...draft.families, claude: { ...draft.families.claude, hardPct: 'x' } } })
  assert.match(badFamily.errors['families.claude.hardPct'], /must be a number/)

  const mapped = parseServerErrors('Invalid context policy: hardPct (50) must be greater than softPct (60). families.codex.cooldownMinutes must be a whole number between 0 and 1440.')
  assert.match(mapped.hardPct, /greater than softPct/)
  assert.match(mapped['families.codex.cooldownMinutes'], /whole number/)
  assert.equal(mapped.cooldownMinutes, undefined, 'a family error is not attributed to the workspace field')
  assert.deepEqual(parseServerErrors('HTTP 500: boom'), { policy: 'HTTP 500: boom' })
})

test('open lifecycle cycles list their disposition controls', () => {
  const html = renderToStaticMarkup(React.createElement(ContextLifecycleCycles, {
    busy: false,
    onResolve: noop,
    cycles: [
      { id: 'c1', agentId: 'claude-1', tmuxPaneId: '%12', family: 'claude', action: 'compact', status: 'awaiting_operator', pct: 91.2, issuedAt: '2026-09-24T10:00:00.000Z', lastOutcome: 'awaiting_operator:advisory_mode' },
      { id: 'c2', agentId: 'codex-1', family: 'codex', action: 'clear', status: 'pending', pct: 50, issuedAt: '2026-09-24T10:00:00.000Z' }
    ]
  }))
  assert.match(html, /awaiting operator/)
  assert.match(html, /%12/)
  assert.equal((html.match(/Mark done/g) || []).length, 1, 'a pending cycle has no checkpoint to mark done')
  assert.equal((html.match(/>Retry</g) || []).length, 2)
  assert.equal((html.match(/>Retire</g) || []).length, 2)
})

test('the waiting-task compact threshold is editable at workspace and family level and saved as a number', () => {
  const html = render()
  assert.match(html, /Waiting-task compact threshold \(%\)/)
  assert.match(html, /review, QA, findings or rework/)

  const custom: ContextPolicyView = {
    ...view,
    policy: { ...defaults, waitingCompactPct: 85, families: { claude: { waitingCompactPct: 70 } } },
    effective: { ...view.effective, claude: { ...defaults, waitingCompactPct: 70 } }
  }
  const draft = draftFromPolicy(custom.policy)
  assert.equal(draft.workspace.waitingCompactPct, '85')
  assert.equal(draft.families.claude.waitingCompactPct, '70')
  assert.equal(draft.families.codex.waitingCompactPct, '', 'a family without an override inherits')
  assert.match(renderToStaticMarkup(React.createElement(ContextPolicyForm, {
    view: custom, draft, errors: {}, busy: false, onChange: noop, onSave: noop, onReset: noop
  })), /Effective 70\./)

  // Task 47f62a17: a blank Claude field shows the product preset it inherits, not the workspace value.
  const preset = { softPct: 50, leadSoftPct: 50, waitingCompactPct: 50, boundaryClearPct: 50 }
  const withPreset: ContextPolicyView = { ...custom, familyPresets: { claude: preset }, effective: { ...custom.effective, claude: { ...defaults, ...preset, waitingCompactPct: 70 } } }
  const presetHtml = renderToStaticMarkup(React.createElement(ContextPolicyForm, {
    view: withPreset, draft, errors: {}, busy: false, onChange: noop, onSave: noop, onReset: noop
  }))
  assert.match(presetHtml, /Effective 50 \(claude preset\)\./)
  assert.match(presetHtml, /placeholder="50"/)
  assert.match(presetHtml, /Effective 70\./, 'an explicit Claude override is shown without the preset label')
  assert.match(presetHtml, /inherit the family&#x27;s product preset where one exists/)

  const { patch, errors } = patchFromDraft(draft)
  assert.deepEqual(errors, {})
  assert.equal(patch?.waitingCompactPct, 85)
  assert.equal((patch?.families as Record<string, Record<string, unknown>>).claude.waitingCompactPct, 70)
  assert.equal((patch?.families as Record<string, unknown>).codex, null)

  const withSoft = draftFromPolicy({ ...custom.policy, families: { claude: { softPct: 75, waitingCompactPct: 70 } } })
  withSoft.families.claude.waitingCompactPct = ''
  const claudePatch = (patchFromDraft(withSoft).patch?.families as Record<string, Record<string, unknown>>).claude
  assert.equal(claudePatch.softPct, 75, 'the other override is kept')
  assert.equal(claudePatch.waitingCompactPct, null, 'a cleared field is sent as an explicit unset')

  const bad = patchFromDraft({ ...draft, workspace: { ...draft.workspace, waitingCompactPct: 'soon' } })
  assert.equal(bad.patch, undefined)
  assert.match(bad.errors.waitingCompactPct ?? '', /Waiting-task compact threshold \(%\) must be a number/)
})


// Mounted sources use fetch stubs only; no API server, filesystem or real lifecycle mutation.
const bulkJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const bulkSummaryFixture = (namespace = 'work') => ({ namespace, revision: 'a'.repeat(64), count: 3, inactiveCount: 2, uniformMode: null, mixed: true, targets: ['ws-demo', 'paused', 'archived'].map(id => ({ id, status: id === 'ws-demo' ? 'active' : id, effective: { claude: 'advisory', codex: 'disabled', antigravity: 'advisory', opencode: 'advisory' }, error: null })) })
const bulkCompleteFixture = (namespace = 'work') => ({ namespace, outcome: 'complete', count: 3, results: ['ws-demo', 'paused', 'archived'].map(id => ({ id, outcome: 'applied', writeState: 'committed' })) })

async function mountedBulk(run: (fixture: {
  document: Document
  window: JSDOM['window']
  requests: Array<{ url: URL; init?: RequestInit }>
  render: (namespace?: string) => Promise<void>
  intercept: (handler: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined) => void
  click: (label: RegExp) => Promise<void>
}) => Promise<void>) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const requests: Array<{ url: URL; init?: RequestInit }> = []
  let handler: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined = () => undefined
  const fetchMock = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    requests.push({ url, init })
    const intercepted = handler(url, init)
    if (intercepted !== undefined) return intercepted
    if (url.pathname === '/api/admin/workspaces/context-policy/bulk') return bulkJson(init?.method === 'POST' ? bulkCompleteFixture(url.searchParams.get('namespace')!) : bulkSummaryFixture(url.searchParams.get('namespace')!))
    if (url.pathname === '/api/admin/workspaces/context-policy') return bulkJson(view)
    if (url.pathname === '/api/context-lifecycle') return bulkJson({ cycles: [] })
    throw new Error('Unexpected fixture request: ' + url.pathname)
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window }, document: { configurable: true, value: dom.window.document },
    navigator: { configurable: true, value: dom.window.navigator }, HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    fetch: { configurable: true, value: fetchMock }, IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  const render = async (namespace = 'work') => { await act(async () => { root.render(React.createElement(ContextPolicyPanel, { namespace, workspaces: [{ id: 'ws-demo', title: 'Demo' }], workspacesState: 'ready', selectedWorkspaceId: 'ws-demo' })); await Promise.resolve(); await Promise.resolve() }) }
  const click = async (label: RegExp) => { await act(async () => {
    const button = [...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(node => label.test(node.textContent || ''))
    assert.ok(button, label.source)
    button.click()
    await Promise.resolve(); await Promise.resolve()
  }) }
  try { await run({ document: dom.window.document, window: dom.window, requests, render, intercept: next => { handler = next }, click }) }
  finally {
    await act(async () => root.unmount())
    for (const key of keys) { const descriptor = saved[key]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    dom.window.close()
  }
}

const bulkPosts = (requests: Array<{ url: URL; init?: RequestInit }>) => requests.filter(row => row.init?.method === 'POST')

test('bulk panel counts all statuses independently of selected workspace and never writes on mount or mode selection', async () => {
  await mountedBulk(async f => {
    await f.render()
    assert.match(f.document.body.textContent || '', /3 workspaces \(2 inactive\). Current: Mixed/)
    const select = f.document.querySelector<HTMLSelectElement>('#bulk-context-mode')!
    assert.deepEqual([...select.options].map(option => option.textContent), ['Automatic', 'Manual', 'Off'])
    await act(async () => { select.value = 'automatic'; select.dispatchEvent(new f.window.Event('change', { bubbles: true })) })
    assert.equal(bulkPosts(f.requests).length, 0)
    assert.match(f.document.body.textContent || '', /hard-wall emergency recovery can still act/)
    assert.ok([...f.document.querySelectorAll('button')].some(button => button.textContent === 'Apply Automatic to 3 workspaces'))
  })
})

test('bulk panel immediate guard blocks same-turn double Apply and individual Save, then refreshes selected policy', async () => {
  await mountedBulk(async f => {
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    f.intercept((url, init) => url.pathname.endsWith('/bulk') && init?.method === 'POST' ? pending : undefined)
    await f.render()
    const family = f.document.querySelector<HTMLButtonElement>('#context-policy-ws-demo-codex-tab')!
    await act(async () => family.click())
    const apply = [...f.document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Apply Manual to 3 workspaces')!
    await act(async () => {
      apply.click(); apply.click()
      f.document.querySelector('form.context-policy-form')!.dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }))
    })
    assert.equal(bulkPosts(f.requests).length, 1)
    assert.deepEqual(JSON.parse(String(bulkPosts(f.requests)[0].init?.body)), { mode: 'advisory', expectedRevision: 'a'.repeat(64) })
    assert.equal(new Headers(bulkPosts(f.requests)[0].init?.headers).get('x-operator-authority'), 'true')
    assert.equal(bulkPosts(f.requests)[0].url.searchParams.get('namespace'), 'work')
    await act(async () => { finish(bulkJson(bulkCompleteFixture())); await Promise.resolve(); await Promise.resolve() })
    assert.ok(f.requests.filter(row => row.url.pathname === '/api/admin/workspaces/context-policy' && row.init?.method !== 'POST').length >= 2)
    assert.equal(f.document.querySelector('#context-policy-ws-demo-codex-tab')?.getAttribute('aria-selected'), 'true')
    assert.match(f.document.body.textContent || '', /Applied to all 3 workspaces/)
  })
})

test('individual Save immediately excludes bulk Apply in the reverse race direction', async () => {
  await mountedBulk(async f => {
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    f.intercept((url, init) => url.pathname === '/api/admin/workspaces/context-policy' && init?.method === 'POST' ? pending : undefined)
    await f.render()
    const apply = [...f.document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Apply Manual to 3 workspaces')!
    await act(async () => {
      f.document.querySelector('form.context-policy-form')!.dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }))
      apply.click()
    })
    assert.equal(bulkPosts(f.requests).length, 1)
    assert.equal(bulkPosts(f.requests)[0].url.pathname, '/api/admin/workspaces/context-policy')
    await act(async () => { finish(bulkJson(view)); await Promise.resolve(); await Promise.resolve() })
    assert.match(f.document.body.textContent || '', /Saved\. The runtime applies it/)
  })
})

test('dirty individual draft blocks bulk without discarding the draft', async () => {
  await mountedBulk(async f => {
    await f.render()
    const mode = f.document.querySelector<HTMLSelectElement>('#context-policy-ws-demo-mode')!
    await act(async () => { mode.value = 'disabled'; mode.dispatchEvent(new f.window.Event('change', { bubbles: true })) })
    await f.click(/^Apply Manual to 3 workspaces$/)
    assert.equal(bulkPosts(f.requests).length, 0)
    assert.equal(mode.value, 'disabled')
    assert.match(f.document.body.textContent || '', /Save or explicitly discard individual edits/)
  })
})

test('bulk namespace generation rejects late aggregate responses', async () => {
  await mountedBulk(async f => {
    let finish!: (response: Response) => void
    const old = new Promise<Response>(resolve => { finish = resolve })
    f.intercept((url, init) => url.pathname.endsWith('/bulk') && init?.method !== 'POST' && url.searchParams.get('namespace') === 'work' ? old : undefined)
    await f.render('work')
    await f.render('other')
    await act(async () => { finish(bulkJson({ ...bulkSummaryFixture(), count: 99 })); await Promise.resolve(); await Promise.resolve() })
    assert.match(f.document.body.textContent || '', /Namespace: other/)
    assert.doesNotMatch(f.document.body.textContent || '', /99 workspaces/)
    await f.click(/^Apply Manual to 3 workspaces$/)
    assert.ok(bulkPosts(f.requests).every(row => row.url.searchParams.get('namespace') === 'other'))
  })
})

test('partial or disconnected bulk outcome is never all-success and never automatically retried', async () => {
  for (const disconnect of [false, true]) await mountedBulk(async f => {
    f.intercept((url, init) => {
      if (!url.pathname.endsWith('/bulk') || init?.method !== 'POST') return undefined
      if (disconnect) return Promise.reject(new Error('lost acknowledgement'))
      return bulkJson({ ...bulkCompleteFixture(), outcome: 'partial', results: [{ id: 'ws-demo', outcome: 'unknown', writeState: 'committed', stage: 'workspace_write_log', error: 'injected' }, { id: 'tail', outcome: 'not_attempted', writeState: 'not_written' }] })
    })
    await f.render()
    await f.click(/^Apply Manual to 3 workspaces$/)
    assert.doesNotMatch(f.document.body.textContent || '', /Applied to all/)
    assert.equal(bulkPosts(f.requests).length, 1)
    if (!disconnect) assert.match(f.document.body.textContent || '', /write committed/)
    else assert.match(f.document.body.textContent || '', /No automatic retry/)
    await f.click(/^Refresh summary$/)
    assert.equal(bulkPosts(f.requests).length, 1)
  })
})

test('post-bulk selected-view refresh failure blocks individual Save until explicit successful read-only reload', async () => {
  await mountedBulk(async f => {
    let applying = false
    let failReadback = true
    f.intercept((url, init) => {
      if (url.pathname.endsWith('/bulk') && init?.method === 'POST') { applying = true; return bulkJson(bulkCompleteFixture()) }
      if (url.pathname === '/api/admin/workspaces/context-policy' && applying && failReadback) return bulkJson({ error: 'refresh failed' }, 500)
      return undefined
    })
    await f.render()
    await f.click(/^Apply Manual to 3 workspaces$/)
    assert.doesNotMatch(f.document.body.textContent || '', /Applied to all/)
    await act(async () => { f.document.querySelector('form.context-policy-form')!.dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true })) })
    assert.equal(bulkPosts(f.requests).length, 1)
    failReadback = false
    await f.click(/^Reload selected policy$/)
    assert.doesNotMatch(f.document.body.textContent || '', /selected policy needs read-only reconciliation/)
    assert.equal(bulkPosts(f.requests).length, 1)
  })
})

test('missing bulk endpoint stays unavailable while individual editing remains mounted', async () => {
  await mountedBulk(async f => {
    f.intercept(url => url.pathname.endsWith('/bulk') ? bulkJson({ error: 'not available' }, 404) : undefined)
    await f.render()
    assert.match(f.document.body.textContent || '', /Bulk mode unavailable/)
    assert.ok(f.document.querySelector('form.context-policy-form'))
    assert.equal(bulkPosts(f.requests).length, 0)
    await f.click(/^Apply Manual to 0 workspaces$/)
    assert.equal(bulkPosts(f.requests).length, 0)
  })
})


test('late bulk completion from another namespace cannot report success or refresh the new namespace editor', async () => {
  await mountedBulk(async f => {
    let finish!: (response: Response) => void
    const old = new Promise<Response>(resolve => { finish = resolve })
    f.intercept((url, init) => url.pathname.endsWith('/bulk') && init?.method === 'POST' ? old : undefined)
    await f.render('work')
    await f.click(/^Apply Manual to 3 workspaces$/)
    await f.render('other')
    const newPolicyReads = f.requests.filter(row => row.url.pathname === '/api/admin/workspaces/context-policy' && row.url.searchParams.get('namespace') === 'other').length
    await act(async () => { finish(bulkJson(bulkCompleteFixture('work'))); await Promise.resolve(); await Promise.resolve() })
    assert.doesNotMatch(f.document.body.textContent || '', /Applied to all/)
    assert.match(f.document.body.textContent || '', /selected policy needs read-only reconciliation/)
    assert.equal(f.requests.filter(row => row.url.pathname === '/api/admin/workspaces/context-policy' && row.url.searchParams.get('namespace') === 'other').length, newPolicyReads)
    assert.equal(bulkPosts(f.requests).length, 1)
  })
})
