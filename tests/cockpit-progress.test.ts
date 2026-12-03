import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { CockpitTab } from '../web/src/CockpitTab.js'
import { clearAllResources, fetchResource } from '../web/src/lib/resource-cache.js'
import { scopeDataKey } from '../web/src/cockpit/report-scope-data.js'
import { PROGRESS_STALE_AFTER_MS, resourceFreshness } from '../web/src/cockpit/freshness.js'
import { projectFlowKpis } from '../src/core/task-metrics.js'
import type { TabId, TaskNode } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const NOW = Date.now()
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const DAY = 86_400_000

function task(id: string, status: TaskNode['status'], transitionMsAgo: number, extra: Partial<TaskNode> = {}): TaskNode {
  return {
    id, listId: 'work::workspace-ws-a', title: `Task ${id}`, status, priority: 2, complexity: 2, tags: [],
    createdAt: ago(90 * DAY), updatedAt: ago(1_000), dependsOn: [], blockedBy: [], isReady: false,
    metadata: { execution: { lastTransition: { to: status, at: ago(transitionMsAgo) } } },
    ...extra
  }
}

const workspace = (id: string) => ({
  id, title: `Workspace ${id}`, namespace: 'work', paths: [`/tmp/${id}`], status: 'active', leadState: 'locked',
  createdAt: ago(100 * DAY), updatedAt: ago(1_000), metadata: {}
})

const busyTasks = [task('b1', 'in_progress', 3_600_000), task('b2', 'ready', 2 * 3_600_000), task('b3', 'done', 2 * DAY)]
const steadyTasks = [task('s1', 'tested', 3 * DAY), task('s2', 'done', 4 * DAY)]
const quietTasks = [task('q1', 'blocked', 40 * DAY)]

const summaries = [
  { workspace: workspace('busy'), flow: projectFlowKpis(busyTasks), activeReleases: [{ id: 'r-busy', name: '0.5.0' }] },
  { workspace: workspace('steady'), flow: projectFlowKpis(steadyTasks), activeReleases: [{ id: 'r-steady', name: '0.5.0' }] },
  { workspace: workspace('quiet'), flow: projectFlowKpis(quietTasks), activeReleases: [] }
]

const operatorSignal = {
  id: 'quiet-approval', workspaceId: 'quiet', workspaceTitle: 'Workspace quiet', category: 'human_requested', severity: 'high',
  subject: { kind: 'task', id: 'q1', label: 'Task q1' }, taskId: 'q1', reason: 'Approve', detectedAt: ago(30 * DAY),
  requiresOperator: true, leadActionable: false
}

type Harness = {
  dom: JSDOM
  root: Root
  navigations: Array<{ tab: TabId; route?: string; params?: URLSearchParams }>
  setSummaries: (handler: () => Response | Promise<Response>) => void
  flush: () => Promise<void>
  remount: () => Promise<void>
  text: () => string
  restore: () => void
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

async function mount(url: string, route?: string, scopeFixture?: { summary: Record<string, unknown>; tasks: TaskNode[]; releases: Array<Record<string, unknown>> }): Promise<Harness> {
  clearAllResources()
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  const globals = ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Event', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  let summariesHandler: () => Response | Promise<Response> = () => json({ ok: true, namespace: 'work', summaries })
  const fetchMock = async (input: string | URL | Request) => {
    const requested = String(input)
    if (requested.startsWith('/api/workspaces/summaries?')) return summariesHandler()
    if (requested.startsWith('/api/workspaces?')) return json({ ok: true, workspaces: summaries.map((row) => row.workspace) })
    if (requested.startsWith('/api/admin/agent-family-availability?')) return json({ workspaceId: new URL(requested, 'http://localhost').searchParams.get('workspaceId'), families: [] })
    if (requested.startsWith('/api/attention?')) return json({ ok: true, signals: [operatorSignal], counts: { bySeverity: {}, byCategory: {} } })
    if (requested.startsWith('/api/workspaces/bootstrap?')) {
      return json({ bootstrap: { workspace: workspace('busy'), agents: [], roleBriefs: [], consistencyChecks: [], tasks: {}, reviews: {}, qa: {}, brief: scopeFixture ? { currentSummaryTask: scopeFixture.summary } : {} } })
    }
    if (requested.startsWith('/api/tasks/graph?')) {
      return json({ ok: true, metricAsOf: new Date(NOW).toISOString(), graph: { tasks: scopeFixture?.tasks ?? busyTasks, dependencies: [], releases: scopeFixture?.releases ?? [] }, events: [] })
    }
    if (requested.startsWith('/api/planned-restart')) return json({ ok: true })
    throw new Error(`Unexpected request: ${requested}`)
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    localStorage: { configurable: true, writable: true, value: dom.window.localStorage },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    fetch: { configurable: true, writable: true, value: fetchMock }
  })
  const navigations: Harness['navigations'] = []
  const element = () => React.createElement(CockpitTab, {
    namespace: 'work',
    route,
    onNavigate: (tab: TabId, route?: string, params?: URLSearchParams) => { navigations.push({ tab, route, params }) }
  })
  const flush = async () => {
    for (let index = 0; index < 3; index += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        await Promise.resolve()
      })
    }
  }
  const harness: Harness = {
    dom,
    root: createRoot(dom.window.document.getElementById('root')!),
    navigations,
    setSummaries: (handler) => { summariesHandler = handler },
    flush,
    remount: async () => {
      act(() => harness.root.unmount())
      clearAllResources()
      harness.root = createRoot(dom.window.document.getElementById('root')!)
      await act(async () => { harness.root.render(element()) })
      await flush()
    },
    text: () => dom.window.document.querySelector('[data-testid="cockpit-band-release"]')?.textContent ?? '',
    restore: () => {
      act(() => harness.root.unmount())
      clearAllResources()
      for (const key of globals) {
        const descriptor = previous[key]
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    }
  }
  await act(async () => { harness.root.render(element()) })
  await flush()
  return harness
}

function change(harness: Harness, label: string, value: string) {
  const control = harness.dom.window.document.querySelector(`[aria-label="${label}"]`) as HTMLSelectElement | HTMLInputElement
  assert.ok(control, `${label} control is rendered`)
  const isSelect = control.tagName === 'SELECT'
  const prototype = isSelect ? harness.dom.window.HTMLSelectElement.prototype : harness.dom.window.HTMLInputElement.prototype
  act(() => {
    if (isSelect) {
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(control, value)
      control.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }))
      return
    }
    // react-dom loads before this DOM exists, so it tracks text fields with its focus + key
    // polyfill instead of the `input` event.
    control.dispatchEvent(new harness.dom.window.FocusEvent('focusin', { bubbles: true }))
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(control, value)
    control.dispatchEvent(new harness.dom.window.KeyboardEvent('keyup', { bubbles: true }))
  })
}

function rowNames(harness: Harness): string[] {
  return [...harness.dom.window.document.querySelectorAll('.cockpit-flow-table tbody th')].map((cell) => cell.textContent ?? '')
}

test('All mode switches the activity window in the URL, keeps it on reload and lists inactive obligations', async () => {
  const harness = await mount('http://localhost/app#home')
  try {
    assert.match(harness.text(), /2 of 3 workspaces active in the last 7 days/)
    assert.deepEqual(rowNames(harness), ['Workspace busy', 'Workspace steady'])
    assert.match(harness.text(), /Outside this window but still needing you: Workspace quiet \(1\)/)
    assert.match(harness.text(), /40% done: 2 of 5 executable leaves/, 'totals add the included workspaces only')

    change(harness, 'Activity window unit', 'h')
    change(harness, 'Activity window length', '24')
    assert.equal(new URL(harness.dom.window.location.href).searchParams.get('activeWithin'), '24h')
    assert.deepEqual(rowNames(harness), ['Workspace busy'])

    await harness.remount()
    assert.deepEqual(rowNames(harness), ['Workspace busy'], 'reload restores the window from the URL')
    assert.match(harness.text(), /1 of 3 workspaces active in the last 24 hours/)

    change(harness, 'Workspaces included', 'all')
    assert.equal(new URL(harness.dom.window.location.href).searchParams.get('activeWithin'), 'all')
    assert.deepEqual(rowNames(harness), ['Workspace busy', 'Workspace steady', 'Workspace quiet'])
    assert.doesNotMatch(harness.text(), /Outside this window/)
  } finally {
    harness.restore()
  }
})

test('an All-mode count opens the exact leaf drilldown for its workspace across all releases', async () => {
  const harness = await mount('http://localhost/app?activeWithin=all#home')
  try {
    const link = harness.dom.window.document.querySelector('a[aria-label="1 ready in Workspace busy, open in Tasks"]') as HTMLAnchorElement
    assert.ok(link, 'the ready count of a workspace row is a link')
    act(() => { link.dispatchEvent(new harness.dom.window.MouseEvent('click', { bubbles: true, cancelable: true })) })
    const navigation = harness.navigations.at(-1)!
    assert.equal(navigation.tab, 'tasks')
    assert.deepEqual(Object.fromEntries(navigation.params!), {
      workspaceId: 'busy', release: 'all', taskStatus: 'ready', taskExcludeTags: 'all', taskRows: 'leaves'
    })
    assert.equal(new URL(link.href).searchParams.get('taskRows'), 'leaves', 'the href is the same reload-safe URL')
  } finally {
    harness.restore()
  }
})

test('a failed or foreign-namespace summaries response is never shown as zero progress', async () => {
  const harness = await mount('http://localhost/app#home')
  try {
    harness.setSummaries(() => json({ ok: false, error: 'summaries unavailable' }, 503))
    await harness.remount()
    // A 503 is retried once after 350 ms before the error is surfaced.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)) })
    await harness.flush()
    const alert = harness.dom.window.document.querySelector('[data-testid="cockpit-band-release"] [role="alert"]')
    assert.ok(alert, 'an error is explicit')
    assert.doesNotMatch(harness.text(), /0% done/)

    harness.setSummaries(() => json({ ok: true, namespace: 'work', summaries }))
    const retry = [...alert!.querySelectorAll('button')].find((button) => button.textContent === 'Retry')!
    act(() => { retry.dispatchEvent(new harness.dom.window.MouseEvent('click', { bubbles: true })) })
    await harness.flush()
    assert.deepEqual(rowNames(harness), ['Workspace busy', 'Workspace steady'], 'Retry recovers')

    harness.setSummaries(() => json({ ok: true, namespace: 'ops', summaries }))
    await harness.remount()
    assert.deepEqual(rowNames(harness), [], 'a response for another namespace is not rendered')
    assert.match(harness.text(), /Loading workspace progress/)
  } finally {
    harness.restore()
  }
})

test('a selected workspace shows its leaf progress with drilldowns in the current release scope', async () => {
  const harness = await mount('http://localhost/app?workspaceId=busy#home')
  try {
    const text = harness.text()
    assert.match(text, /Progress · All releases/)
    assert.match(text, /Active release: none/)
    assert.match(text, /33% done: 1 of 3 executable leaves/)
    assert.match(text, /1 in progress/)
    const total = harness.dom.window.document.querySelector('a[aria-label="3 executable leaves, open in Tasks"]') as HTMLAnchorElement
    act(() => { total.dispatchEvent(new harness.dom.window.MouseEvent('click', { bubbles: true, cancelable: true })) })
    const params = harness.navigations.at(-1)!.params!
    assert.equal(params.get('workspaceId'), 'busy')
    assert.equal(params.get('release'), 'all')
    assert.equal(params.get('taskRows'), 'leaves')
    assert.ok(!params.get('taskStatus')!.split(',').includes('cancelled'))
  } finally {
    harness.restore()
  }
})

test('the band lists at most five workspaces and its View all opens the full table', async () => {
  const extra = Array.from({ length: 5 }, (_, index) => ({
    workspace: workspace(`extra-${index}`),
    flow: projectFlowKpis([task(`e${index}`, 'ready', (index + 1) * 60_000)]),
    activeReleases: []
  }))
  const band = await mount('http://localhost/app?activeWithin=all#home')
  try {
    band.setSummaries(() => json({ ok: true, namespace: 'work', summaries: [...summaries, ...extra] }))
    await band.remount()
    assert.equal(rowNames(band).length, 5)
    assert.match(band.text(), /5 of 8 workspaces shown, most recently active first/)
    const viewAll = band.dom.window.document.querySelector('[data-testid="cockpit-band-release"] .cockpit-band-viewall') as HTMLAnchorElement
    act(() => { viewAll.dispatchEvent(new band.dom.window.MouseEvent('click', { bubbles: true, cancelable: true })) })
    assert.deepEqual(band.navigations.at(-1), { tab: 'home', route: 'home/progress', params: undefined })
  } finally {
    band.restore()
  }
  const full = await mount('http://localhost/app?activeWithin=all#home/progress', 'progress')
  try {
    full.setSummaries(() => json({ ok: true, namespace: 'work', summaries: [...summaries, ...extra] }))
    await full.remount()
    assert.equal(rowNames(full).length, 8, 'the subview lists every included workspace')
  } finally {
    full.restore()
  }
})


test('progress workspace controls publish the shared scope and recover the All view', async () => {
  const all = await mount('http://localhost/app?activeWithin=7d#home')
  try {
    const button = [...all.dom.window.document.querySelectorAll('button')].find((item) => item.textContent === 'Workspace busy')!
    assert.ok(button)
    let scopeEvents = 0
    all.dom.window.addEventListener('codorq:workspace-scope-changed', () => { scopeEvents += 1 })
    await act(async () => { button.dispatchEvent(new all.dom.window.MouseEvent('click', { bubbles: true })); await Promise.resolve() })
    await all.flush()
    assert.equal(new URL(all.dom.window.location.href).searchParams.get('workspaceId'), 'busy')
    assert.equal(new URL(all.dom.window.location.href).searchParams.get('activeWithin'), '7d')
    assert.equal(scopeEvents, 1, 'the shell receives the workspace change')
    assert.match(all.text(), /1 in progress/)
  } finally { all.restore() }

  const selected = await mount('http://localhost/app?workspaceId=busy&activeWithin=7d#home/progress', 'progress')
  try {
    const button = [...selected.dom.window.document.querySelectorAll('button')].find((item) => item.textContent === 'Show all workspaces')!
    assert.ok(button)
    await act(async () => { button.dispatchEvent(new selected.dom.window.MouseEvent('click', { bubbles: true })); await Promise.resolve() })
    await selected.flush()
    assert.equal(new URL(selected.dom.window.location.href).searchParams.get('workspaceId'), null)
    assert.equal(new URL(selected.dom.window.location.href).searchParams.get('activeWithin'), '7d')
    assert.deepEqual(rowNames(selected), ['Workspace busy', 'Workspace steady'])
  } finally { selected.restore() }
})

test('stale inferred delivery summary stays out of Cockpit while selected release progress and named task access remain', async () => {
  const stale = task('ca37f26f-096c-4b04-9e6e-07f7e2d0001f', 'in_progress', 4 * DAY, {
    title: 'Obsolete crash recovery summary', updatedAt: '2026-10-07T17:50:19.138Z', releaseId: null,
    metadata: { isSummaryTask: true, workflow: 'delivery', executionReady: true }
  })
  const current = task('current-delivery-leaf', 'in_progress', 1000, { title: 'Current release implementation', releaseId: 'r-busy', metadata: { execution: { inProgressSince: ago(1000), firstWorkEvidenceAt: ago(1000), lastActivityAt: ago(1000) } } })
  const done = task('completed-delivery-leaf', 'done', DAY, { releaseId: 'r-busy' })
  const oldChild = task('old-child', 'done', 4 * DAY, { metadata: { parentTaskId: stale.id } })
  const fixture = {
    summary: { id: stale.id, title: stale.title, status: stale.status, workflow: 'delivery', executionReady: true },
    tasks: [stale, oldChild, current, done],
    releases: [{ id: 'r-busy', name: '0.5', state: 'active', workspaceId: 'busy', createdAt: ago(DAY), updatedAt: ago(1000) }]
  }
  const harness = await mount('http://localhost/app?workspaceId=busy&release=r-busy#home', undefined, fixture)
  try {
    assert.equal(Boolean(harness.dom.window.document.querySelector('[aria-label="Current delivery"]')), false, 'inferred workspace delivery must not appear')
    assert.doesNotMatch(harness.dom.window.document.querySelector('.cockpit-root')?.textContent ?? '', /Current delivery|Obsolete crash recovery summary/)
    assert.match(harness.text(), /Progress · 0.5/)
    assert.match(harness.text(), /50% done: 1 of 2 executable leaves/)
    const total = harness.dom.window.document.querySelector('a[aria-label="2 executable leaves, open in Tasks"]') as HTMLAnchorElement
    assert.ok(total, 'selected release leaf drilldown remains available')
    act(() => { total.dispatchEvent(new harness.dom.window.MouseEvent('click', { bubbles: true, cancelable: true })) })
    assert.equal(harness.navigations.at(-1)?.params?.get('workspaceId'), 'busy')
    assert.equal(harness.navigations.at(-1)?.params?.get('release'), 'r-busy')
    const named = [...harness.dom.window.document.querySelectorAll('button, a')].find((element) => element.textContent?.includes(current.title))
    assert.ok(named, 'current release named task access remains explicit')
    act(() => { named.dispatchEvent(new harness.dom.window.MouseEvent('click', { bubbles: true, cancelable: true })) })
    assert.equal(harness.navigations.at(-1)?.route, `tasks/${current.id}`)
    await harness.remount()
    assert.equal(Boolean(harness.dom.window.document.querySelector('[aria-label="Current delivery"]')), false, 'inferred workspace delivery must not appear')
    assert.match(harness.text(), /50% done: 1 of 2 executable leaves/)
    assert.equal(fixture.summary.id, stale.id, 'brief context remains intact')
    assert.equal(stale.status, 'in_progress', 'UI does not reconcile durable task state')
  } finally {
    harness.restore()
  }
})

// A refresh that fails after a success, injected into the same cache entry the Cockpit reads.
async function failRefresh(harness: Harness, key: string, message: string) {
  await act(async () => {
    await fetchResource(key, async () => { throw new Error(message) }, { retry: 0 }).catch(() => undefined)
  })
  await harness.flush()
}

function staleNotice(harness: Harness) {
  return harness.dom.window.document.querySelector('[data-testid="cockpit-band-release"] [data-testid="cockpit-progress-stale"]')
}

async function clickRetry(harness: Harness, element: Element) {
  const retry = [...element.querySelectorAll('button')].find((button) => button.textContent === 'Retry')!
  act(() => { retry.dispatchEvent(new harness.dom.window.MouseEvent('click', { bubbles: true })) })
  await harness.flush()
}

test('progress freshness: retained data is current only while its last refresh succeeded within the limit', () => {
  const now = Date.parse('2026-11-07T06:00:00.000Z')
  const at = (ms: number) => new Date(now - ms).toISOString()
  assert.equal(resourceFreshness({ hasData: false, updatedAt: '', nowMs: now }), 'loading')
  assert.equal(resourceFreshness({ hasData: false, error: new Error('down'), updatedAt: '', nowMs: now }), 'error')
  assert.equal(resourceFreshness({ hasData: true, updatedAt: at(1_000), nowMs: now }), 'ready')
  assert.equal(resourceFreshness({ hasData: true, updatedAt: at(PROGRESS_STALE_AFTER_MS), nowMs: now }), 'ready')
  assert.equal(resourceFreshness({ hasData: true, updatedAt: at(PROGRESS_STALE_AFTER_MS + 1), nowMs: now }), 'stale', 'an overdue refresh')
  assert.equal(resourceFreshness({ hasData: true, error: new Error('down'), updatedAt: at(1_000), nowMs: now }), 'stale', 'a failed refresh')
  assert.equal(resourceFreshness({ hasData: true, updatedAt: '', nowMs: now }), 'stale', 'no known success time')
})

test('a selected workspace keeps its last progress after a failed refresh, labelled stale, and recovers on retry', async () => {
  const harness = await mount('http://localhost/app?workspaceId=busy#home')
  try {
    assert.match(harness.text(), /33% done: 1 of 3 executable leaves/)
    assert.equal(staleNotice(harness), null, 'a fresh first load is current')

    await failRefresh(harness, scopeDataKey('work', 'steady'), 'another scope failed')
    assert.equal(staleNotice(harness), null, 'a failure for another workspace never marks this one stale')

    await failRefresh(harness, scopeDataKey('work', 'busy'), 'graph unavailable')
    const notice = staleNotice(harness)
    assert.ok(notice, 'the failed refresh is explicit')
    assert.equal(notice!.getAttribute('role'), 'alert')
    assert.match(notice!.textContent ?? '', /Last successful data from .+ shown\. Refresh failed: graph unavailable\./)
    assert.match(harness.text(), /33% done: 1 of 3 executable leaves/, 'the last counts stay visible, labelled')

    await clickRetry(harness, notice!)
    assert.equal(staleNotice(harness), null, 'a successful retry makes progress current again')
    assert.match(harness.text(), /33% done: 1 of 3 executable leaves/)
  } finally {
    harness.restore()
  }
})

test('All-mode progress after a failed summaries refresh is labelled stale and recovers automatically', async () => {
  const harness = await mount('http://localhost/app#home')
  try {
    assert.deepEqual(rowNames(harness), ['Workspace busy', 'Workspace steady'])
    assert.equal(staleNotice(harness), null)

    await failRefresh(harness, 'cockpit-summaries:work', 'summaries unavailable')
    const notice = staleNotice(harness)
    assert.ok(notice, 'retained totals are not presented as current')
    assert.match(notice!.textContent ?? '', /Refresh failed: summaries unavailable\./)
    assert.deepEqual(rowNames(harness), ['Workspace busy', 'Workspace steady'], 'the last rows stay visible')

    await act(async () => {
      await fetchResource('cockpit-summaries:work', async () => ({ ok: true, namespace: 'work', summaries }), { retry: 0 })
    })
    await harness.flush()
    assert.equal(staleNotice(harness), null, 'the next successful refresh clears the label without user action')
  } finally {
    harness.restore()
  }
})

test('a failure stays labelled while the next refresh is in flight, in both progress bands, until it succeeds', async () => {
  for (const [url, key] of [
    ['http://localhost/app?workspaceId=busy#home', scopeDataKey('work', 'busy')],
    ['http://localhost/app#home', 'cockpit-summaries:work']
  ] as const) {
    const harness = await mount(url)
    try {
      await failRefresh(harness, key, 'backend unreachable')
      assert.ok(staleNotice(harness), `${key}: the failure is labelled`)

      let reject!: (error: Error) => void
      let pending!: Promise<unknown>
      await act(async () => { pending = fetchResource(key, () => new Promise((_, fail) => { reject = fail }), { retry: 0 }).catch(() => undefined) })
      await harness.flush()
      const notice = staleNotice(harness)
      assert.ok(notice, `${key}: an in-flight refresh after a failure never makes the retained counts look current`)
      assert.match(notice!.textContent ?? '', /Refresh failed: backend unreachable\./)

      await act(async () => { reject(new Error('still unreachable')); await pending })
      await harness.flush()
      assert.match(staleNotice(harness)?.textContent ?? '', /Refresh failed: still unreachable\./, `${key}: the in-flight refresh failing stays labelled`)
    } finally {
      harness.restore()
    }
  }
})

test('All-mode stale notice names the resource that failed and its own last success time', async () => {
  const harness = await mount('http://localhost/app#home')
  try {
    const attentionKey = 'attention:work:all'
    await failRefresh(harness, attentionKey, 'attention unavailable')
    const notice = staleNotice(harness)
    assert.ok(notice, 'a failed attention refresh also labels All progress')
    assert.match(notice!.textContent ?? '', /Refresh failed: attention unavailable\./, 'the error is the failing resource\'s, not the healthy one\'s')
  } finally {
    harness.restore()
  }
})
