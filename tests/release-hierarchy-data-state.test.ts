// Mounted App regressions for L3 scope/navigation and graph pending/error/empty states.
// Adapted from independent QA385 evidence; the original failing assertions are retained.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { App } from '../web/src/App.js'
import { activeNavTrail, navigationGroups, workspaceIdFromRoute, workspaceRoute, workspaceViewFromRoute } from '../web/src/shared/navigation.js'
import { boardPreviewLanes } from '../web/src/workspaces/boardPreview.js'
import type { TaskNode } from '../web/src/types.js'
import type { AttentionSignal } from '../web/src/cockpit/types.js'

(globalThis as typeof globalThis & {
  React: typeof React
}).React = React
function task(overrides: Partial<TaskNode>): TaskNode {
  return {
    id: 'task-0',
    listId: 'work::workspace-workspace-a',
    title: 'Task',
    status: 'ready',
    priority: 2,
    complexity: 1,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    dependsOn: [],
    blockedBy: [],
    isReady: true,
    ...overrides
  }
}
// ---- mounted App ----------------------------------------------------------------------------
const workspaceA = {
  id: 'workspace-a', title: 'Workspace A', namespace: 'work', paths: ['/tmp/workspace-a'],
  status: 'active', leadState: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01'
}
const workspaceB = { ...workspaceA, id: 'workspace-b', title: 'Workspace B', paths: ['/tmp/workspace-b'] }
const boardTasks = [
  task({ id: 'task-ready', title: 'Ready card', status: 'ready', priority: 1 }),
  task({ id: 'task-blocked', title: 'Blocked card', status: 'blocked' })
]
let attentionSignals: AttentionSignal[] = []
let openFindings: Array<Record<string, unknown>> = []
let summaryTaskCounts: Record<string, number> = { total: 2, inProgress: 0, readyForReview: 0, blocked: 1, blockedStale: 0, done: 0 }
const resolvedApprovals: Array<{
  approvalId: string
  status: string
}> = []
let graphReleases: Array<Record<string, unknown>> = []
let recentQaResults: Array<Record<string, unknown>> = []
function bootstrapFor(workspace: typeof workspaceA) {
  return {
    workspace, agents: [], roleBriefs: [], consistencyChecks: [],
    tasks: { assignedToMe: [], readyForMyRoles: {}, blockedRelevant: [] },
    reviews: { openFindings }, qa: { recentResults: recentQaResults },
    brief: { blockers: [], openFindings: [], qaSignals: [], memoryHighlights: [], text: 'brief' }
  }
}
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
let ownGraphMode = 'normal'
let ownResolveGraph: ((response: Response) => void) | undefined
let ownReleaseMode = 'normal'
let ownResolveReleases: ((response: Response) => void) | undefined
async function fetchMock(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input)
  if (url.startsWith('/api/approvals/history?'))
    return jsonResponse({ ok: true, namespace: 'work', items: [], total: 0, hasMore: false })
  if (url.startsWith('/api/tasks/graph?') && ownGraphMode === 'fail')
    throw new Error('Isolated graph failure')
  if (url.startsWith('/api/tasks/graph?') && ownGraphMode === 'pending')
    return await new Promise<Response>((resolve) => { ownResolveGraph = resolve })
  if (url.startsWith('/api/releases?') && ownReleaseMode === 'fail')
    throw new Error('Isolated release service failure')
  if (url.startsWith('/api/releases?') && ownReleaseMode === 'pending')
    return await new Promise<Response>((resolve) => { ownResolveReleases = resolve })
  if (url.startsWith('/api/releases?'))
    return jsonResponse({ releases: graphReleases })
  if (url.startsWith('/api/tasks/lists?'))
    return jsonResponse({ items: [{ id: 'work::workspace-workspace-a', title: 'Workspace A tasks' }] })
  if (url.startsWith('/api/tasks/resolve?'))
    return jsonResponse({ ok: true, namespace: 'work', candidates: [] })
  if (url.startsWith('/api/reviews/findings?'))
    return jsonResponse({ findings: [] })
  if (url.startsWith('/api/qa/results?'))
    return jsonResponse({ results: [] })
  if (url.startsWith('/api/tasks/events?'))
    return jsonResponse({ items: [] })
  if (url.startsWith('/api/tasks/timeline?'))
    return jsonResponse({ timeline: null })
  if (url === '/api/operator-actions/resolve') {
    resolvedApprovals.push(JSON.parse(String(init?.body)))
    return jsonResponse({ ok: true })
  }
  if (url === '/api/config') {
    return jsonResponse({ ok: true, namespace: 'work', defaultNamespace: 'work', namespaces: ['work'], humanName: 'Operator', channel: {} })
  }
  if (url.startsWith('/api/workspaces?'))
    return jsonResponse({ workspaces: [workspaceA, workspaceB] })
  if (url.startsWith('/api/workspaces/summaries?')) {
    return jsonResponse({
      summaries: [workspaceA, workspaceB].map((workspace) => ({
        workspace,
        taskCounts: summaryTaskCounts,
        openFindingsCount: openFindings.length,
        openFindingsRawCount: openFindings.length,
        agentCount: 1
      }))
    })
  }
  if (url.startsWith('/api/workspaces/bootstrap?')) {
    const id = new URL(url, 'http://localhost').searchParams.get('workspaceId')
    return jsonResponse({ bootstrap: bootstrapFor(id === 'workspace-b' ? workspaceB : workspaceA) })
  }
  if (url.startsWith('/api/repositories/review?'))
    return jsonResponse({ repositories: [{
          path: '/tmp', workspaces: [
            { ...workspaceA, graph: { tasks: boardTasks, dependencies: [] } },
            { ...workspaceB, graph: { tasks: [task({ id: 'other-workspace-review', title: 'Other workspace review sentinel', status: 'ready_for_review' })], dependencies: [] } }
          ]
        }] })
  if (url.startsWith('/api/tasks/graph?'))
    return jsonResponse({ graph: { tasks: boardTasks, dependencies: [], releases: graphReleases }, events: [] })
  if (url.startsWith('/api/workspaces/sessions?'))
    return jsonResponse({ sessions: [] })
  if (url.startsWith('/api/workspaces/lead-transitions?'))
    return jsonResponse({ transitions: [] })
  if (url.startsWith('/api/workflows/roster?'))
    return jsonResponse({ roster: [] })
  if (url.startsWith('/api/channels/history?'))
    return jsonResponse({ items: [] })
  if (url.startsWith('/api/admin/agent-family-availability?'))
    return jsonResponse({ workspaceId: new URL(url, 'http://localhost').searchParams.get('workspaceId'), families: [] })
  if (url.startsWith('/api/workspace-groups'))
    return jsonResponse({ groups: [] })
  if (url.startsWith('/api/attention?'))
    return jsonResponse({ signals: attentionSignals, events: [] })
  // Cockpit and other surfaces may poll more; an empty object keeps them quiet without an API.
  return jsonResponse({})
}
class EventSourceStub {
  onopen?: () => void
  onerror?: () => void
  onmessage?: (event: {
    data: string
  }) => void
  addEventListener() { }
  removeEventListener() { }
  close() { }
}
// Captures the shell's observer so a test can report the header switcher leaving/entering view.
const observers: Array<{
  callback: (entries: Array<{
    isIntersecting: boolean
  }>) => void
}> = []
class FakeIntersectionObserver {
  constructor(public callback: (entries: Array<{
    isIntersecting: boolean
  }>) => void) {
    observers.push(this)
  }
  observe() { }
  disconnect() { }
}
// JSDOM has no layout observer. TaskList performs its initial measurement itself;
// this fixture only needs the browser subscription to be available and disposable.
class FakeResizeObserver {
  observe() { }
  disconnect() { }
}
type Mounted = {
  dom: JSDOM
  root: Root
  doc: Document
  restore: () => Promise<void>
}
/** `rememberedScope` is the last picker choice a previous visit stored ('all' for All workspaces). */
async function mountApp(url: string, { rememberedScope, storage = {} }: {
  rememberedScope?: string
  storage?: Record<string, string>
} = {}): Promise<Mounted> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  if (rememberedScope)
    dom.window.localStorage.setItem('codorq-workspace-scope.work', rememberedScope)
  for (const [key, value] of Object.entries(storage))
    dom.window.localStorage.setItem(key, value)
  const globals = ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'HTMLSelectElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'EventSource', 'IntersectionObserver', 'ResizeObserver', 'requestAnimationFrame', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  observers.length = 0
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    localStorage: { configurable: true, writable: true, value: dom.window.localStorage },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    HTMLSelectElement: { configurable: true, writable: true, value: dom.window.HTMLSelectElement },
    Node: { configurable: true, writable: true, value: dom.window.Node },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    KeyboardEvent: { configurable: true, writable: true, value: dom.window.KeyboardEvent },
    EventSource: { configurable: true, writable: true, value: EventSourceStub },
    IntersectionObserver: { configurable: true, writable: true, value: FakeIntersectionObserver },
    ResizeObserver: { configurable: true, writable: true, value: FakeResizeObserver },
    requestAnimationFrame: { configurable: true, writable: true, value: (callback: () => void) => setTimeout(callback, 0) },
    fetch: { configurable: true, writable: true, value: fetchMock },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(React.createElement(App)) })
  await flush()
  const restore = async () => {
    await act(async () => root.unmount())
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor)
        Object.defineProperty(globalThis, key, descriptor)
      else
        Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
  return { dom, root, doc: dom.window.document, restore }
}
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await Promise.resolve()
    })
  }
}
async function click(element: Element, init: MouseEventInit = {}): Promise<boolean> {
  let notPrevented = true
  await act(async () => {
    const view = element.ownerDocument.defaultView!
    notPrevented = element.dispatchEvent(new view.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }))
  })
  await flush()
  return notPrevented
}
async function goBack(dom: JSDOM): Promise<void> {
  await act(async () => {
    dom.window.history.back()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  await flush()
}
async function goForward(dom: JSDOM): Promise<void> {
  await act(async () => {
    dom.window.history.forward()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  await flush()
}
function viewHeading(doc: Document): string {
  return doc.querySelector('.workspace-view-head h2')?.textContent || ''
}
function currentNavLabels(doc: Document): string[] {
  return [...doc.querySelectorAll('#app-nav [aria-current="page"]')].map((link) => link.childNodes[0]?.textContent || '')
}
// Text a sighted operator reads outside form controls: a <select> keeps every option in its
// textContent, so the one switcher would otherwise be counted as many labels.
function visibleTextOutsideControls(doc: Document): string {
  const clone = doc.body.cloneNode(true) as HTMLElement
  clone.querySelectorAll('select, [hidden], .visually-hidden').forEach((node) => node.remove())
  return clone.textContent || ''
}
// ---- Release-scoped Overview (task 857df59c) ------------------------------------------------
const releaseFixtures = [
  { id: 'rel-05', workspaceId: 'workspace-a', name: '0.5', rank: 1, state: 'active', revision: 1 },
  { id: 'rel-10', workspaceId: 'workspace-a', name: '1.0', rank: 2, state: 'planned', revision: 1 }
]
const releaseTasks = [
  task({ id: 'summary-05', title: '0.5 summary', status: 'in_progress', releaseId: 'rel-05', metadata: { isSummaryTask: true } }),
  // Inherits 0.5 from its root even though its own row carries no releaseId.
  task({ id: 'child-05', title: '0.5 blocked child', status: 'blocked', metadata: { parentTaskId: 'summary-05' } }),
  task({ id: 'task-10', title: '1.0 review card', status: 'ready_for_review', releaseId: 'rel-10' }),
  task({ id: 'task-unassigned', title: 'Unassigned blocked card', status: 'blocked' })
]
async function withReleaseFixtures(run: () => Promise<void>) {
  const originalTasks = [...boardTasks]
  const originalCounts = summaryTaskCounts
  boardTasks.splice(0, boardTasks.length, ...releaseTasks)
  graphReleases = releaseFixtures
  summaryTaskCounts = { total: 4, inProgress: 1, readyForReview: 1, blocked: 2, blockedStale: 0, done: 0 }
  openFindings = [
    { id: 'finding-05', taskId: 'child-05', severity: 'high', category: 'bug', status: 'open', title: 'Finding on 0.5', detail: 'd', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    { id: 'finding-10', taskId: 'task-10', severity: 'high', category: 'bug', status: 'open', title: 'Finding on 1.0', detail: 'd', createdAt: '2026-01-01', updatedAt: '2026-01-01' }
  ]
  const signal = (id: string, overrides: Partial<AttentionSignal>): AttentionSignal => ({
    id, category: 'human_requested', severity: 'high', workspaceId: 'workspace-a',
    subject: { kind: 'task', id, label: `Task ${id}` }, taskId: id, reason: 'Decide',
    detectedAt: '2026-09-26T00:00:00Z', requiresOperator: true, leadActionable: false, ...overrides
  })
  attentionSignals = [
    signal('task-10', { requestedAction: 'Decide 1.0 scope' }),
    signal('child-05', { requestedAction: 'Decide 0.5 blocker' }),
    signal('agent-approval', { subject: { kind: 'agent', id: 'agent-1', label: 'Agent one' }, taskId: undefined, requestedAction: 'Approve agent command', approval: { id: 'approval-agent' } })
  ]
  try {
    await run()
  }
  finally {
    boardTasks.splice(0, boardTasks.length, ...originalTasks)
    graphReleases = []
    summaryTaskCounts = originalCounts
    openFindings = []
    attentionSignals = []
  }
}
function kpiFigures(doc: Document): Record<string, string | undefined> {
  return Object.fromEntries([...doc.querySelectorAll<HTMLElement>('.kpi-strip > *')]
    .map((tile) => [tile.querySelector('.kpi-label')?.textContent || '', tile.querySelector('.kpi-value')?.textContent || undefined]))
}
async function chooseScope(doc: Document, value: string) {
  const select = doc.querySelector<HTMLSelectElement>('#release-scope-picker')!
  await act(async () => {
    select.value = value
    select.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }))
  })
  await flush()
}
test('own L3: blocked drilldown scope, exact leaf list, Back/Forward and reload', async () => {
  await withReleaseFixtures(async () => {
    boardTasks.push(task({ id: 'ready-sibling', title: 'Unrelated ready sibling', status: 'ready', metadata: { parentTaskId: 'summary-05' } }))
    const mounted = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#home')
    let destination = ''
    try {
      const { doc, dom } = mounted
      const origin = dom.window.location.href
      const tile = doc.querySelector<HTMLAnchorElement>('.cockpit-flow-kpis a[aria-label="1 blocked, open in Tasks"]')!
      assert.ok(tile, doc.body.textContent || 'missing body')
      const href = new URL(tile.href)
      assert.equal(href.hash, '#tasks', 'the KPI links to the exact counted leaves in the task List')
      for (const [key, value] of Object.entries({ workspaceId: 'workspace-a', release: 'rel-05', taskStatus: 'blocked', taskExcludeTags: 'all', taskRows: 'leaves' })) {
        assert.equal(href.searchParams.get(key), value, `link ${key}`)
      }
      await click(tile)
      const url = new URL(dom.window.location.href)
      assert.equal(url.hash, href.hash)
      assert.equal(url.searchParams.get('view'), 'triage', 'release-scoped leaf drilldowns stay in List rather than Releases')
      for (const key of ['workspaceId', 'release', 'taskStatus', 'taskExcludeTags', 'taskRows']) {
        assert.equal(url.searchParams.get(key), href.searchParams.get(key), `click preserves link ${key}`)
      }
      assert.equal(url.searchParams.get('release'), 'rel-05')
      assert.equal(url.searchParams.get('taskStatus'), 'blocked')
      assert.equal(url.searchParams.get('workspaceId'), 'workspace-a')
      const text = visibleTextOutsideControls(doc)
      assert.match(text, /0.5 blocked child/)
      assert.doesNotMatch(text, /Unrelated ready sibling|1.0 review card|Unassigned blocked card/)
      assert.deepEqual([...doc.querySelectorAll<HTMLElement>('.task-list-scroll [data-task-id]')].map(row => row.dataset.taskId), ['child-05'],
        'the leaf List contains exactly the counted child, without a grouping context row')
      destination = dom.window.location.href
      await goBack(dom)
      assert.equal(dom.window.location.href, origin)
      assert.equal(doc.querySelector('.cockpit-page-title')?.textContent, 'Cockpit')
      await goForward(dom)
      assert.equal(dom.window.location.href, destination)
    }
    finally {
      await mounted.restore()
    }
    const reloaded = await mountApp(destination)
    try {
      assert.match(visibleTextOutsideControls(reloaded.doc), /0.5 blocked child/)
      assert.doesNotMatch(visibleTextOutsideControls(reloaded.doc), /Unrelated ready sibling|1.0 review card|Unassigned blocked card/)
      assert.deepEqual([...reloaded.doc.querySelectorAll<HTMLElement>('.task-list-scroll [data-task-id]')].map(row => row.dataset.taskId), ['child-05'])
    }
    finally {
      await reloaded.restore()
    }
  })
})
test('out-of-release deep link offers an explicit scope recovery and preserves the filtered list', async () => {
  await withReleaseFixtures(async () => {
    const href = 'http://localhost/app?workspaceId=workspace-a&release=rel-05&view=triage&taskStatus=ready_for_review&taskExcludeTags=all#tasks/task-10'
    const first = await mountApp(href)
    try {
      const warning = first.doc.querySelector('.task-inspector-out-of-view')!
      assert.match(warning.textContent || '', /outside the selected release scope/)
      assert.doesNotMatch(warning.textContent || '', /Clear filters/)
      const back = [...warning.querySelectorAll('button')].find(button => button.textContent === 'Back to filtered list')!
      assert.ok(back)
      await click(back)
      assert.equal(new URL(first.dom.window.location.href).searchParams.get('release'), 'rel-05')
      assert.equal(first.doc.querySelector('.task-list-scroll [data-task-id="task-10"]'), null)
    } finally {
      await first.restore()
    }
    const recovered = await mountApp(href)
    let destination = ''
    try {
      const showAll = [...recovered.doc.querySelectorAll('button')].find(button => button.textContent === 'Show all releases')!
      assert.ok(showAll)
      await click(showAll)
      const url = new URL(recovered.dom.window.location.href)
      assert.equal(url.searchParams.get('release'), 'all', 'scope recovery is explicit and reloadable')
      assert.equal(url.searchParams.get('taskStatus'), 'ready_for_review', 'scope recovery does not clear triage choices')
      assert.equal(url.hash, '#tasks/task-10', 'the selected task stays open')
      assert.equal(recovered.doc.querySelector('.task-inspector-out-of-view'), null)
      destination = url.href
      const back = recovered.doc.querySelector<HTMLAnchorElement>('nav.tasks-tab-breadcrumb a')!
      assert.ok(back)
      await click(back)
      assert.ok(recovered.doc.querySelector('.task-list-scroll [data-task-id="task-10"]'), 'the recovered list contains the selected task')
    } finally {
      await recovered.restore()
    }
    const reloaded = await mountApp(destination)
    try {
      assert.equal(new URL(reloaded.dom.window.location.href).searchParams.get('release'), 'all')
      assert.equal(reloaded.doc.querySelector('.task-inspector-out-of-view'), null)
      assert.match(reloaded.doc.body.textContent || '', /1.0 review card/)
    } finally {
      await reloaded.restore()
    }
  })
})
test('own L3: Cockpit exact task, scoped semantic ancestors, parent Back and Cockpit history', async () => {
  await withReleaseFixtures(async () => {
    attentionSignals = [{ id: 'signal-05', category: 'human_requested', severity: 'high', workspaceId: 'workspace-a', subject: { kind: 'task', id: 'child-05', label: '0.5 blocked child' }, taskId: 'child-05', reason: 'Decide', requestedAction: 'Inspect blocker', detectedAt: '2026-10-07T12:00:00Z', requiresOperator: true, leadActionable: false, primaryAction: { label: 'Open task', route: '/?tab=tasks&taskId=child-05&workspaceId=workspace-a&release=rel-05' } }]
    const m = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#home')
    try {
      const { doc, dom } = m
      const origin = dom.window.location.href
      const open = [...doc.querySelectorAll('button,a')].find(el => el.textContent?.trim() === 'Open action')!
      assert.ok(open, doc.body.textContent || 'missing body')
      await click(open)
      assert.equal(dom.window.location.hash, '#tasks/child-05')
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'rel-05')
      const breadcrumb = doc.querySelector('nav.tasks-tab-breadcrumb[aria-label="Breadcrumb"]')!
      assert.ok(breadcrumb?.querySelector('ol'))
      assert.equal(breadcrumb.querySelector('[aria-current="page"]')?.textContent, '0.5 blocked child')
      const links = [...breadcrumb.querySelectorAll<HTMLAnchorElement>('a')]
      // Task d8c29be5: the trail names the real release between the list and the summary.
      assert.deepEqual(links.map((link) => link.textContent?.trim()), ['← Tasks', '0.5', '0.5 summary'])
      const releaseCrumb = new URL(links[1].href)
      assert.equal(releaseCrumb.hash, '#tasks')
      assert.equal(releaseCrumb.searchParams.get('view'), 'releases')
      assert.equal(releaseCrumb.searchParams.get('release'), 'rel-05')
      assert.equal(releaseCrumb.searchParams.get('workspaceId'), 'workspace-a')
      const parent = links[2]
      assert.equal(new URL(parent.href).hash, '#tasks/summary-05')
      assert.equal(new URL(parent.href).searchParams.get('release'), 'rel-05')
      assert.equal(doc.activeElement?.tagName, 'H3')
      assert.equal(doc.activeElement?.textContent, '0.5 blocked child')
      await click(parent)
      assert.equal(dom.window.location.hash, '#tasks/summary-05')
      await goBack(dom)
      assert.equal(dom.window.location.hash, '#tasks/child-05')
      await goBack(dom)
      assert.equal(dom.window.location.href, origin)
    }
    finally {
      await m.restore()
    }
  })
})
test('legacy task query opens exact detail and preserves unrelated filters on reload', async () => {
  await withReleaseFixtures(async () => {
    const legacy = 'http://localhost/app?workspaceId=workspace-a&taskTimeRange=24h&release=rel-10&taskId=child-05#tasks'
    const m = await mountApp(legacy)
    let canonicalUrl = ''
    try {
      const parsed = new URL(m.dom.window.location.href)
      assert.equal(parsed.hash, '#tasks/child-05')
      assert.equal(parsed.searchParams.get('taskId'), null)
      assert.equal(parsed.searchParams.get('taskTimeRange'), '24h')
      assert.equal(parsed.searchParams.get('release'), 'rel-10')
      assert.equal(parsed.searchParams.get('workspaceId'), 'workspace-a')
      assert.match(visibleTextOutsideControls(m.doc), /0\.5 blocked child/)
      assert.equal(m.doc.querySelector('.task-inspector-title')?.textContent, '0.5 blocked child')
      canonicalUrl = m.dom.window.location.href
    }
    finally {
      await m.restore()
    }
    const reloaded = await mountApp(canonicalUrl)
    try {
      assert.match(visibleTextOutsideControls(reloaded.doc), /0\.5 blocked child/)
      assert.equal(reloaded.dom.window.location.hash, '#tasks/child-05')
      assert.equal(new URL(reloaded.dom.window.location.href).searchParams.get('release'), 'rel-10')
    }
    finally {
      await reloaded.restore()
    }
  })
})
test('own L3: reselecting Releases creates no duplicate history entry', async () => {
  await withReleaseFixtures(async () => {
    const m = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05&taskStatus=blocked#tasks')
    try {
      const link = [...m.doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(a => new URL(a.href).hash === '#tasks/releases')!
      assert.ok(link)
      const len = m.dom.window.history.length
      const origin = m.dom.window.location.href
      await click(link)
      assert.equal(m.dom.window.history.length, len)
      assert.equal(m.dom.window.location.href, origin)
    }
    finally {
      await m.restore()
    }
  })
})
test('own L3: deleted task shows not-found and focuses recovery instead of false selected detail', async () => {
  await withReleaseFixtures(async () => {
    const m = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#tasks/deleted-task')
    try {
      assert.match(visibleTextOutsideControls(m.doc), /No task with ID "deleted-task" was found/)
      assert.doesNotMatch(visibleTextOutsideControls(m.doc), /Loading task/)
      assert.equal(m.doc.activeElement?.getAttribute('role'), 'status')
      assert.equal(m.doc.querySelector('.tasks-tab-breadcrumb [aria-current="page"]'), null)
    }
    finally {
      await m.restore()
    }
  })
})
test('own L3: pending graph and then truly empty release keep loading distinct from empty', async () => {
  await withReleaseFixtures(async () => {
    ownGraphMode = 'pending'
    const m = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#tasks')
    try {
      assert.match(visibleTextOutsideControls(m.doc), /Loading/)
      assert.doesNotMatch(visibleTextOutsideControls(m.doc), /No tasks in this release yet|0 selectable roots/)
      assert.equal(m.doc.querySelector('.release-planning'), null)
      assert.ok(ownResolveGraph)
      // A later graph request can supersede the first pending request during startup. Resolve
      // the current owned request until the UI settles instead of asserting after one timer.
      await act(async () => {
        const deadline = Date.now() + 2000
        while (!m.doc.querySelector('.release-list-empty') && Date.now() < deadline) {
          ownResolveGraph?.(jsonResponse({ graph: { tasks: [], dependencies: [], releases: graphReleases }, events: [] }))
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      })
      assert.match(visibleTextOutsideControls(m.doc), /No tasks in this release yet/)
      assert.doesNotMatch(visibleTextOutsideControls(m.doc), /Loading tasks/)
    }
    finally {
      ownGraphMode = 'normal'
      ownResolveGraph = undefined
      await m.restore()
    }
  })
})
test('release fetch pending and failure never masquerade as an empty release list; Retry recovers', async () => {
  await withReleaseFixtures(async () => {
    ownReleaseMode = 'pending'
    const pending = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#tasks')
    try {
      assert.match(visibleTextOutsideControls(pending.doc), /Loading releases/)
      assert.doesNotMatch(visibleTextOutsideControls(pending.doc), /No releases in this workspace|No tasks in this release|0\/0/)
    }
    finally {
      ownResolveReleases = undefined
      await pending.restore()
    }

    ownReleaseMode = 'fail'
    const m = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#tasks')
    try {
      assert.match(visibleTextOutsideControls(m.doc), /Releases unavailable\. Isolated release service failure/)
      assert.doesNotMatch(visibleTextOutsideControls(m.doc), /No releases in this workspace|No tasks in this release|0\/0/)
      const retry = [...m.doc.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Retry')!
      ownReleaseMode = 'normal'
      await click(retry)
      assert.match(visibleTextOutsideControls(m.doc), /0\.5 blocked child/)
      assert.ok([...m.doc.querySelectorAll('select.release-scope-select option')].some(option => option.textContent?.includes('1.0')), 'other releases remain available in the sole shell selector')
    }
    finally {
      ownReleaseMode = 'normal'
      ownResolveReleases = undefined
      await m.restore()
    }
  })
})
test('own L3: failed graph shows failure instead of claiming a valid empty release', async () => {
  await withReleaseFixtures(async () => {
    ownGraphMode = 'fail'
    const m = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#tasks')
    try {
      assert.match(visibleTextOutsideControls(m.doc), /Isolated graph failure/)
      assert.doesNotMatch(visibleTextOutsideControls(m.doc), /No tasks in this release yet|Loading tasks|0 selectable roots/)
      assert.equal(m.doc.querySelector('.release-planning'), null)
    }
    finally {
      ownGraphMode = 'normal'
      await m.restore()
    }
  })
})
test('L3: failed graph Retry restores the scoped release tree and truthful counts', async () => {
  await withReleaseFixtures(async () => {
    ownGraphMode = 'fail'
    const m = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#tasks')
    try {
      const unavailable = m.doc.querySelector('[role="alert"]')!
      assert.match(unavailable.textContent || '', /Tasks unavailable/)
      const retry = [...unavailable.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Retry')!
      assert.ok(retry)
      ownGraphMode = 'normal'
      await click(retry)
      await flush()
      assert.ok(m.doc.querySelector('.release-planning'))
      assert.doesNotMatch(visibleTextOutsideControls(m.doc), /Tasks unavailable|Isolated graph failure/)
      assert.match(visibleTextOutsideControls(m.doc), /0.5 blocked child/)
      assert.equal(new URL(m.dom.window.location.href).searchParams.get('release'), 'rel-05')
      assert.equal(new URL(m.dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    }
    finally {
      ownGraphMode = 'normal'
      await m.restore()
    }
  })
})
