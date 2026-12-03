// Task 1926fe68 (0.5 UI IA-1): one workspace shell. These tests drive the mounted App through
// JSDOM the way an operator would -- directory, selection, Overview board preview, the full
// Board deep link, back/forward, a missing workspace, the scrolled-header identity handoff and
// the Settings/Menu disclosures -- plus the pure navigation model the shell renders from.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { clearAllResources, scheduleResourceFetch } from '../web/src/lib/resource-cache.js'
import { App } from '../web/src/App.js'
import { WorkspacesTab } from '../web/src/WorkspacesTab.js'
import { TaskQualityActions } from '../web/src/tasks/TaskQualityActions.js'
import {
  activeNavTrail,
  navigationGroups,
  resolveDestinationLocation,
  resolveHashLocation,
  workspaceIdFromRoute,
  workspaceRoute,
  workspaceViewFromRoute
} from '../web/src/shared/navigation.js'
import { SETTINGS_PAGES, settingsHash, WORKSPACE_VIEWS } from '../web/src/shared/destinationRegistry.js'
import { boardPreviewLanes } from '../web/src/workspaces/boardPreview.js'
import type { NamespaceAgentEntry, TaskNode } from '../web/src/types.js'
import type { AttentionSignal } from '../web/src/cockpit/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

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

test('workspace routes round-trip ids and views, and Overview keeps the bare legacy route', () => {
  assert.equal(workspaceRoute('workspace-a'), 'workspaces/workspace-a')
  assert.equal(workspaceRoute('workspace-a', 'board'), 'workspaces/workspace-a/board')
  assert.equal(workspaceRoute('a/b c', 'roster'), 'workspaces/a%2Fb%20c/roster')
  // The route helpers read the part after '#workspaces/', as resolveHashLocation returns it.
  assert.equal(workspaceViewFromRoute('workspace-a/board'), 'board')
  assert.equal(workspaceViewFromRoute('workspace-a'), 'metrics')
  assert.equal(workspaceViewFromRoute(''), 'metrics')
  assert.equal(workspaceViewFromRoute('workspace-a/unknown'), 'metrics')
  assert.equal(workspaceIdFromRoute('a%2Fb%20c/roster'), 'a/b c')
  assert.equal(workspaceIdFromRoute(''), '')
})

test('navigation model: unscoped Workspaces is one directory entry, never workspace views', () => {
  const groups = navigationGroups('workspaces', '', '')
  const workspaceGroup = groups.find((group) => group.id === 'workspace')!
  assert.deepEqual(workspaceGroup.items.map((item) => [item.label, item.hash, item.active]), [['Workspaces', 'workspaces', true]])
  assert.equal(workspaceGroup.label, undefined, 'a single directory entry needs no group heading')
  assert.deepEqual(activeNavTrail(groups), ['Workspaces'])

  // Cockpit is the only all-workspaces dashboard and comes first.
  assert.deepEqual(groups[0].items.map((item) => [item.label, item.hash]), [['Cockpit', 'home'], ['Metrics', 'home/metrics'], ['Health', 'home/health']])
  assert.equal(groups[1].id, 'workspace')
  // Global views keep their sections; Workspaces no longer doubles as a Work view.
  const work = groups.find((group) => group.id === 'work')!
  assert.deepEqual(work.items.map((item) => item.label), ['Tasks', 'Plans'])
  assert.equal(work.items[0].description, 'task inventory')
})

test('Tasks navigation owns List, Board, Releases and Review & QA with one route parent', () => {
  const groups = navigationGroups('tasks', '', 'workspace-a')
  const work = groups.find((group) => group.id === 'work')!
  const views = groups.find((group) => group.id === 'task-views')!
  assert.deepEqual(work.items.map((item) => [item.label, item.hash]), [
    ['Workspaces', 'workspaces'], ['Tasks', 'tasks'], ['Plans', 'plans']
  ])
  assert.deepEqual(views.items.map((item) => [item.label, item.hash, item.active]), [
    ['List', 'tasks', true], ['Board', 'tasks/board', false],
    ['Releases', 'tasks/releases', false], ['Review & QA', 'tasks/review', false]
  ])
  assert.deepEqual(activeNavTrail(navigationGroups('tasks', 'board', 'workspace-a')), ['Work', 'Tasks', 'Board'])
  assert.deepEqual(activeNavTrail(navigationGroups('tasks', 'releases', 'workspace-a')), ['Work', 'Tasks', 'Releases'])
  assert.deepEqual(activeNavTrail(navigationGroups('tasks', 'review', 'workspace-a')), ['Work', 'Tasks', 'Review & QA'])
})

test('legacy Task flow and Review routes resolve to Tasks subviews', () => {
  assert.deepEqual(resolveHashLocation('#home/board'), {
    tab: 'tasks', route: 'board', canonicalHash: 'home/board', needsRewrite: false
  })
  assert.deepEqual(resolveHashLocation('#review'), {
    tab: 'tasks', route: 'review', canonicalHash: 'tasks/review', needsRewrite: true
  })
  assert.deepEqual(resolveHashLocation('#review/task-ready'), {
    tab: 'tasks', route: 'review', canonicalHash: 'tasks/review', needsRewrite: true
  })
  assert.equal(resolveHashLocation('#workspaces/workspace-a/board').canonicalHash, 'workspaces/workspace-a/board')
  assert.deepEqual(resolveHashLocation('#tasks/releases'), {
    tab: 'tasks', route: 'releases', canonicalHash: 'tasks/releases', needsRewrite: false
  })
})

test('navigation model: a selected workspace exposes its own deep-linkable views', () => {
  const groups = navigationGroups('workspaces', 'workspace-a/board', 'workspace-a')
  const workspaceGroup = groups.find((group) => group.id === 'workspace')!
  assert.equal(workspaceGroup.label, 'Workspace')
  assert.deepEqual(workspaceGroup.items.map((item) => item.hash), [
    'workspaces/workspace-a/memory',
    'workspaces/workspace-a/conversation',
    'workspaces/workspace-a/control'
  ])
  assert.deepEqual(workspaceGroup.items.filter((item) => item.active), [])
  assert.deepEqual(activeNavTrail(groups), ['Work', 'Tasks', 'Board'])
  // The trail never echoes the workspace name; the switcher is its one visible label.
  assert.ok(!activeNavTrail(groups).includes('workspace-a'))

  // Tasks stays the inventory under Work even while a workspace is selected.
  assert.deepEqual(activeNavTrail(navigationGroups('tasks', '', 'workspace-a')), ['Work', 'Tasks', 'List'])
  assert.deepEqual(activeNavTrail(navigationGroups('cockpit', '', 'workspace-a')), ['Cockpit'])
  assert.deepEqual(activeNavTrail(navigationGroups('channels', '', '')), ['Agents', 'Messages'])
})

test('navigation model: the two Memory entries carry distinct labels and scopes on unchanged routes', () => {
  const groups = navigationGroups('memory', '', 'workspace-a')
  const items = groups.flatMap((group) => group.items)
  const explorer = items.find((item) => item.hash === 'memory')!
  const workspaceMemory = items.find((item) => item.hash === 'workspaces/workspace-a/memory')!

  assert.equal(explorer.label, 'Memory explorer')
  assert.equal(explorer.description, 'all workspaces and global memory')
  assert.equal(workspaceMemory.label, 'Memory & briefs')
  assert.equal(workspaceMemory.description, 'selected workspace memory and living brief')
  assert.equal(items.filter((item) => item.label === 'Memory').length, 0, 'no bare, ambiguous Memory label remains')

  assert.equal(explorer.active, true)
  assert.equal(workspaceMemory.active, false)
  assert.deepEqual(activeNavTrail(groups), ['Knowledge', 'Memory explorer'])

  const workspaceGroups = navigationGroups('workspaces', 'workspace-a/memory', 'workspace-a')
  assert.deepEqual(activeNavTrail(workspaceGroups), ['Workspaces', 'Memory & briefs'])
  assert.equal(workspaceGroups.flatMap((group) => group.items).find((item) => item.hash === 'memory')!.active, false)
})

test('25cce756: destinationRegistry and visible navigation list each destination once, and aliases preserve scope', () => {
  for (const scope of ['', 'workspace-a']) {
    const items = navigationGroups('home', '', scope).flatMap((group) => group.items)
    const labels = items.map((item) => item.label)
    const hashes = items.map((item) => item.hash)
    assert.equal(new Set(labels).size, labels.length, `duplicate visible labels for scope=${scope}: ${labels.join(', ')}`)
    assert.equal(new Set(hashes).size, hashes.length, `duplicate visible hashes for scope=${scope}: ${hashes.join(', ')}`)
  }

  // Registry deduplication: Conversation and Task flow live in their single canonical places, not in both COCKPIT_PAGES and WORKSPACE_VIEWS.
  assert.deepEqual(WORKSPACE_VIEWS.map((entry) => entry.view), ['memory', 'conversation', 'control'])

  // Removed aliases redirect to the single remaining destination while preserving workspace and release scope.
  const scopedUrl = new URL('http://localhost/app?namespace=work&workspaceId=workspace-a&release=rel-1#home')
  const convRedirect = resolveDestinationLocation(scopedUrl, 'home/conversation')
  assert.equal(convRedirect.canonicalTab, 'workspaces')
  assert.equal(convRedirect.canonicalHash, 'workspaces/workspace-a/conversation')
  assert.equal(convRedirect.url.searchParams.get('workspaceId'), 'workspace-a')
  assert.equal(convRedirect.url.searchParams.get('release'), 'rel-1')

  const cockpitConvRedirect = resolveDestinationLocation(scopedUrl, 'cockpit/conversation')
  assert.equal(cockpitConvRedirect.canonicalHash, 'workspaces/workspace-a/conversation')
  assert.equal(cockpitConvRedirect.url.searchParams.get('release'), 'rel-1')

  const rosterRedirect = resolveDestinationLocation(scopedUrl, 'workspaces/workspace-b/roster')
  assert.equal(rosterRedirect.canonicalTab, 'agents')
  assert.equal(rosterRedirect.canonicalHash, 'agents')
  assert.equal(rosterRedirect.url.searchParams.get('workspaceId'), 'workspace-b')
  assert.equal(rosterRedirect.url.searchParams.get('release'), 'rel-1')

  const metricsRedirect = resolveDestinationLocation(scopedUrl, 'workspaces/workspace-b/metrics')
  assert.equal(metricsRedirect.canonicalTab, 'home')
  assert.equal(metricsRedirect.canonicalHash, 'home/metrics')
  assert.equal(metricsRedirect.url.searchParams.get('workspaceId'), 'workspace-b')
  assert.equal(metricsRedirect.url.searchParams.get('release'), 'rel-1')
})

test('board preview groups statuses into the seven release-gate lanes', () => {
  const lanes = boardPreviewLanes([
    task({ id: 'd', status: 'draft', priority: 3 }),
    task({ id: 'r', status: 'ready', priority: 1 }),
    task({ id: 'r2', status: 'ready', priority: 2 }),
    task({ id: 'p', status: 'in_progress' }),
    task({ id: 'b', status: 'blocked' }),
    task({ id: 'cr', status: 'changes_required' }),
    task({ id: 'qf', status: 'qa_failed' }),
    task({ id: 't', status: 'tested' }),
    task({ id: 'done', status: 'done' }),
    task({ id: 'x', status: 'cancelled' })
  ])
  assert.deepEqual(lanes.map((lane) => [lane.id, lane.count]), [
    ['backlog', 3], ['in_progress', 1], ['blocked', 1], ['review', 1], ['qa', 1], ['integration', 1], ['completed', 2]
  ])
  assert.deepEqual(lanes[0].tasks.map((entry) => entry.id), ['r', 'r2'], 'highest priority first, capped at two')
  assert.deepEqual(lanes[5].tasks.map((entry) => entry.id), ['t'], 'tested work awaits integration, not completion')
  assert.deepEqual(lanes[6].tasks, [], 'Completed stays a count')
})

test('legacy Roster aliases carry encoded path scope and preserve unrelated destination state', () => {
  const legacy = 'workspaces/a%2Fb%20c/roster'
  assert.deepEqual(resolveHashLocation(`#${legacy}`), {
    tab: 'agents', route: '', canonicalHash: 'agents', needsRewrite: true, workspaceId: 'a/b c'
  })
  const destination = resolveDestinationLocation(new URL('http://localhost/app?namespace=work&groupId=team&workspaceId=other&filter=stale#home'), legacy)
  assert.equal(destination.url.hash, '#agents')
  assert.equal(destination.url.searchParams.get('workspaceId'), 'a/b c')
  assert.equal(destination.url.searchParams.get('namespace'), 'work')
  assert.equal(destination.url.searchParams.get('groupId'), 'team')
  assert.equal(destination.url.searchParams.get('filter'), 'stale')
  for (const scope of ['', 'a/b c']) {
    const roster = navigationGroups('agents', '', scope).flatMap(group => group.items).filter(item => item.label === 'Roster')
    assert.equal(roster.length, 1)
    assert.equal(roster[0].hash, 'agents')
    assert.equal(roster[0].active, true)
  }
})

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
let attentionGeneratedAt: string | undefined
let channelHistory: Array<{ topic: string; sender: string; timestamp: string; message: string }> = []
let familyHoldResponder: ((url: URL) => Response) | null = null
let bootstrapGate: Promise<void> | null = null
let workspaceListGate: Promise<void> | null = null
let openFindings: Array<Record<string, unknown>> = []
let findingsReadFails = false
let summaryTaskCounts: Record<string, number> = { total: 2, inProgress: 0, readyForReview: 0, blocked: 1, blockedStale: 0, done: 0 }
let workspaceGroups: Array<{ id: string; title: string; memberWorkspaceIds: string[] }> = []
const scopeRequests: string[] = []
const resolvedApprovals: Array<{ approvalId: string; status: string }> = []
let graphResponder: ((url: URL) => Promise<Response>) | null = null
let graphReleases: Array<Record<string, unknown>> = []
let recentQaResults: Array<Record<string, unknown>> = []
let rosterTerminalSessions: Array<Record<string, unknown>> = []
let rosterMockWrites: Array<{ url: string; body: unknown }> | null = null
let canonicalRosterResponder: ((url: URL, init?: RequestInit) => Promise<Response>) | null = null

let bootstrapOverrides: Record<string, unknown> = {}
let qualityResponder: ((url: URL, init?: RequestInit) => Response | Promise<Response>) | null = null

function bootstrapFor(workspace: typeof workspaceA) {
  return {
    workspace, agents: [], roleBriefs: [], consistencyChecks: [],
    tasks: { assignedToMe: [], readyForMyRoles: {}, blockedRelevant: [] },
    reviews: { openFindings: openFindings.slice(0, 50) }, qa: { recentResults: recentQaResults },
    brief: { blockers: [], openFindings: [], qaSignals: [], memoryHighlights: [], text: 'brief' },
    ...bootstrapOverrides
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function fetchMock(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input)
  scopeRequests.push(url)
  if (canonicalRosterResponder) return canonicalRosterResponder(new URL(url, 'http://localhost'), init)
  if (rosterMockWrites && init?.method && init.method !== 'GET') {
    rosterMockWrites.push({ url, body: JSON.parse(String(init.body)) })
    return jsonResponse({ ok: true })
  }
  if (qualityResponder && /\/api\/(qa\/results|reviews\/findings|workspaces\/agents)/.test(url)) return qualityResponder(new URL(url, 'http://localhost'), init)
  if (url.startsWith('/api/reviews/findings?')) return findingsReadFails
    ? jsonResponse({ ok: false, error: 'Findings unavailable' }, 503)
    : jsonResponse({ ok: true, findings: openFindings })
  if (url.startsWith('/api/approvals/history?'))
    return jsonResponse({ ok: true, namespace: 'work', items: [], total: 0, hasMore: false })
  if (url === '/api/operator-actions/resolve') {
    resolvedApprovals.push(JSON.parse(String(init?.body)))
    return jsonResponse({ ok: true })
  }
  if (url === '/api/workspace-groups') return jsonResponse({ ok: true, groups: workspaceGroups })
  if (url === '/api/config') {
    return jsonResponse({ ok: true, namespace: 'work', defaultNamespace: 'work', namespaces: ['work'], humanName: 'Operator', channel: {} })
  }
  if (url.startsWith('/api/releases?')) {
    const workspaceId = new URL(url, 'http://localhost').searchParams.get('workspaceId')
    return jsonResponse({ releases: graphReleases.filter(release => release.workspaceId === workspaceId) })
  }
  if (url.startsWith('/api/tasks/lists?')) {
    return jsonResponse({ items: [workspaceA, workspaceB].map(workspace => ({
      id: `work::workspace-${workspace.id}`, title: workspace.title,
      createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
      metadata: { namespace: 'work', workspaceId: workspace.id }
    })), total: 2, hasMore: false })
  }
  if (url.startsWith('/api/workspaces?')) {
    if (workspaceListGate) await workspaceListGate
    return jsonResponse({ workspaces: [workspaceA, workspaceB] })
  }
  if (url.startsWith('/api/workspaces/summaries?')) {
    return jsonResponse({
      namespace: 'work',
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
    if (bootstrapGate) await bootstrapGate
    const id = new URL(url, 'http://localhost').searchParams.get('workspaceId')
    if (id !== 'workspace-a' && id !== 'workspace-b') return jsonResponse({ ok: false, error: 'Workspace not found.' }, 404)
    return jsonResponse({ bootstrap: bootstrapFor(id === 'workspace-b' ? workspaceB : workspaceA) })
  }
  if (url.startsWith('/api/repositories/review?')) return jsonResponse({ repositories: [{
    path: '/tmp', workspaces: [
      { ...workspaceA, graph: { tasks: boardTasks, dependencies: [] } },
      { ...workspaceB, graph: { tasks: [task({ id: 'other-workspace-review', title: 'Other workspace review sentinel', status: 'ready_for_review' })], dependencies: [] } }
    ]
  }] })
  if (url.startsWith('/api/tasks/get?')) return jsonResponse({ ok: true, task: boardTasks.find((task) => task.id === new URL(url, 'http://localhost').searchParams.get('taskId')) })
  if (url.startsWith('/api/tasks/graph?') && graphResponder) return graphResponder(new URL(url, 'http://localhost'))
  if (url.startsWith('/api/tasks/graph?')) return jsonResponse({ graph: { tasks: boardTasks, dependencies: [], releases: graphReleases }, events: [] })
  if (url.startsWith('/api/workspaces/agents?')) return jsonResponse({ ok: true, agents: [] })
  if (url.startsWith('/api/workspaces/sessions?')) return jsonResponse({ sessions: rosterTerminalSessions })
  if (url.startsWith('/api/workspaces/lead-transitions?')) return jsonResponse({ transitions: [] })
  if (url.startsWith('/api/workflows/roster?')) return jsonResponse({ roster: [] })
  if (url.startsWith('/api/channels/history?')) {
    const topic = new URL(url, 'http://localhost').searchParams.get('topic')
    return jsonResponse({ items: channelHistory.filter(entry => !topic || entry.topic === topic), page: 1, totalPages: 1 })
  }
  if (url.startsWith('/api/admin/agent-family-availability?') && familyHoldResponder) return familyHoldResponder(new URL(url, 'http://localhost'))
  if (url.startsWith('/api/admin/agent-family-availability?')) return jsonResponse({ workspaceId: new URL(url, 'http://localhost').searchParams.get('workspaceId'), families: [] })
  if (url.startsWith('/api/attention?')) return jsonResponse({ signals: attentionSignals, events: [], ...(attentionGeneratedAt ? { generatedAt: attentionGeneratedAt } : {}) })
  // Cockpit and other surfaces may poll more; an empty object keeps them quiet without an API.
  return jsonResponse({})
}

const eventSourceStubs = new Set<EventSourceStub>()
class EventSourceStub {
  private listeners = new Map<string, EventListener[]>()
  constructor(readonly url = '') { eventSourceStubs.add(this) }
  onopen?: () => void
  onerror?: () => void
  onmessage?: (event: { data: string }) => void
  addEventListener(type: string, listener: EventListener) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener])
  }
  removeEventListener(type: string, listener: EventListener) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(current => current !== listener))
  }
  emit(type: string, data: string) {
    for (const listener of this.listeners.get(type) || []) listener({ data } as unknown as Event)
  }
  close() { this.listeners.clear(); eventSourceStubs.delete(this) }
}

// Captures the shell's observer so a test can report the header switcher leaving/entering view.
const observers: Array<{ callback: (entries: Array<{ isIntersecting: boolean }>) => void }> = []
class FakeIntersectionObserver {
  constructor(public callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
    observers.push(this)
  }
  observe() {}
  disconnect() {}
}

type RosterCommitObserver = (doc: Document) => void

function RosterCommitBoundary({ observe, children }: { observe: () => void; children: React.ReactNode }) {
  React.useLayoutEffect(observe)
  return children
}

type Mounted = {
  dom: JSDOM
  root: Root
  doc: Document
  restore: () => Promise<void>
  renderCommit?: (observe: RosterCommitObserver) => void
}

/** `rememberedScope` is the last picker choice a previous visit stored ('all' for All workspaces). */
async function mountApp(url: string, { rememberedScope, storage = {}, clipboardWrite, commitObserver }: {
  rememberedScope?: string
  storage?: Record<string, string>
  clipboardWrite?: (value: string) => Promise<void>
  commitObserver?: RosterCommitObserver
} = {}): Promise<Mounted> {
  clearAllResources()
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  const inputProto = dom.window.HTMLElement.prototype as unknown as Record<string, unknown>
  inputProto.attachEvent = () => undefined
  inputProto.detachEvent = () => undefined
  if (rememberedScope) dom.window.localStorage.setItem('codorq-workspace-scope.work', rememberedScope)
  for (const [key, value] of Object.entries(storage)) dom.window.localStorage.setItem(key, value)
  if (clipboardWrite) Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true, value: { writeText: clipboardWrite }
  })
  const globals = ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'HTMLSelectElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'EventSource', 'IntersectionObserver', 'requestAnimationFrame', 'fetch', 'ResizeObserver', 'IS_REACT_ACT_ENVIRONMENT'] as const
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
    ResizeObserver: { configurable: true, writable: true, value: class { observe() {} disconnect() {} } },
    requestAnimationFrame: { configurable: true, writable: true, value: (callback: () => void) => setTimeout(callback, 0) },
    fetch: { configurable: true, writable: true, value: fetchMock },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  // React must detect input-event support against this DOM before the renderer loads.
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root')!)
  const render = (observe = commitObserver) => root.render(commitObserver
    ? React.createElement(RosterCommitBoundary, { observe: () => observe?.(dom.window.document), children: React.createElement(App) })
    : React.createElement(App))
  await act(async () => { render() })
  await flush()
  const restore = async () => {
    await act(async () => root.unmount())
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
  return { dom, root, doc: dom.window.document, restore, renderCommit: commitObserver ? render : undefined }
}

async function waitForRendered(doc: Document, predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}: ${JSON.stringify({
      url: doc.location.href, dom: doc.body.innerHTML.slice(0, 8000), requests: scopeRequests.slice(-20),
      resources: [...doc.querySelectorAll('[role="status"], [role="alert"], [aria-busy="true"]')].map(node => node.textContent)
    })}`)
    await flush()
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await Promise.resolve()
    })
  }
}

test('Roster separates named navigation from scoped startup copy and waits for clipboard success', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#workspaces/workspace-a/roster')
  let resolveWrite!: () => void
  let writes = 0
  let copied = ''
  Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: (value: string) => {
    writes++; copied = value
    return new Promise<void>(resolve => { resolveWrite = resolve })
  } } })
  try {
    const start = doc.querySelector('.start-agent')!
    const button = start.querySelector('button')!
    assert.ok(doc.querySelector('nav[aria-label="Onboarding navigation"] a[href*="control"]'))
    assert.equal(doc.body.textContent!.includes('**Presence Mode**'), false)
    assert.equal(doc.querySelector('.workspace-agents-panel strong')?.textContent, 'Presence Mode')
    button.focus()
    await click(button)
    await click(button)
    assert.equal(writes, 1)
    assert.equal(start.querySelector('[role="status"]'), null)
    assert.match(copied, /workspace-a/)
    await act(async () => { resolveWrite(); await Promise.resolve() })
    await flush()
    assert.equal(start.querySelector('[role="status"]')?.textContent, 'Startup prompt copied to clipboard')
    assert.equal(button.textContent, '⧉ Copied')
    assert.equal(doc.activeElement, button)
  } finally { await restore() }
})

test('failed startup clipboard offers selectable manual prompt without success', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/roster')
  Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied') } } })
  try {
    const start = doc.querySelector('.start-agent')!
    const button = start.querySelector('button')!
    button.focus()
    await click(button)
    assert.match(start.querySelector('[role="alert"]')?.textContent || '', /copy it manually/)
    assert.equal(start.querySelector('[role="status"]'), null)
    const prompt = start.querySelector('textarea')!
    assert.match(prompt.value, /workspace-a/)
    prompt.focus()
    await click(prompt)
    assert.equal(prompt.selectionEnd, prompt.value.length)
    assert.equal(prompt.selectionStart, 0)
  } finally { await restore() }
})

test('named task workflow classifies a root leaf and never restores a generic Board gate', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#tasks/task-ready')
  try {
    // The exact task destination is supplied by the fixture rather than an implicit first item.
    assert.equal(doc.querySelector('.workflow-status-panel'), null)
    const workflow = doc.querySelector('.task-workflow-gate')
    assert.ok(workflow, 'explicit task detail renders its named workflow')
    assert.match(workflow.textContent || '', /Executable leaf/)
    assert.match(workflow.textContent || '', /Ready card/)
    assert.equal(workflow.querySelector('button'), null)
    await act(async () => { dom.window.location.hash = '#workspaces/workspace-a/board'; dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange')) })
    await flush()
    assert.equal(doc.querySelector('.task-workflow-gate'), null)
    assert.equal(doc.querySelector('.workflow-status-panel'), null)
  } finally { await restore() }
})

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

async function revealRosterTerminalSession(doc: Document): Promise<void> {
  assert.equal(doc.querySelectorAll('.workspace-terminal-panel .bounded-items .terminal-session-card').length, 0, 'terminal rows start collapsed')
  const reveal = doc.querySelector('.workspace-terminal-panel .bounded-list-footer button')
  assert.equal(reveal?.textContent?.trim(), 'Show 1 more')
  assert.ok(reveal)
  await click(reveal)
  assert.equal(doc.querySelectorAll('.workspace-terminal-panel .bounded-items .terminal-session-card').length, 1)
}

test('canonical Roster retains workspace onboarding and normalizes an alias without an extra history entry', async () => {
  const mounted = await mountApp('http://localhost/app?workspaceId=workspace-b&filter=stale#workspaces/workspace-a/roster')
  const { dom, doc } = mounted
  try {
    assert.equal(dom.window.location.hash, '#agents')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(new URL(dom.window.location.href).searchParams.get('filter'), 'stale')
    assert.equal(dom.window.history.length, 1, 'normalizing an old bookmark replaces its entry')
    assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!.value, 'workspace-a')
    assert.equal([...doc.querySelectorAll('#app-nav a')].filter(link => link.childNodes[0]?.textContent === 'Roster').length, 1)
    assert.ok(doc.querySelector('.agents-header'))
    assert.ok(doc.querySelector('.workspace-roster-onboarding .start-agent'))
    assert.ok(doc.querySelector('.workspace-agents-panel'))
    assert.ok(doc.querySelector('.workspace-terminal-panel'))
    assert.equal(doc.querySelectorAll('.workspace-roster-deck').length, 1)
    await click(doc.querySelector('nav[aria-label="Onboarding navigation"] a[href*="control"]')!)
    assert.equal(dom.window.location.hash, '#workspaces/workspace-a/control')
    await goBack(dom)
    assert.equal(dom.window.location.hash, '#agents', 'one Back returns to the sole Roster')
    assert.ok(doc.querySelector('.workspace-roster-onboarding .start-agent'))
    await goForward(dom)
    assert.equal(dom.window.location.hash, '#workspaces/workspace-a/control')
  } finally { await mounted.restore() }
})

test('scoped Roster preserves a model draft through Control and restores explicit summary and phase on reload', async () => {
  const summary = task({ id: 'roster-summary', title: 'Explicit roster summary', metadata: {
    isSummaryTask: true, phase: 'review', starterRoster: [{ family: 'codex', role: 'reviewer', label: 'Expected independent reviewer' }]
  } })
  graphResponder = async () => jsonResponse({ graph: { tasks: [summary, ...boardTasks], dependencies: [] }, events: [] })
  rosterTerminalSessions = [{ agentId: 'session-agent', displayName: 'Terminal sentinel', family: 'codex', roles: ['dev'],
    sessionStatus: 'active', model: 'initial-model', launchCommand: 'codex', startupPrompt: 'Scoped prompt' }]
  let mounted: Mounted | undefined
  try {
    mounted = await mountApp('http://localhost/app?workspaceId=workspace-a&rosterSummary=roster-summary#agents')
    const { dom, doc } = mounted
    assert.match(mounted.doc.querySelector('.terminal-expected-roster')?.textContent || '', /Expected independent reviewer/)
    assert.match(mounted.doc.querySelector('.terminal-expected-roster')?.textContent || '', /phase: review/)
    await revealRosterTerminalSession(doc)
    const input = doc.querySelector<HTMLInputElement>('.workspace-terminal-panel input')!
    assert.equal(Boolean(input), true)
    await act(async () => {
      input.focus()
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'unsaved-model-draft')
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await click(mounted.doc.querySelector('nav[aria-label="Onboarding navigation"] a[href*="control"]')!)
    await goBack(mounted.dom)
    await revealRosterTerminalSession(doc)
    assert.equal(mounted.doc.querySelector<HTMLInputElement>('.workspace-terminal-panel input')!.value, 'unsaved-model-draft')
    assert.equal(mounted.doc.querySelector<HTMLSelectElement>('.roster-summary-picker select')!.value, summary.id)
    const reloadUrl = mounted.dom.window.location.href
    await mounted.restore()
    mounted = undefined
    const reloaded = await mountApp(reloadUrl)
    try {
      assert.equal(reloaded.doc.querySelector<HTMLSelectElement>('.roster-summary-picker select')!.value, summary.id)
      assert.match(reloaded.doc.querySelector('.terminal-expected-roster')?.textContent || '', /phase: review/)
    } finally { await reloaded.restore() }
  } finally {
    try { await mounted?.restore() }
    finally { graphResponder = null; rosterTerminalSessions = [] }
  }
})

test('scoped Roster restores distinct summary URL entries through Back and Forward', async () => {
  const summaryOne = task({ id: 'roster-history-one', title: 'First explicit summary', metadata: {
    isSummaryTask: true, phase: 'review', starterRoster: [{ family: 'codex', role: 'reviewer', label: 'History reviewer sentinel' }]
  } })
  const summaryTwo = task({ id: 'roster-history-two', title: 'Second explicit summary', metadata: {
    isSummaryTask: true, phase: 'qa', starterRoster: [{ family: 'claude', role: 'qa', label: 'History QA sentinel' }]
  } })
  graphResponder = async () => jsonResponse({ graph: { tasks: [summaryOne, summaryTwo, ...boardTasks], dependencies: [] }, events: [] })
  rosterMockWrites = []
  let mounted: Mounted | undefined
  try {
    mounted = await mountApp(`http://localhost/app?workspaceId=workspace-a&rosterSummary=${summaryOne.id}&namespace=work&filter=keep#agents`)
    const { doc, dom } = mounted
    const assertSummary = (id: string, phase: string, sentinel: string, absent: string) => {
      assert.equal(new URL(dom.window.location.href).searchParams.get('rosterSummary'), id)
      assert.equal(doc.querySelector<HTMLSelectElement>('.roster-summary-picker select')?.value, id)
      const expected = doc.querySelector('.terminal-expected-roster')?.textContent || ''
      assert.ok(expected.includes(`phase: ${phase}`))
      assert.ok(expected.includes(sentinel))
      assert.equal(expected.includes(absent), false)
      assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
      assert.equal(new URL(dom.window.location.href).searchParams.get('namespace'), 'work')
      assert.equal(new URL(dom.window.location.href).searchParams.get('filter'), 'keep')
    }
    assertSummary(summaryOne.id, 'review', 'History reviewer sentinel', 'History QA sentinel')
    await click(doc.querySelector('nav[aria-label="Onboarding navigation"] a[href*="control"]')!)
    await click(doc.querySelector('#app-nav a[href$="#agents"]')!)
    const picker = doc.querySelector<HTMLSelectElement>('.roster-summary-picker select')!
    const beforeSelection = dom.window.history.length
    await act(async () => {
      picker.value = summaryTwo.id
      picker.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await flush()
    assert.equal(dom.window.history.length, beforeSelection, 'summary picker replaces only the current Roster entry')
    assertSummary(summaryTwo.id, 'qa', 'History QA sentinel', 'History reviewer sentinel')
    await goBack(dom)
    assert.equal(dom.window.location.hash, '#workspaces/workspace-a/control')
    await goBack(dom)
    assert.equal(dom.window.location.hash, '#agents')
    assertSummary(summaryOne.id, 'review', 'History reviewer sentinel', 'History QA sentinel')
    await goForward(dom)
    assert.equal(dom.window.location.hash, '#workspaces/workspace-a/control')
    await goForward(dom)
    assert.equal(dom.window.location.hash, '#agents')
    assertSummary(summaryTwo.id, 'qa', 'History QA sentinel', 'History reviewer sentinel')
    // A restored query-only entry keeps the same view, so it must reach the popstate listener.
    await act(async () => {
      const url = new URL(dom.window.location.href)
      url.searchParams.set('rosterSummary', summaryOne.id)
      dom.window.history.pushState(null, '', url.toString())
      dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
    })
    await flush()
    assertSummary(summaryOne.id, 'review', 'History reviewer sentinel', 'History QA sentinel')
    await goBack(dom)
    assertSummary(summaryTwo.id, 'qa', 'History QA sentinel', 'History reviewer sentinel')
    await goForward(dom)
    assertSummary(summaryOne.id, 'review', 'History reviewer sentinel', 'History QA sentinel')
    assert.deepEqual(rosterMockWrites, [], 'history and explicit selection perform no agent mutations')
  } finally {
    try { await mounted?.restore() }
    finally { graphResponder = null; rosterMockWrites = null }
  }
})

test('initial Control entry restores the explicit Roster summary without choosing an implicit first summary', async () => {
  const first = task({ id: 'unselected-first-summary', title: 'Do not implicitly select', metadata: { isSummaryTask: true, phase: 'review' } })
  const selected = task({ id: 'control-entry-summary', title: 'Explicit Control entry summary', metadata: {
    isSummaryTask: true, phase: 'qa', starterRoster: [{ family: 'claude', role: 'qa', label: 'Control entry QA sentinel' }]
  } })
  graphResponder = async () => jsonResponse({ graph: { tasks: [first, selected, ...boardTasks], dependencies: [] }, events: [] })
  let mounted: Mounted | undefined
  try {
    mounted = await mountApp(`http://localhost/app?workspaceId=workspace-a&rosterSummary=${selected.id}#workspaces/workspace-a/control`)
    const { doc, dom } = mounted
    await click(doc.querySelector('#app-nav a[href$="#agents"]')!)
    const picker = doc.querySelector<HTMLSelectElement>('.roster-summary-picker select')!
    assert.equal(picker.value, selected.id)
    assert.match(doc.querySelector('.terminal-expected-roster')?.textContent || '', /Control entry QA sentinel/)
    assert.match(doc.querySelector('.terminal-expected-roster')?.textContent || '', /phase: qa/)
    await act(async () => {
      picker.value = ''
      picker.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await flush()
    assert.equal(new URL(dom.window.location.href).searchParams.has('rosterSummary'), false)
    assert.equal(picker.value, '')
    assert.equal(Boolean(doc.querySelector('.terminal-expected-roster')), false)
    await click(doc.querySelector('nav[aria-label="Onboarding navigation"] a[href*="control"]')!)
    await goBack(dom)
    assert.equal(doc.querySelector<HTMLSelectElement>('.roster-summary-picker select')?.value, '')
    assert.equal(Boolean(doc.querySelector('.terminal-expected-roster')), false, 'entry without an explicit query stays unselected')
  } finally {
    try { await mounted?.restore() }
    finally { graphResponder = null }
  }
})

test('all-workspace Roster and per-agent conversation route do not mount workspace mutation controls', async () => {
  const mounted = await mountApp('http://localhost/app#agents/conversation/agent-id')
  try {
    assert.equal(mounted.dom.window.location.hash, '#agents/conversation/agent-id')
    assert.ok(mounted.doc.querySelector('.agents-header'))
    assert.equal(Boolean(mounted.doc.querySelector('.workspace-roster-deck')), false)
    assert.equal(Boolean(mounted.doc.querySelector('.roster-summary-picker')), false)
  } finally { await mounted.restore() }
})

test('canonical Roster preserves terminal and lead action request shapes without writes on navigation', async () => {
  rosterMockWrites = []
  rosterTerminalSessions = [{ agentId: 'missing-agent', displayName: 'Missing terminal', family: 'codex', roles: ['dev'],
    sessionStatus: 'missing', model: 'fixture-model', launchCommand: 'codex', startupPrompt: 'Scoped startup sentinel' }]
  bootstrapOverrides = { me: { id: 'operator-actor' } }
  let mounted: Mounted | undefined
  try {
    mounted = await mountApp('http://localhost/app?workspaceId=workspace-a#agents')
    const { doc, dom } = mounted
    const buttons = (selector: string, text: string) => [...doc.querySelectorAll<HTMLButtonElement>(`${selector} button`)].find(button => button.textContent === text)!
    let clipboard = ''
    Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { clipboard = value } } })
    assert.deepEqual(rosterMockWrites, [], 'mounting and scope normalization never mutate agents')
    await revealRosterTerminalSession(doc)
    assert.equal(doc.querySelector<HTMLDetailsElement>('.terminal-launch-details')?.open, false)
    for (const text of ['Relaunch', 'Clear Registration', 'Copy Launch Bundle', 'Copy Command', 'Copy Prompt', 'Save Model']) {
      assert.ok(buttons('.workspace-terminal-panel', text), `${text} remains reachable at canonical Roster`)
    }
    await click(buttons('.workspace-terminal-panel', 'Relaunch'))
    assert.match(clipboard, /Scoped startup sentinel/)
    assert.deepEqual(rosterMockWrites, [], 'relaunch retains its existing copy-only behavior')
    await click(buttons('.workspace-terminal-panel', 'Save Model'))
    assert.deepEqual(rosterMockWrites, [{ url: '/api/workspaces/agents/update', body: { agentId: 'missing-agent', model: 'fixture-model' } }])
    await click(buttons('.workspace-terminal-panel', 'Clear Registration'))
    assert.deepEqual(rosterMockWrites.at(-1), { url: '/api/workspaces/agents/unregister', body: { agentId: 'missing-agent' } })
    await click(buttons('.workspace-agents-panel', 'Clear Lead'))
    assert.deepEqual(rosterMockWrites.at(-1), { url: '/api/workspaces/lead', body: { workspaceId: 'workspace-a', agentId: null, actorAgentId: 'operator-actor' } })
    assert.equal(rosterMockWrites.length, 3, 'only the three explicit write actions reached the stub')
  } finally {
    try { await mounted?.restore() }
    finally { rosterMockWrites = null; rosterTerminalSessions = []; bootstrapOverrides = {} }
  }
})

// Canonical Roster fixtures are closed transport doubles. Unlike the older general shell
// responder, an unlisted read or write is recorded even if a component catches the rejection.
type CanonicalRosterScope = {
  workspace: typeof workspaceA
  agents: NamespaceAgentEntry[]
  sessions: Array<Record<string, unknown>>
  summary: TaskNode
  slots: Array<Record<string, unknown>>
  pending?: Promise<void>
  failure?: string
}

function fixtureDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function canonicalRosterAgent(id: string, workspace: typeof workspaceA, overrides: Partial<NamespaceAgentEntry> = {}): NamespaceAgentEntry {
  const now = new Date().toISOString()
  return {
    id, workspaceId: workspace.id, workspaceTitle: workspace.title, displayName: id,
    family: 'codex', roles: ['dev'], status: 'active', isLead: false, isLive: true,
    registeredAt: now, updatedAt: now, lastHeartbeatAt: now, queueDepth: 0,
    terminalBinding: null, metadata: { terminalMode: 'none' }, ...overrides
  }
}

function canonicalRosterFixture({ readsOperatorHolds = false } = {}) {
  const scopes = new Map<string, CanonicalRosterScope>()
  for (const workspace of [workspaceA, workspaceB, { ...workspaceA, namespace: 'other', title: 'Other namespace A' }]) {
    const tag = `${workspace.namespace}:${workspace.id}`
    scopes.set(tag, {
      workspace, agents: [canonicalRosterAgent(`${tag}:agent`, workspace)], sessions: [], slots: [],
      summary: task({ id: `${tag}:summary`, listId: `${workspace.namespace}::workspace-${workspace.id}`,
        title: `${tag}:summary-title`, metadata: { isSummaryTask: true, phase: 'review', starterRoster: [
          { family: 'claude', role: 'qa', label: `${tag}:expected-role` }
        ] } })
    })
  }
  const reads: URL[] = []
  const writes: Array<{ url: string; body: unknown }> = []
  const unexpected: string[] = []
  const clipboard: string[] = []
  const expectedWrites: Array<{ url: string; body: unknown; response: Response | Promise<Response> }> = []
  let clipboardImpl = async (_value: string) => {}
  const scope = (namespace = 'work', workspaceId = 'workspace-a') => {
    const found = scopes.get(`${namespace}:${workspaceId}`)
    assert.ok(found, `fixture scope ${namespace}:${workspaceId}`)
    return found
  }
  const dispatch = async (url: URL, init?: RequestInit): Promise<Response> => {
    assert.equal(url.origin, 'http://localhost', 'fixture rejects all foreign origins')
    const method = init?.method || 'GET'
    if (method !== 'GET') {
      const actual = { url: url.pathname + url.search, body: JSON.parse(String(init?.body)) }
      writes.push(actual)
      const expected = expectedWrites.shift()
      if (!expected || method !== 'POST' || actual.url !== expected.url || JSON.stringify(actual.body) !== JSON.stringify(expected.body)) {
        unexpected.push(`${method} ${url.pathname} ${JSON.stringify(actual.body)}`)
        throw new Error(`Unexpected canonical Roster write: ${unexpected.at(-1)}`)
      }
      return expected.response
    }
    reads.push(url)
    if (readsOperatorHolds && url.pathname === '/api/operator/holds' && !url.search) {
      return jsonResponse({ ok: true, holds: [] })
    }
    const namespace = url.searchParams.get('namespace') || 'work'
    const namespaceScopes = [...scopes.values()].filter(entry => entry.workspace.namespace === namespace)
    const workspaceId = url.searchParams.get('workspaceId') ||
      url.searchParams.get('listId')?.split('::workspace-')[1] || 'workspace-a'
    switch (url.pathname) {
      case '/api/config': return jsonResponse({ namespace: 'work', defaultNamespace: 'work', namespaces: ['work', 'other'], humanName: 'Operator', channel: {} })
      case '/api/workspace-groups': return jsonResponse({ groups: [] })
      case '/api/workspaces': return jsonResponse({ workspaces: namespaceScopes.map(entry => entry.workspace) })
      case '/api/workspaces/summaries': return jsonResponse({ namespace, summaries: namespaceScopes.map(entry => ({
        workspace: entry.workspace, taskCounts: { total: 1, inProgress: 0, readyForReview: 0, blocked: 0, blockedStale: 0, done: 0 },
        agentCount: entry.agents.length, openFindingsCount: 0, openFindingsRawCount: 0
      })) })
      case '/api/workspaces/agents': return jsonResponse({ ok: true, agents: namespaceScopes.flatMap(entry => entry.agents) })
      case '/api/operator-actions': return jsonResponse({ ok: true, actions: [] })
      case '/api/attention': return jsonResponse({ signals: [], events: [] })
      case '/api/reviews/findings': return jsonResponse({ ok: true, findings: [] })
      case '/api/approvals/history': return jsonResponse({ ok: true, namespace, items: [], total: 0, hasMore: false })
      case '/api/operator-feed': return jsonResponse({ ok: true, items: [], total: 0, hasMore: false })
      case '/api/admin/agent-family-availability': return jsonResponse({ workspaceId, families: [] })
      case '/api/workspaces/bootstrap': {
        const entry = scope(namespace, workspaceId)
        if (entry.pending) await entry.pending
        if (entry.failure) return jsonResponse({ error: entry.failure }, 503)
        return jsonResponse({ bootstrap: { ...bootstrapFor(entry.workspace), agents: entry.agents, me: { id: 'fixture-actor' } } })
      }
      case '/api/tasks/graph': {
        const entry = scope(namespace, workspaceId)
        if (entry.pending) await entry.pending
        if (entry.failure) return jsonResponse({ error: entry.failure }, 503)
        return jsonResponse({ graph: { tasks: [entry.summary], dependencies: [], releases: [] }, events: [] })
      }
      case '/api/workspaces/sessions': return jsonResponse({ sessions: scope(namespace, workspaceId).sessions })
      case '/api/workspaces/lead-transitions': return jsonResponse({ transitions: [] })
      case '/api/workflows/roster': {
        const entry = namespaceScopes.find(entry => entry.summary.id === url.searchParams.get('summaryTaskId'))
        assert.ok(entry, 'roster request names the fixture summary')
        assert.equal(url.searchParams.get('phase'), 'review')
        return jsonResponse({ roster: entry.slots })
      }
      case '/api/conversation': {
        const entry = scope(namespace, workspaceId)
        const agent = entry.agents.find(agent => agent.id === url.searchParams.get('agentId'))
        assert.ok(agent, 'conversation GET must name an agent in its requested fixture scope')
        return jsonResponse({ ok: true, hasOlder: false, messages: [
          { id: 1, agentId: agent.id, role: 'operator', content: `${namespace}:${workspaceId}:${agent.id}:operator [REDACTED]`, occurredAt: '2026-11-16T01:00:00Z' },
          { id: 2, agentId: agent.id, role: 'agent', content: `${namespace}:${workspaceId}:${agent.id}:reply <script>fixture-only</script>`, occurredAt: '2026-11-16T01:00:01Z' }
        ], withheld: { count: 1, earliestOccurredAt: '2026-11-15T00:00:00Z', latestOccurredAt: '2026-11-15T00:00:00Z' } })
      }
      default:
        unexpected.push(`GET ${url.pathname}${url.search}`)
        throw new Error(`Unexpected canonical Roster read: ${unexpected.at(-1)}`)
    }
  }
  const responder = async (url: URL, init?: RequestInit): Promise<Response> => {
    try { return await dispatch(url, init) }
    catch (error) {
      unexpected.push(`${init?.method || 'GET'} ${url.pathname}: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  }
  return {
    scope, scopes, reads, writes, unexpected, clipboard,
    expectWrite: (url: string, body: unknown, response: Response | Promise<Response> = jsonResponse({ ok: true })) => expectedWrites.push({ url, body, response }),
    setClipboard: (impl: (value: string) => Promise<void>) => { clipboardImpl = impl },
    async run(url: string, action: (mounted: Mounted) => Promise<void>, options: { commitObserver?: RosterCommitObserver } = {}) {
      assert.equal(canonicalRosterResponder, null, 'fixture ownership is serial')
      canonicalRosterResponder = responder
      let mounted: Mounted | undefined
      try {
        mounted = await mountApp(url, { ...options, clipboardWrite: async value => { clipboard.push(value); await clipboardImpl(value) } })
        await action(mounted)
        assert.deepEqual(unexpected, [], 'no unexpected transport request may be swallowed')
        assert.equal(expectedWrites.length, 0, 'every expected explicit write must actually occur')
      } finally {
        try { await mounted?.restore() }
        finally { canonicalRosterResponder = null }
      }
    }
  }
}

async function changeRosterValue(dom: JSDOM, element: HTMLSelectElement | HTMLInputElement, value: string) {
  assert.ok(element)
  await act(async () => {
    const isSelect = element.tagName === 'SELECT'
    Object.getOwnPropertyDescriptor(isSelect ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new dom.window.Event(isSelect ? 'change' : 'input', { bubbles: true }))
  })
  await flush()
}

function rosterButton(root: ParentNode, label: string): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === label)
  assert.ok(button, `reachable ${label}`)
  return button
}

function canonicalRosterContent(doc: Document) {
  return [...doc.querySelectorAll('.tab-agents, .workspace-roster-deck, .conversation-view')].map(node => node.textContent).join(' ')
}

// Restore a scope-bearing history entry while a conversation dialog is open. Its modal
// backdrop intentionally blocks pointer access to the picker; browser history still changes
// the shell's scope. This is a constructed JSDOM history fixture, not browser coverage.
async function restoreRosterScopeEntry(dom: JSDOM, workspaceId: string) {
  await act(async () => {
    const url = new URL(dom.window.location.href)
    if (workspaceId) url.searchParams.set('workspaceId', workspaceId)
    else url.searchParams.delete('workspaceId')
    dom.window.history.pushState(null, '', url.toString())
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
  })
  await flush()
}

// The wrapper exists from the initial mount, so observing a commit never remounts App or
// AgentsTab. Its parent layout effect sees the committed child DOM before passive selection
// cleanup. Record values there, then assert outside React; post-act DOM alone misses R394-3.
async function captureRosterInspectorCommit(mounted: Mounted, change?: () => void) {
  const observations: Array<{
    workspace: string | undefined
    inspectorText: string | null
    inspectorValues: string[]
    selectedNames: string[]
    route: string
    conversationText: string | null
  }> = []
  assert.ok(mounted.renderCommit, 'the observer wrapper must be installed before the initial mount')
  const { flushSync } = await import('react-dom')
  await act(async () => {
    flushSync(() => {
      change?.()
      mounted.renderCommit!(doc => {
        const inspector = doc.querySelector('.agent-inspector')
        observations.push({
          workspace: doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')?.value,
          inspectorText: inspector?.textContent ?? null,
          inspectorValues: [...(inspector?.querySelectorAll<HTMLInputElement>('input') || [])].map(input => input.value),
          selectedNames: [...doc.querySelectorAll<HTMLInputElement>('.roster-row[aria-selected="true"] .agent-display-input')].map(input => input.value),
          route: doc.location.hash,
          conversationText: doc.querySelector('.conversation-view')?.textContent ?? null
        })
      })
    })
  })
  assert.equal(observations.length, 1, 'one forced parent layout boundary must actually be observed')
  await flush()
  return observations[0]
}

function pushRosterScopeEntry(dom: JSDOM, workspaceId: string) {
  const url = new URL(dom.window.location.href)
  if (workspaceId) url.searchParams.set('workspaceId', workspaceId)
  else url.searchParams.delete('workspaceId')
  dom.window.history.pushState(null, '', url.toString())
  dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
}

async function refreshCanonicalRoster() {
  const sources = [...eventSourceStubs].filter(source => source.url.includes('agent.heartbeat'))
  assert.ok(sources.length > 0, 'the mounted Roster must own a fixture event subscription')
  await act(async () => {
    for (const source of sources) source.emit('agent.heartbeat', JSON.stringify({
      id: 2, type: 'agent.heartbeat', at: '2026-11-17T05:00:00Z', workspaceId: 'workspace-a', payload: {}
    }))
  })
  await flush()
}

test('canonical inspector rejects old scope at the layout boundary before pending workspace loads settle', async () => {
  for (const outcome of ['resolved', 'rejected'] as const) {
    const fixture = canonicalRosterFixture()
    const first = fixture.scope()
    const next = fixture.scope('work', 'workspace-b')
    first.agents = [canonicalRosterAgent('shared-inspector-id', first.workspace, { displayName: 'Old inspector A' })]
    next.agents = [canonicalRosterAgent('shared-inspector-id', next.workspace, { displayName: 'New inspector B' })]
    const gate = fixtureDeferred<void>()
    next.pending = gate.promise
    if (outcome === 'rejected') next.failure = 'Fixture inspector B rejected'
    try {
      await fixture.run('http://localhost/app?workspaceId=workspace-a#agents', async mounted => {
        const { dom, doc } = mounted
        const oldRow = [...doc.querySelectorAll('.roster-row')].find(row => row.querySelector<HTMLInputElement>('.agent-display-input')?.value === 'Old inspector A')!
        await click(rosterButton(oldRow, 'Edit'))
        const before = await captureRosterInspectorCommit(mounted)
        assert.equal(before.workspace, 'workspace-a')
        assert.match(before.inspectorText || '', /Workspace A \(workspace-a\)/)
        assert.equal(before.inspectorValues[0], 'Old inspector A', 'positive control: the same mounted inspector is open before the transition')
        assert.deepEqual(before.selectedNames, ['Old inspector A'])
        const boundary = fixture.reads.length
        const changed = await captureRosterInspectorCommit(mounted, () => pushRosterScopeEntry(dom, 'workspace-b'))
        assert.equal(changed.workspace, 'workspace-b', 'observe the actual B scope commit, not a pre-transition render')
        assert.equal(changed.inspectorText, null, 'effect-only cleanup leaves A mounted at this layout boundary and must fail')
        assert.deepEqual(changed.inspectorValues, [])
        assert.deepEqual(changed.selectedNames, [], 'same ID in B must not inherit A selection highlighting')
        assert.equal(doc.querySelector('.agent-inspector'), null)
        assert.ok(fixture.reads.slice(boundary).some(url => url.pathname === '/api/workspaces/bootstrap' && url.searchParams.get('workspaceId') === 'workspace-b'))
        await act(async () => { next.pending = undefined; gate.resolve() })
        await flush()
        assert.equal(doc.querySelector('.agent-inspector'), null, `${outcome} bootstrap never restores the old inspector`)
        const newRow = [...doc.querySelectorAll('.roster-row')].find(row => row.querySelector<HTMLInputElement>('.agent-display-input')?.value === 'New inspector B')!
        await click(rosterButton(newRow, 'Edit'))
        const reopened = await captureRosterInspectorCommit(mounted)
        assert.equal(reopened.workspace, 'workspace-b')
        assert.match(reopened.inspectorText || '', /Workspace B \(workspace-b\)/)
        assert.equal(reopened.inspectorValues[0], 'New inspector B')
        assert.deepEqual(reopened.selectedNames, ['New inspector B'])
        assert.doesNotMatch(reopened.inspectorText || '', /Old inspector A|Workspace A \(workspace-a\)/)
        assert.deepEqual(fixture.writes, [])
      }, { commitObserver: () => {} })
    } finally { gate.resolve() }
  }
})

test('canonical inspector keeps workspace identity through global duplicate ids refresh and a live successor', async () => {
  const fixture = canonicalRosterFixture()
  const first = fixture.scope()
  const other = fixture.scope('work', 'workspace-b')
  first.agents = [canonicalRosterAgent('duplicate-inspector-id', first.workspace, { displayName: 'Inspector A' })]
  other.agents = [canonicalRosterAgent('duplicate-inspector-id', other.workspace, { displayName: 'Foreign inspector B' })]
  await fixture.run('http://localhost/app?workspaceId=workspace-a#agents', async mounted => {
    const { dom, doc } = mounted
    await click(rosterButton(doc.querySelector('.roster-row')!, 'Edit'))
    const panel = doc.querySelector('.agent-inspector')!
    assert.ok(panel)
    const global = await captureRosterInspectorCommit(mounted, () => pushRosterScopeEntry(dom, ''))
    assert.equal(global.workspace, '')
    assert.equal(doc.querySelector('.agent-inspector'), panel, 'global view preserves the eligible inspector owner')
    assert.equal(global.inspectorValues[0], 'Inspector A')
    assert.deepEqual(global.selectedNames, ['Inspector A'], 'a foreign workspace with the same ID is not highlighted')
    const boundary = fixture.reads.length
    first.agents = [{ ...first.agents[0], displayName: 'Refreshed inspector A' }]
    await refreshCanonicalRoster()
    assert.ok(fixture.reads.slice(boundary).some(url => url.pathname === '/api/workspaces/agents'), 'the fixture refresh reaches the real roster fetch path')
    const refreshed = await captureRosterInspectorCommit(mounted)
    assert.equal(doc.querySelector('.agent-inspector'), panel, 'same namespace/workspace/id retains its inspector owner')
    assert.equal(refreshed.inspectorValues[0], 'Refreshed inspector A')
    assert.match(refreshed.inspectorText || '', /Workspace A \(workspace-a\)/)
    assert.deepEqual(refreshed.selectedNames, ['Refreshed inspector A'])
    first.agents = [canonicalRosterAgent('successor-inspector-id', first.workspace, { displayName: 'Refreshed inspector A' })]
    await refreshCanonicalRoster()
    const successor = await captureRosterInspectorCommit(mounted)
    assert.match(successor.inspectorText || '', /successor-inspector-id/)
    assert.match(successor.inspectorText || '', /Workspace A \(workspace-a\)/)
    assert.equal(successor.inspectorValues[0], 'Refreshed inspector A')
    assert.deepEqual(successor.selectedNames, ['Refreshed inspector A'], 'same-workspace live successor wins over a foreign exact ID')
    const scoped = await captureRosterInspectorCommit(mounted, () => pushRosterScopeEntry(dom, 'workspace-a'))
    assert.equal(scoped.inspectorValues[0], 'Refreshed inspector A')
    assert.deepEqual(scoped.selectedNames, ['Refreshed inspector A'])
    first.agents = []
    await refreshCanonicalRoster()
    const removed = await captureRosterInspectorCommit(mounted)
    assert.equal(removed.inspectorText, null, 'removal without an eligible successor clears the inspector')
    assert.deepEqual(removed.selectedNames, [])
    assert.deepEqual(fixture.writes, [])
  }, { commitObserver: () => {} })
})

test('canonical conversation rejects old scope and missing route at the layout boundary before passive cleanup', async () => {
  for (const outcome of ['resolved', 'rejected'] as const) {
    const fixture = canonicalRosterFixture()
    const first = fixture.scope()
    const next = fixture.scope('work', 'workspace-b')
    first.agents = [canonicalRosterAgent('shared-boundary-agent', first.workspace)]
    next.agents = [canonicalRosterAgent('shared-boundary-agent', next.workspace)]
    const gate = fixtureDeferred<void>()
    next.pending = gate.promise
    if (outcome === 'rejected') next.failure = 'Fixture conversation boundary B rejected'
    try {
      await fixture.run('http://localhost/app?workspaceId=workspace-a#agents/conversation/shared-boundary-agent', async mounted => {
        const { dom, doc } = mounted
        const originalReader = doc.querySelector('.conversation-view')
        assert.ok(originalReader)
        const before = await captureRosterInspectorCommit(mounted)
        assert.equal(before.workspace, 'workspace-a')
        assert.equal(before.route, '#agents/conversation/shared-boundary-agent')
        assert.match(before.conversationText || '', /work:workspace-a:shared-boundary-agent:operator \[REDACTED\]/)
        assert.match(before.conversationText || '', /work:workspace-a:shared-boundary-agent:reply/)
        assert.equal(doc.querySelector('.conversation-view'), originalReader, 'observing the positive control never remounts the reader')
        const boundary = fixture.reads.length
        const changed = await captureRosterInspectorCommit(mounted, () => pushRosterScopeEntry(dom, 'workspace-b'))
        assert.equal(changed.workspace, 'workspace-b', 'the snapshot must observe the actual B scope commit')
        assert.equal(changed.route, '#agents/conversation/shared-boundary-agent')
        assert.equal(changed.conversationText, null, 'render-gate-only regression retains the A transcript before passive cleanup')
        assert.equal(next.pending, gate.promise, 'the B bootstrap and graph are still held by this fixture')
        assert.ok(fixture.reads.slice(boundary).some(url => url.pathname === '/api/workspaces/bootstrap' && url.searchParams.get('workspaceId') === 'workspace-b'))
        assert.doesNotMatch(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-a:shared-boundary-agent/)
        await act(async () => { next.pending = undefined; gate.resolve() })
        await flush()
        assert.doesNotMatch(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-a:shared-boundary-agent/, `${outcome} bootstrap cannot restore the A transcript`)
        const current = await captureRosterInspectorCommit(mounted)
        assert.match(current.conversationText || '', /work:workspace-b:shared-boundary-agent:operator \[REDACTED\]/)
        assert.match(current.conversationText || '', /work:workspace-b:shared-boundary-agent:reply/)
        const routeBoundary = fixture.reads.length
        const missing = await captureRosterInspectorCommit(mounted, () => {
          const url = new URL(dom.window.location.href)
          url.hash = '#agents/conversation/missing-boundary-agent'
          dom.window.history.pushState(null, '', url.toString())
          dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
        })
        assert.equal(missing.workspace, 'workspace-b')
        assert.equal(missing.route, '#agents/conversation/missing-boundary-agent')
        assert.equal(missing.conversationText, null, 'a changed route cannot retain B until its routed effect runs')
        assert.equal(doc.querySelector('.conversation-view'), null)
        assert.equal(fixture.reads.slice(routeBoundary).filter(url => url.pathname === '/api/conversation').length, 0, 'the missing target never starts a reader request')
        assert.equal(fixture.reads.slice(boundary).some(url => url.pathname === '/api/conversation' && url.searchParams.get('workspaceId') === 'workspace-a'), false)
        assert.deepEqual(fixture.writes, [])
      }, { commitObserver: () => {} })
    } finally { gate.resolve() }
  }
})

test('canonical Roster hides old workspace content and conversation while the next workspace loads', async () => {
  const fixture = canonicalRosterFixture()
  const next = fixture.scope('work', 'workspace-b')
  const gate = fixtureDeferred<void>()
  next.pending = gate.promise
  try {
    await fixture.run('http://localhost/app?workspaceId=workspace-a&rosterSummary=work%3Aworkspace-a%3Asummary#agents', async ({ dom, doc }) => {
      assert.match(canonicalRosterContent(doc), /work:workspace-a:expected-role/)
      const conversation = doc.querySelector('[aria-label="Open conversation with work:workspace-a:agent"]')
      assert.ok(conversation)
      await click(conversation)
      assert.match(canonicalRosterContent(doc), /work:workspace-a:agent:operator/)
      const readBoundary = fixture.reads.length
      await restoreRosterScopeEntry(dom, 'workspace-b')
      assert.doesNotMatch(canonicalRosterContent(doc), /work:workspace-a:(agent|summary-title|expected-role)/, 'old conversation is not eligible in the new scope, even while pending')
      assert.equal(doc.querySelector('.roster-summary-picker'), null)
      await act(async () => { next.pending = undefined; gate.resolve(); await Promise.resolve() })
      await flush()
      assert.match(canonicalRosterContent(doc), /work:workspace-b:agent/)
      assert.doesNotMatch(canonicalRosterContent(doc), /work:workspace-a:(agent|summary-title|expected-role)/)
      assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-b')
      assert.equal(doc.querySelector<HTMLSelectElement>('.roster-summary-picker select')?.value, '', 'a missing explicit summary never chooses the new first task')
      assert.equal(fixture.reads.slice(readBoundary).some(url => url.pathname === '/api/conversation' && url.searchParams.get('workspaceId') === 'workspace-a'), false)
      assert.deepEqual(fixture.writes, [])
    })
  } finally { gate.resolve() }
})

test('canonical Roster rejects a new workspace load without restoring old agent or summary sentinels', async () => {
  const fixture = canonicalRosterFixture()
  const next = fixture.scope('work', 'workspace-b')
  const gate = fixtureDeferred<void>()
  next.pending = gate.promise
  next.failure = 'fixture workspace B rejected'
  try {
    await fixture.run('http://localhost/app?workspaceId=workspace-a&rosterSummary=work%3Aworkspace-a%3Asummary#agents', async ({ dom, doc }) => {
      assert.match(canonicalRosterContent(doc), /work:workspace-a:expected-role/)
      await click(doc.querySelector('[aria-label="Open conversation with work:workspace-a:agent"]')!)
      assert.match(canonicalRosterContent(doc), /work:workspace-a:agent:operator/)
      const readBoundary = fixture.reads.length
      await restoreRosterScopeEntry(dom, 'workspace-b')
      assert.doesNotMatch(canonicalRosterContent(doc), /work:workspace-a:(agent|summary-title|expected-role)/)
      assert.equal(fixture.reads.slice(readBoundary).some(url => url.pathname === '/api/conversation' && url.searchParams.get('workspaceId') === 'workspace-a'), false)
      await act(async () => { gate.resolve(); await Promise.resolve() })
      await flush()
      assert.match(doc.body.textContent || '', /fixture workspace B rejected/)
      assert.equal(doc.querySelector('.workspace-roster-onboarding'), null)
      assert.equal(doc.querySelector('.terminal-expected-roster'), null)
      assert.doesNotMatch(canonicalRosterContent(doc), /work:workspace-a:(agent|summary-title|expected-role)/)
      assert.deepEqual(fixture.writes, [])
    })
  } finally { gate.resolve() }
})

test('canonical Roster keeps same-id namespaces isolated during pending and rejected replacement', async () => {
  const fixture = canonicalRosterFixture({ readsOperatorHolds: true })
  const other = fixture.scope('other')
  const gate = fixtureDeferred<void>()
  other.pending = gate.promise
  other.failure = 'fixture other namespace rejected'
  try {
    await fixture.run('http://localhost/app?namespace=work&workspaceId=workspace-a&rosterSummary=work%3Aworkspace-a%3Asummary#agents', async ({ dom, doc }) => {
      assert.match(canonicalRosterContent(doc), /work:workspace-a:expected-role/)
      await click(doc.querySelector('[aria-label="Open conversation with work:workspace-a:agent"]')!)
      assert.match(canonicalRosterContent(doc), /work:workspace-a:agent:operator/)
      await click(doc.querySelector('.topbar-settings-trigger')!)
      await changeRosterValue(dom, doc.querySelector<HTMLSelectElement>('#namespace')!, 'other')
      await click(doc.querySelector('#app-nav a[href$="#agents"]')!)
      await changeRosterValue(dom, doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!, 'workspace-a')
      assert.equal(doc.querySelector<HTMLSelectElement>('#namespace')?.value, 'other')
      assert.doesNotMatch(canonicalRosterContent(doc), /work:workspace-a:(agent|summary-title|expected-role)/)
      assert.equal(doc.querySelector('.terminal-expected-roster'), null)
      await act(async () => { gate.resolve(); await Promise.resolve() })
      await flush()
      assert.match(doc.body.textContent || '', /fixture other namespace rejected/)
      assert.doesNotMatch(canonicalRosterContent(doc), /work:workspace-a:(agent|summary-title|expected-role)/)
      assert.ok(fixture.reads.some(url => url.pathname === '/api/workspaces/bootstrap' && url.searchParams.get('workspaceId') === 'workspace-a' && url.searchParams.get('namespace') === 'other'))
      assert.deepEqual(fixture.writes, [])
    })
  } finally { gate.resolve() }
})

test('canonical scoped Roster renders populated actual agents separately from expected and foreign roles', async () => {
  const fixture = canonicalRosterFixture()
  const entry = fixture.scope()
  entry.agents.push(canonicalRosterAgent('Scoped reviewer', entry.workspace, { roles: ['reviewer'], family: 'claude' }))
  await fixture.run('http://localhost/app?workspaceId=workspace-a&rosterSummary=work%3Aworkspace-a%3Asummary#agents', async ({ doc }) => {
    const table = doc.querySelector('.roster-table')!
    assert.match(table.textContent || '', /work:workspace-a:agent/)
    assert.match(table.textContent || '', /Scoped reviewer/)
    assert.doesNotMatch(table.textContent || '', /work:workspace-b:agent|other:workspace-a:agent/)
    assert.equal(table.querySelectorAll('tbody tr:not(.workspace-agent-group-row)').length, 2)
    assert.match(table.querySelector('.workspace-agent-group')?.textContent || '', /Workspace A.*2 shown/s)
    assert.match(doc.querySelector('.workspace-agents-panel')?.textContent || '', /Scoped reviewer/)
    assert.match(doc.querySelector('.terminal-expected-roster')?.textContent || '', /work:workspace-a:expected-role/)
    assert.doesNotMatch(table.textContent || '', /work:workspace-a:expected-role/, 'expected slots are not reported as registered agents')
    assert.equal([...doc.querySelectorAll('.terminal-expected-roster button')].some(button => button.textContent === 'Assign Slot'), false, 'metadata-only expected roles have no writable slot identity')
    assert.match(doc.querySelector('.roster-toolbar')?.textContent || '', /All\s*\(2\)/)
    assert.deepEqual(fixture.writes, [])
  })
})

test('canonical global Roster preserves populated counts filters sorting and the selected inspector', async () => {
  const fixture = canonicalRosterFixture()
  const entry = fixture.scope()
  entry.agents = [canonicalRosterAgent('Zeta scoped', entry.workspace), canonicalRosterAgent('Alpha scoped', entry.workspace),
    canonicalRosterAgent('Ended scoped', entry.workspace, { status: 'expired', isLive: false })]
  await fixture.run('http://localhost/app?workspaceId=#agents', async ({ dom, doc }) => {
    const controls = doc.querySelector('.roster-toolbar')!
    assert.match(controls.textContent || '', /All\s*\(4\)/)
    assert.match(controls.textContent || '', /Ended \/ transport lost\s*\(1\)/)
    const all = [...controls.querySelectorAll('button')].find(node => node.textContent?.trim().startsWith('All'))!
    await click(all)
    assert.equal(all.getAttribute('aria-pressed'), 'true')
    await changeRosterValue(dom, controls.querySelector('select')!, 'name')
    const rows = [...doc.querySelectorAll('.roster-table tbody tr:not(.workspace-agent-group-row)')]
    assert.equal(rows.length, 4)
    assert.deepEqual(rows.slice(0, 3).map(row => row.querySelector<HTMLInputElement>('.agent-display-input')?.value),
      ['Alpha scoped', 'Ended scoped', 'Zeta scoped'])
    assert.equal(doc.querySelectorAll('.workspace-agent-group-row').length, 2)
    assert.equal(doc.querySelector('.workspace-roster-deck'), null)
    const alpha = rows.find(row => row.textContent?.includes('Alpha scoped'))!
    await click(rosterButton(alpha, 'Edit'))
    const inspector = doc.querySelector('.agent-inspector')!
    assert.ok(inspector)
    assert.match(inspector.textContent || '', /Workspace A \(workspace-a\)/)
    assert.equal(inspector.querySelector<HTMLInputElement>('input')?.value, 'Alpha scoped')
    assert.doesNotMatch(inspector.textContent || '', /work:workspace-b:agent/)
    await click(inspector.querySelector('header button')!)
    assert.equal(doc.querySelector('.agent-inspector'), null)
    assert.deepEqual(fixture.writes, [])
  })
})

test('canonical scoped conversation retains both sides redaction notices and safe Control links', async () => {
  const fixture = canonicalRosterFixture({ readsOperatorHolds: true })
  await fixture.run('http://localhost/app?namespace=work&workspaceId=workspace-a#agents/conversation/work:workspace-a:agent', async ({ dom, doc }) => {
    const conversation = doc.querySelector('.conversation-view')!
    assert.ok(conversation)
    assert.match(conversation.querySelector('.conversation-role-operator')?.textContent || '', /work:workspace-a:agent:operator \[REDACTED\]/)
    assert.match(conversation.querySelector('.conversation-role-agent')?.textContent || '', /work:workspace-a:agent:reply/)
    assert.doesNotMatch(conversation.textContent || '', /work:workspace-b:agent|other:workspace-a:agent/)
    assert.equal(conversation.querySelector('script'), null, 'fixture message text cannot become executable markup')
    const notice = conversation.querySelector('.conversation-break-withheld-legacy')!
    assert.ok(notice)
    assert.match(notice.textContent || '', /withheld|redaction/i)
    await click(rosterButton(notice, 'Acknowledge notice'))
    assert.match(notice.textContent || '', /History gap · acknowledged/)
    assert.equal(notice.querySelector('details')?.open, false, 'acknowledgement collapses the notice, not the withheld history')
    const request = fixture.reads.find(url => url.pathname === '/api/conversation')!
    assert.equal(request.searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(request.searchParams.get('namespace'), 'work')
    assert.equal(request.searchParams.get('agentId'), 'work:workspace-a:agent')
    await click(rosterButton(conversation.closest('[role="dialog"]')!, 'Close'))
    assert.equal(doc.querySelector('.conversation-view'), null)
    const control = doc.querySelector<HTMLAnchorElement>('nav[aria-label="Onboarding navigation"] a[href*="control"]')!
    const href = new URL(control.href)
    assert.equal(href.hash, '#workspaces/workspace-a/control')
    assert.equal(href.searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(href.searchParams.get('namespace'), 'work')
    const origin = dom.window.location.href
    const historyLength = dom.window.history.length
    assert.equal(dom.window.location.hash, '#agents/conversation/work:workspace-a:agent')
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { button: 1 }]) {
      let preventedByApp: boolean | undefined
      // Observe the React handler first, then suppress JSDOM's same-window default action.
      dom.window.addEventListener('click', event => {
        preventedByApp = event.defaultPrevented
        event.preventDefault()
      }, { once: true })
      await click(control, init)
      assert.equal(preventedByApp, false, 'modified Control clicks retain native link behavior')
      assert.equal(dom.window.location.href, origin)
      assert.equal(dom.window.history.length, historyLength)
    }
    assert.equal(await click(control), false, 'plain Control click routes in-app')
    assert.equal(dom.window.location.hash, href.hash)
    assert.equal(dom.window.history.length, historyLength + 1)
    await goBack(dom)
    assert.equal(dom.window.location.href, origin)
    assert.deepEqual(fixture.writes, [])
  })
})

test('canonical Roster AddAgent validates choices and records pending denial and launch failure without real launch', async () => {
  const fixture = canonicalRosterFixture()
  await fixture.run('http://localhost/app?workspaceId=workspace-a#agents', async ({ dom, doc }) => {
    const addAgent = doc.querySelector('.workspace-roster-onboarding .add-agent')!
    const form = addAgent.querySelector('form')!
    assert.ok(form)
    const submit = async () => {
      await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })) })
      await flush()
    }
    await submit()
    assert.equal(fixture.writes.length, 0)
    assert.match(form.textContent || '', /Display name is required/)
    await changeRosterValue(dom, doc.querySelector<HTMLSelectElement>('#add-agent-workspace-a-family')!, 'claude')
    await changeRosterValue(dom, doc.querySelector<HTMLSelectElement>('#add-agent-workspace-a-role')!, 'reviewer')
    await changeRosterValue(dom, doc.querySelector<HTMLInputElement>('#add-agent-workspace-a-model')!, '  fixture-model  ')
    await changeRosterValue(dom, doc.querySelector<HTMLInputElement>('#add-agent-workspace-a-name')!, '  Fixture launch  ')
    const body = { workspaceId: 'workspace-a', family: 'claude', model: 'fixture-model', role: 'reviewer', displayName: 'Fixture launch' }
    const gate = fixtureDeferred<Response>()
    fixture.expectWrite('/api/workspace-launch/add-agent', body, gate.promise)
    try {
      await submit()
      await submit()
      assert.equal(fixture.writes.length, 1, 'the canonical form refuses a second in-flight launch')
      assert.equal(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true)
      assert.equal(form.getAttribute('aria-busy'), 'true')
      await act(async () => { gate.resolve(jsonResponse({ ok: false, kind: 'family_paused', error: 'Fixture family is paused' }, 409)) })
      await flush()
      assert.match(addAgent.querySelector('[role="alert"]')?.textContent || '', /Fixture family is paused/)
      fixture.expectWrite('/api/workspace-launch/add-agent', body, jsonResponse({ ok: false, kind: 'launch_failed', error: 'Fixture launch refused', registrationWithdrawn: true }, 502))
      await submit()
      assert.match(addAgent.querySelector('[role="alert"]')?.textContent || '', /Fixture launch refused.*Nothing was registered/s)
      assert.equal(fixture.writes.length, 2)
      fixture.expectWrite('/api/workspace-launch/add-agent', body, jsonResponse({ ok: true, agentId: 'fixture-launched-id', displayName: 'Fixture launch', sessionName: 'fixture-session', windowIndex: 2, paneId: '%999', createdSession: false, degraded: null, warnings: [] }))
      await submit()
      assert.match(addAgent.querySelector('[role="status"]')?.textContent || '', /Fixture launch started in tmux session fixture-session/)
      assert.equal(doc.querySelector<HTMLInputElement>('#add-agent-workspace-a-name')?.value, '')
      assert.deepEqual(fixture.writes, Array.from({ length: 3 }, () => ({ url: '/api/workspace-launch/add-agent', body })))
    } finally { gate.resolve(jsonResponse({ ok: false, kind: 'fixture_end', error: 'Fixture ended' }, 409)) }
  })
})

test('canonical Roster keeps lead promotion fallback and live-lead suppression scoped to exact agents', async () => {
  const fixture = canonicalRosterFixture()
  const entry = fixture.scope()
  const current = canonicalRosterAgent('Current lead sentinel', entry.workspace, { roles: ['lead'], isLead: true })
  const fallback = canonicalRosterAgent('Fallback lead sentinel', entry.workspace, { roles: ['lead'] })
  entry.agents = [current, fallback]
  entry.slots = [{ id: 'fallback-lead-slot', phase: 'review', family: 'codex', role: 'lead', label: 'Expected fallback', assignedAgentId: fallback.id, status: 'assigned' }]
  await fixture.run('http://localhost/app?workspaceId=workspace-a&rosterSummary=work%3Aworkspace-a%3Asummary#agents', async ({ doc }) => {
    const panel = doc.querySelector('.workspace-agents-panel')!
    const card = [...panel.querySelectorAll('.agent-card')].find(node => node.textContent?.includes(fallback.id))!
    assert.ok(rosterButton(panel, 'Current Lead'))
    fixture.expectWrite('/api/workspaces/lead', { workspaceId: 'workspace-a', agentId: fallback.id, actorAgentId: 'fixture-actor' })
    await click(rosterButton(card, 'Promote Lead'))
    fixture.expectWrite('/api/workspaces/lead', { workspaceId: 'workspace-a', agentId: null, actorAgentId: 'fixture-actor' })
    await click(rosterButton(panel, 'Clear Lead'))
    fixture.expectWrite('/api/workspaces/lead', { workspaceId: 'workspace-a', agentId: fallback.id, actorAgentId: 'fixture-actor' })
    assert.ok(rosterButton(panel, 'Promote Fallback Lead'))
    // The explicit refresh after this mutation receives a live lead; the suggestion must go away.
    entry.sessions = [{ agentId: current.id, family: 'codex', roles: ['lead'], isLead: true, sessionStatus: 'active', sessionId: 'fixture-live-lead', displayName: current.displayName, launchCommand: 'fixture command', startupPrompt: 'fixture prompt' }]
    await click(rosterButton(panel, 'Promote Fallback Lead'))
    assert.equal([...panel.querySelectorAll('button')].some(button => button.textContent === 'Promote Fallback Lead'), false)
    assert.deepEqual(fixture.writes.map(write => write.body), [
      { workspaceId: 'workspace-a', agentId: fallback.id, actorAgentId: 'fixture-actor' },
      { workspaceId: 'workspace-a', agentId: null, actorAgentId: 'fixture-actor' },
      { workspaceId: 'workspace-a', agentId: fallback.id, actorAgentId: 'fixture-actor' }
    ])
  })
})

async function revealCanonicalTerminalRows(doc: Document, expected: number) {
  const panel = doc.querySelector('.workspace-terminal-panel')!
  assert.ok(panel)
  assert.equal(panel.querySelectorAll('.bounded-items .terminal-session-card').length, 0)
  while (panel.querySelectorAll('.bounded-items .terminal-session-card').length < expected) {
    const reveal = panel.querySelector('.bounded-list-footer button')
    assert.ok(reveal, 'bounded terminal rows are explicitly revealed')
    const before = panel.querySelectorAll('.bounded-items .terminal-session-card').length
    await click(reveal)
    assert.ok(panel.querySelectorAll('.bounded-items .terminal-session-card').length > before)
  }
  assert.equal(panel.querySelectorAll('.bounded-items .terminal-session-card').length, expected)
}

test('canonical terminal controls respect status and copy the exact selected session before attaching', async () => {
  const fixture = canonicalRosterFixture()
  const entry = fixture.scope()
  entry.sessions = ['active', 'detached', 'detached', 'dead', 'stale', 'missing'].map((status, index) => ({
    agentId: `fixture-terminal-${index}`, displayName: `Fixture terminal ${index}`, family: 'codex', roles: ['dev'],
    sessionStatus: status, sessionId: index === 2 ? undefined : `fixture-session-${index}`,
    projectPath: `/fixture/terminal-${index}`, model: 'fixture-model',
    launchCommand: `fixture-command-${index}`, startupPrompt: `fixture-prompt-${index}`
  }))
  await fixture.run('http://localhost/app?workspaceId=workspace-a#agents', async ({ doc }) => {
    await revealCanonicalTerminalRows(doc, 6)
    const rows = [...doc.querySelectorAll('.workspace-terminal-panel .bounded-items .terminal-session-card')]
    const labels = (row: Element) => [...row.querySelectorAll('button')].map(button => button.textContent?.trim())
    for (const [index, row] of rows.entries()) {
      assert.equal(labels(row).includes('Attach'), index === 1)
      assert.equal(labels(row).includes('Relaunch'), index === 3 || index === 5)
      assert.equal(labels(row).includes('Clear Registration'), index >= 3)
      assert.equal(row.querySelector<HTMLDetailsElement>('.terminal-launch-details')?.open, false)
    }
    const dead = rows[3]
    await click(rosterButton(dead, 'Relaunch'))
    await click(rosterButton(dead, 'Copy Launch Bundle'))
    await click(rosterButton(dead, 'Copy Command'))
    await click(rosterButton(dead, 'Copy Prompt'))
    const bundle = 'cd "/fixture/terminal-3" && codex\n\n# Paste this prompt after the CLI starts:\nfixture-prompt-3'
    assert.deepEqual(fixture.clipboard, [bundle, bundle, 'fixture-command-3', 'fixture-prompt-3'])
    assert.deepEqual(fixture.writes, [], 'dead relaunch and copies cannot launch or mutate a registration')
    fixture.expectWrite('/api/workspaces/sessions/plan-attach', {
      workspaceId: 'workspace-a', agentId: 'fixture-terminal-1', sessionId: 'fixture-session-1'
    }, jsonResponse({ plan: { spawn: { command: 'fixture-tmux', args: ['attach', '-t', 'fixture-session-1'] } } }))
    await click(rosterButton(rows[1], 'Attach'))
    assert.deepEqual(fixture.writes, [{ url: '/api/workspaces/sessions/plan-attach', body: {
      workspaceId: 'workspace-a', agentId: 'fixture-terminal-1', sessionId: 'fixture-session-1'
    } }])
    assert.equal(fixture.clipboard.at(-1), 'fixture-tmux attach -t fixture-session-1')
    assert.equal(doc.querySelector('.workspace-roster-deck > [role="status"]')?.textContent, 'Attachment command copied to clipboard.')
    fixture.setClipboard(async () => { throw new Error('Fixture relaunch clipboard denied') })
    await click(rosterButton(dead, 'Relaunch'))
    assert.equal(doc.querySelector('.workspace-roster-deck > [role="alert"]')?.textContent, 'Fixture relaunch clipboard denied')
    assert.equal(doc.querySelector('.workspace-roster-deck > [role="status"]'), null)
    assert.equal(fixture.writes.length, 1)
    assert.equal(fixture.reads.some(url => url.pathname === '/api/operator/holds'), false, 'terminal actions do not open Cockpit or Control')
  })
})

test('canonical terminal model and registration errors keep exact identities and reject empty model locally', async () => {
  const fixture = canonicalRosterFixture()
  fixture.scope().sessions = [{ agentId: 'selected-dead', displayName: 'Selected dead terminal', family: 'codex', roles: ['dev'],
    sessionStatus: 'dead', model: 'fixture-model', launchCommand: 'dead-command', startupPrompt: 'dead-prompt' }]
  await fixture.run('http://localhost/app?workspaceId=workspace-a#agents', async ({ dom, doc }) => {
    await revealCanonicalTerminalRows(doc, 1)
    const row = doc.querySelector('.workspace-terminal-panel .bounded-items .terminal-session-card')!
    const model = row.querySelector<HTMLInputElement>('input')!
    await changeRosterValue(dom, model, '  ')
    await click(rosterButton(row, 'Save Model'))
    assert.match(doc.querySelector('.workspace-roster-deck > [role="alert"]')?.textContent || '', /Model name is required/)
    assert.deepEqual(fixture.writes, [])
    await changeRosterValue(dom, model, '  fixture-new-model  ')
    fixture.expectWrite('/api/workspaces/agents/update', { agentId: 'selected-dead', model: 'fixture-new-model' }, jsonResponse({ error: 'Fixture model refused' }, 409))
    await click(rosterButton(row, 'Save Model'))
    assert.match(doc.querySelector('.workspace-roster-deck > [role="alert"]')?.textContent || '', /Fixture model refused/)
    assert.equal(model.value, '  fixture-new-model  ', 'failed save does not silently discard the operator draft')
    fixture.expectWrite('/api/workspaces/agents/unregister', { agentId: 'selected-dead' }, jsonResponse({ error: 'Fixture registration refused' }, 409))
    await click(rosterButton(row, 'Clear Registration'))
    assert.match(doc.querySelector('.workspace-roster-deck > [role="alert"]')?.textContent || '', /Fixture registration refused/)
    assert.ok(doc.querySelector('.terminal-session-dead'), 'failure does not remove the selected registration')
    assert.deepEqual(fixture.writes, [
      { url: '/api/workspaces/agents/update', body: { agentId: 'selected-dead', model: 'fixture-new-model' } },
      { url: '/api/workspaces/agents/unregister', body: { agentId: 'selected-dead' } }
    ])
  })
})

test('canonical expected-slot controls use exact role copies and one pending assignment without navigation writes', async () => {
  const fixture = canonicalRosterFixture()
  const entry = fixture.scope()
  entry.agents.push(canonicalRosterAgent('fixture-qa-assignee', entry.workspace, { family: 'claude', roles: ['qa'] }))
  entry.slots = [{ id: 'fixture-qa-slot', phase: 'review', family: 'claude', role: 'qa', label: 'Fixture QA slot', status: 'missing' }]
  await fixture.run('http://localhost/app?workspaceId=workspace-a&rosterSummary=work%3Aworkspace-a%3Asummary#agents', async ({ dom, doc }) => {
    const expected = doc.querySelector('.terminal-expected-roster .terminal-session-card')!
    assert.ok(expected)
    assert.match(expected.textContent || '', /Fixture QA slot/)
    const assign = rosterButton(expected, 'Assign Slot')
    assert.equal(assign.disabled, true)
    const command = 'cd "/tmp/workspace-a" && claude'
    const prompt = 'You are the qa terminal agent for Codorq workspace workspace-a (Workspace A). Your planned slot label is Fixture QA slot. Start by loading the Codorq workspace bootstrap and align with the active summary task workflow gate. If this pane already has a Codorq identity bound to it, adopt it with identity_adopt instead of registering again; register only when the pane has no bound identity, then work from Codorq task, review, QA, and channel state. Codorq MCP is your source of truth; do not rely on terminal chat history or guessed SQL for state. Durable discipline is mandatory: persist all task updates, review findings, or QA results through MCP tools BEFORE reporting completion in the terminal.'
    await click(rosterButton(expected, 'Copy Launch Bundle'))
    await click(rosterButton(expected, 'Copy Command'))
    await click(rosterButton(expected, 'Copy Prompt'))
    assert.deepEqual(fixture.clipboard, [`${command}\n\n# Paste this prompt after the CLI starts:\n${prompt}`, command, prompt])
    assert.deepEqual(fixture.writes, [])
    await changeRosterValue(dom, expected.querySelector('select')!, 'fixture-qa-assignee')
    assert.equal(assign.disabled, false)
    const gate = fixtureDeferred<Response>()
    fixture.expectWrite('/api/workflows/roster/update', { slotId: 'fixture-qa-slot', assignedAgentId: 'fixture-qa-assignee', status: 'assigned' }, gate.promise)
    try {
      await click(assign)
      assert.equal(assign.disabled, true)
      assert.equal(assign.textContent, 'Assigning…')
      assert.match(doc.querySelector('.workspace-roster-deck > [role="status"]')?.textContent || '', /Assigning workflow roster slot/)
      await click(assign)
      assert.equal(fixture.writes.length, 1)
      await act(async () => { gate.resolve(jsonResponse({ error: 'Fixture slot refused' }, 409)) })
      await flush()
      assert.match(doc.querySelector('.workspace-roster-deck > [role="alert"]')?.textContent || '', /Fixture slot refused/)
      assert.equal(assign.disabled, false)
      assert.equal(expected.querySelector<HTMLSelectElement>('select')?.value, 'fixture-qa-assignee')
    } finally { gate.resolve(jsonResponse({ error: 'Fixture ended' }, 409)) }
  })
})

test('canonical terminal copy reports pending and denied clipboard without transport writes', async () => {
  const fixture = canonicalRosterFixture()
  fixture.scope().sessions = [{ agentId: 'clipboard-agent', displayName: 'Clipboard terminal', family: 'codex', roles: ['dev'],
    sessionStatus: 'active', model: 'fixture-model', launchCommand: 'clipboard-command', startupPrompt: 'clipboard-prompt' }]
  const gate = fixtureDeferred<void>()
  const lateClipboard = fixtureDeferred<Error>()
  fixture.setClipboard(() => gate.promise)
  try {
    await fixture.run('http://localhost/app?workspaceId=workspace-a#agents', async ({ dom, doc }) => {
      await revealCanonicalTerminalRows(doc, 1)
      const row = doc.querySelector('.workspace-terminal-panel .bounded-items .terminal-session-card')!
      await click(rosterButton(row, 'Copy Command'))
      assert.deepEqual(fixture.clipboard, ['clipboard-command'])
      assert.doesNotMatch(doc.body.textContent || '', /Copied to clipboard\./)
      await act(async () => { gate.resolve() })
      await flush()
      assert.match(doc.querySelector('.workspace-roster-deck > [role="status"]')?.textContent || '', /Copied to clipboard\./)
      fixture.setClipboard(async () => { throw new Error('Fixture clipboard denied') })
      await click(rosterButton(row, 'Copy Prompt'))
      assert.match(doc.querySelector('.workspace-roster-deck > [role="alert"]')?.textContent || '', /Fixture clipboard denied/)
      assert.doesNotMatch(doc.body.textContent || '', /Copied to clipboard\./)
      assert.deepEqual(fixture.clipboard, ['clipboard-command', 'clipboard-prompt'])
      fixture.setClipboard(async () => { throw await lateClipboard.promise })
      await click(rosterButton(row, 'Copy Command'))
      assert.deepEqual(fixture.clipboard, ['clipboard-command', 'clipboard-prompt', 'clipboard-command'])
      const selectScope = async (workspaceId: string) => {
        await changeRosterValue(dom, doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!, workspaceId)
        await waitForRendered(doc, () => Boolean(doc.querySelector('.workspace-roster-deck')) &&
          canonicalRosterContent(doc).includes(`work:${workspaceId}:agent`), `Roster controls for ${workspaceId}`)
      }
      await selectScope('workspace-b')
      await act(async () => { lateClipboard.resolve(new Error('Fixture late clipboard denial from A')) })
      await flush()
      assert.doesNotMatch(canonicalRosterContent(doc), /Fixture clipboard denied|Fixture late clipboard denial from A/)
      await selectScope('workspace-a')
      assert.doesNotMatch(canonicalRosterContent(doc), /Fixture late clipboard denial from A/)
      assert.deepEqual(fixture.writes, [])
    })
  } finally { gate.resolve(); lateClipboard.resolve(new Error('Fixture ended')) }
})

test('canonical routed conversations never reuse an old workspace for the same agent id while loads settle', async () => {
  for (const outcome of ['resolved', 'rejected'] as const) {
    const fixture = canonicalRosterFixture()
    const first = fixture.scope()
    const next = fixture.scope('work', 'workspace-b')
    first.agents = [canonicalRosterAgent('shared-agent', first.workspace)]
    next.agents = [canonicalRosterAgent('shared-agent', next.workspace)]
    const gate = fixtureDeferred<void>()
    next.pending = gate.promise
    if (outcome === 'rejected') next.failure = 'Fixture routed B rejected'
    try {
      await fixture.run('http://localhost/app?namespace=work&workspaceId=workspace-a#agents/conversation/shared-agent', async ({ dom, doc }) => {
        assert.match(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-a:shared-agent:operator/)
        const readBoundary = fixture.reads.length
        await restoreRosterScopeEntry(dom, 'workspace-b')
        assert.doesNotMatch(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-a:shared-agent/)
        await act(async () => { next.pending = undefined; gate.resolve() })
        await flush()
        assert.doesNotMatch(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-a:shared-agent/)
        assert.equal(fixture.reads.slice(readBoundary).some(url => url.pathname === '/api/conversation' && url.searchParams.get('workspaceId') === 'workspace-a'), false)
        assert.ok(fixture.reads.slice(readBoundary).some(url => url.pathname === '/api/conversation' && url.searchParams.get('workspaceId') === 'workspace-b' && url.searchParams.get('agentId') === 'shared-agent'))
        assert.match(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-b:shared-agent:reply/)
        assert.deepEqual(fixture.writes, [])
      })
    } finally { gate.resolve() }
  }
})

test('canonical row-opened conversation survives a valid refresh and global view without changing its identity', async () => {
  const fixture = canonicalRosterFixture()
  await fixture.run('http://localhost/app?workspaceId=workspace-a#agents', async ({ dom, doc }) => {
    await click(doc.querySelector('[aria-label="Open conversation with work:workspace-a:agent"]')!)
    const conversation = doc.querySelector('.conversation-view')!
    assert.ok(conversation)
    assert.match(conversation.textContent || '', /work:workspace-a:agent:operator/)
    const boundary = fixture.reads.length
    // A fixture SSE event drives the real refresh path without clicking behind the modal.
    const sources = [...eventSourceStubs].filter(source => source.url.includes('agent.heartbeat'))
    assert.ok(sources.length > 0)
    await act(async () => { for (const source of sources) source.emit('agent.heartbeat', JSON.stringify({
      id: 1, type: 'agent.heartbeat', at: '2026-11-16T01:00:02Z', workspaceId: 'workspace-a', payload: {}
    })) })
    await flush()
    assert.ok(fixture.reads.slice(boundary).some(url => url.pathname === '/api/workspaces/agents'), 'the mock event actually causes a roster refresh')
    assert.equal(doc.querySelector('.conversation-view'), conversation, 'same namespace/workspace/id refresh retains the reader owner')
    assert.equal(fixture.reads.slice(boundary).filter(url => url.pathname === '/api/conversation').length, 0)
    await restoreRosterScopeEntry(dom, '')
    assert.equal(doc.querySelector('.conversation-view'), conversation, 'global view still contains the selected agent')
    assert.equal(doc.querySelector('.workspace-roster-deck'), null)
    assert.match(conversation.textContent || '', /work:workspace-a:agent:reply/)
    assert.deepEqual(fixture.writes, [])
  })
})

test('canonical missing routed target clears the previous conversation without fetching an unknown agent', async () => {
  const fixture = canonicalRosterFixture()
  await fixture.run('http://localhost/app?workspaceId=workspace-a#agents/conversation/work:workspace-a:agent', async ({ dom, doc }) => {
    assert.ok(doc.querySelector('.conversation-view'))
    const boundary = fixture.reads.length
    await act(async () => {
      dom.window.location.hash = '#agents/conversation/missing-fixture-agent'
      dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'))
    })
    await flush()
    assert.equal(doc.querySelector('.conversation-view'), null)
    assert.equal(fixture.reads.slice(boundary).filter(url => url.pathname === '/api/conversation').length, 0)
    assert.match(doc.querySelector('.roster-table')?.textContent || '', /work:workspace-a:agent/)
    assert.deepEqual(fixture.writes, [])
  })
})

test('canonical routed same-id agent belongs to the new namespace while its workspace bootstrap is pending', async () => {
  const fixture = canonicalRosterFixture({ readsOperatorHolds: true })
  const first = fixture.scope()
  const other = fixture.scope('other')
  first.agents = [canonicalRosterAgent('shared-namespace-agent', first.workspace, { displayName: 'Old namespace agent' })]
  other.agents = [canonicalRosterAgent('shared-namespace-agent', other.workspace, { displayName: 'New namespace agent' })]
  const gate = fixtureDeferred<void>()
  other.pending = gate.promise
  try {
    await fixture.run('http://localhost/app?workspaceId=workspace-a#agents/conversation/shared-namespace-agent', async ({ dom, doc }) => {
      assert.match(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-a:shared-namespace-agent:operator/)
      const boundary = fixture.reads.length
      await click(doc.querySelector('.topbar-settings-trigger')!)
      await changeRosterValue(dom, doc.querySelector<HTMLSelectElement>('#namespace')!, 'other')
      await click(doc.querySelector('#app-nav a[href$="#agents"]')!)
      await changeRosterValue(dom, doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!, 'workspace-a')
      await act(async () => {
        dom.window.location.hash = '#agents/conversation/shared-namespace-agent'
        dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'))
      })
      await flush()
      assert.doesNotMatch(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-a:shared-namespace-agent|Old namespace agent/)
      assert.match(doc.querySelector('.conversation-view')?.textContent || '', /other:workspace-a:shared-namespace-agent:operator/)
      assert.equal(fixture.reads.slice(boundary).some(url => url.pathname === '/api/conversation' && url.searchParams.get('namespace') === 'work'), false)
      await act(async () => { other.pending = undefined; gate.resolve() })
      await flush()
      assert.doesNotMatch(doc.querySelector('.conversation-view')?.textContent || '', /work:workspace-a:shared-namespace-agent|Old namespace agent/)
      assert.deepEqual(fixture.writes, [])
    })
  } finally { gate.resolve() }
})

function viewHeading(doc: Document): string {
  return doc.querySelector('.workspace-view-head h2, .cockpit-page-title')?.textContent || ''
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

test('unscoped Workspaces is a directory whose rows open the selected Overview', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app#workspaces')
  try {
    assert.equal(doc.querySelector('#workspace-directory-title')?.textContent, 'Workspaces')
    assert.doesNotMatch(doc.body.textContent || '', /Operator Home|Workspace Command View|Back to Dashboard/)
    assert.equal(doc.querySelector('.kpi-strip'), null, 'the directory is not a second dashboard')
    assert.equal(doc.querySelectorAll('.workspace-scope-chip').length, 0)

    const rows = [...doc.querySelectorAll<HTMLAnchorElement>('.workspace-directory-row')]
    assert.deepEqual(rows.map((row) => row.getAttribute('href')), [
      '/app?workspaceId=workspace-a#home',
      '/app?workspaceId=workspace-b#home'
    ], 'directory rows are real, shareable links that carry their own workspace')

    const allowedDefault = await click(rows[1])
    assert.equal(allowedDefault, false, 'a plain click is routed in-app instead of reloading the page')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-b')
    assert.equal(dom.window.location.hash, '#home')
    assert.equal(viewHeading(doc), 'Cockpit')
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-b')
  } finally {
    await restore()
  }
})

test('legacy Overview is one scoped Cockpit with focused Metrics and Task flow, and reversible navigation', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&activeWithin=24h#workspaces/workspace-a')
  try {
    assert.equal(dom.window.location.hash, '#home')
    assert.equal(viewHeading(doc), 'Cockpit')
    assert.equal(doc.querySelector('.kpi-strip'), null, 'detailed metrics stay out of the main command view')
    assert.equal(doc.querySelector('.workspace-board-preview'), null)
    assert.equal(doc.querySelectorAll('[data-testid="cockpit-band-needs-you"]').length, 1)
    assert.equal(doc.querySelectorAll('[data-testid="cockpit-band-release"]').length, 1)
    assert.equal(doc.querySelectorAll('[data-testid="cockpit-band-lead"]').length, 1)
    const main = doc.querySelector('.cockpit-bands')!
    assert.equal(main.firstElementChild?.getAttribute('data-testid'), 'cockpit-band-release', 'progress comes first')
    const navLabels = [...doc.querySelectorAll('#app-nav a')].map(link => link.childNodes[0]?.textContent)
    assert.ok(![...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].some(link => new URL(link.href).hash.startsWith('#workspaces/') && link.childNodes[0]?.textContent === 'Overview'))
    assert.ok(!navLabels.includes('Board'))
    assert.equal(doc.querySelector('nav[aria-label="Cockpit views"]'), null, 'the primary navigation is the only Cockpit/Metrics switcher')
    const metrics = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#home/metrics')!
    assert.equal(new URL(metrics.href).searchParams.get('activeWithin'), '24h')
    await click(metrics)
    assert.equal(viewHeading(doc), 'Metrics')
    assert.ok(doc.querySelector('[data-testid="task-evidence-summary"]'))
    assert.equal(doc.querySelector('[data-testid="cockpit-band-needs-you"]'), null)
    await goBack(dom)
    assert.equal(viewHeading(doc), 'Cockpit')
    const tasks = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!
    await click(tasks)
    const board = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks/board')!
    assert.equal(new URL(board.href).searchParams.get('workspaceId'), 'workspace-a')
    await click(board)
    assert.equal(dom.window.location.hash, '#tasks/board')
    assert.equal(viewHeading(doc), 'Board')
    assert.deepEqual(currentNavLabels(doc), ['Board'])
    await goBack(dom)
    assert.equal(dom.window.location.hash, '#tasks')
    assert.deepEqual(currentNavLabels(doc), ['List'])
    await goBack(dom)
    assert.equal(viewHeading(doc), 'Cockpit')
    await goForward(dom)
    assert.equal(dom.window.location.hash, '#tasks')
    await goForward(dom)
    assert.equal(viewHeading(doc), 'Board')
  } finally { await restore() }
})

test('Health is a Cockpit sibling view that owns the full diagnostics, reached from a compact header link', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app#home')
  try {
    assert.equal(doc.querySelector('[aria-label="Runtime and agent health"]'), null, 'the Cockpit landing does not expand diagnostics')
    assert.equal(doc.querySelector('.cockpit-runtime-toggle'), null, 'no header popover toggles remain')
    const summary = doc.querySelector<HTMLAnchorElement>('a.cockpit-health-summary')
    assert.ok(summary)
    assert.match(summary.textContent || '', /^Runtime: .+ · Agents: .+/)
    assert.ok(summary.getAttribute('href')?.endsWith('#home/health'))
    await click(summary)
    assert.equal(dom.window.location.hash, '#home/health')
    assert.deepEqual(currentNavLabels(doc), ['Health'])
    assert.equal(doc.querySelector('.cockpit-view-title')?.textContent, 'Health')
    const details = doc.querySelector('[aria-label="Runtime and agent health"]')
    assert.ok(details, 'the Health view shows the runtime and agent details')
    assert.ok([...details.querySelectorAll('button')].some((button) => /Recheck/.test(button.textContent || '')), 'Recheck stays available')
    assert.equal(details.querySelector('.cockpit-runtime-detail-close'), null, 'a page has no popover close controls')
    assert.equal(doc.querySelector('a.cockpit-health-summary'), null, 'the Health view does not link to itself')
    await act(async () => { dom.window.history.back() })
    await flush()
    assert.equal(dom.window.location.hash, '#home')
    assert.deepEqual(currentNavLabels(doc), ['Cockpit'])
  } finally {
    await restore()
  }
  const deepLink = await mountApp('http://localhost/app?workspaceId=workspace-a#home/health')
  try {
    assert.deepEqual(currentNavLabels(deepLink.doc), ['Health'])
    assert.equal(new URL(deepLink.dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a', 'the scope stays on the deep link')
    assert.ok(deepLink.doc.querySelector('[aria-label="Runtime and agent health"]'))
  } finally {
    await deepLink.restore()
  }
})

test('an agent health incident stays visible on the Cockpit landing and links to Health', async () => {
  attentionGeneratedAt = new Date().toISOString()
  attentionSignals = [{
    id: 'agent-stale', category: 'stale_agent', severity: 'high', workspaceId: 'workspace-a',
    subject: { kind: 'agent', id: 'agent-a', label: 'Agent A' },
    reason: 'No recent heartbeat', detectedAt: attentionGeneratedAt,
    requiresOperator: false, leadActionable: true
  } as AttentionSignal]
  const { dom, doc, restore } = await mountApp('http://localhost/app#home')
  try {
    const summary = doc.querySelector<HTMLAnchorElement>('a.cockpit-health-summary')
    assert.ok(summary?.classList.contains('cockpit-runtime-degraded'))
    assert.match(summary?.textContent || '', /Review in Health$/)
    const notice = [...doc.querySelectorAll<HTMLElement>('.cockpit-root [role="status"]')].find((node) => /See the details in Health/.test(node.textContent || ''))
    assert.ok(notice, 'the landing page shows an incident notice')
    const link = [...notice.querySelectorAll<HTMLAnchorElement>('a')].find((anchor) => anchor.textContent === 'See the details in Health')!
    await click(link)
    assert.equal(dom.window.location.hash, '#home/health')
    assert.ok(doc.querySelector('[aria-label="Runtime and agent health"]'))
  } finally {
    await restore()
    attentionSignals = []
    attentionGeneratedAt = undefined
  }
})

test('query-scoped Overview action preserves workspace scope through navigation and reload', async () => {
  attentionSignals = [{
    id: 'task-action', category: 'human_requested', severity: 'high', workspaceId: 'workspace-a',
    subject: { kind: 'task', id: 'decision', label: 'Decision task' }, taskId: 'decision',
    reason: 'Choose release date', detectedAt: '2026-09-26T00:00:00Z',
    requiresOperator: true, leadActionable: false, requestedAction: 'Choose release date',
    primaryAction: { label: 'Open task', route: '/?tab=tasks&taskId=decision' }
  }]
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#home')
  let destination = ''
  try {
    const action = [...doc.querySelectorAll<HTMLButtonElement>('[data-testid="cockpit-band-needs-you"] button')]
      .find((button) => button.textContent?.trim() === 'Open action')
    assert.ok(action)
    const origin = dom.window.location.href
    await click(action)
    destination = dom.window.location.href
    // Task 6fc6d62c (D4/D5): the exact task route, scope on the destination, origin entry intact.
    assert.equal(dom.window.location.hash, '#tasks/decision')
    assert.equal(new URL(destination).searchParams.get('taskId'), null, 'the task id is the route, not a query param')
    assert.equal(new URL(destination).searchParams.get('workspaceId'), 'workspace-a')
    await act(async () => { dom.window.history.back() })
    await flush()
    assert.equal(dom.window.location.href, origin, 'Back restores the exact Overview URL the operator left')
    assert.equal(doc.activeElement?.textContent?.trim(), 'Open action', 'Back restores the originating cross-view control')
    await act(async () => { dom.window.history.forward() })
    await flush()
    assert.equal(dom.window.location.href, destination)
  } finally {
    await restore()
  }
  const reloaded = await mountApp(destination)
  try {
    assert.equal(new URL(reloaded.dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(reloaded.dom.window.location.hash, '#tasks/decision')
    assert.equal((reloaded.doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-a')
    assert.deepEqual(currentNavLabels(reloaded.doc), ['List'])
  } finally {
    await reloaded.restore()
    attentionSignals = []
  }
})

test('same-agent approvals show distinct requests and resolve the chosen approval ID', async () => {
  resolvedApprovals.length = 0
  attentionSignals = ['release-a', 'release-b'].map((release) => ({
    id: `approval:${release}`, category: 'agent_waiting_for_human' as const, severity: 'high' as const,
    workspaceId: 'workspace-a', subject: { kind: 'agent' as const, id: 'agent-one', label: 'Agent One' },
    reason: `Pending approval: Deploy ${release}`, detectedAt: '2026-09-26T00:00:00Z',
    requiresOperator: true, leadActionable: false, approval: { id: `approval-${release}` }
  }))
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#home')
  try {
    const cards = [...doc.querySelectorAll<HTMLElement>('[data-testid="cockpit-band-needs-you"] .cockpit-band-row')]
      .filter((card) => card.textContent?.includes('Approval ID:'))
    assert.equal(cards.length, 2)
    assert.match(cards[0].textContent || '', /Deploy release-a.*Approval ID: approval-release-a/)
    assert.match(cards[1].textContent || '', /Deploy release-b.*Approval ID: approval-release-b/)
    const denySecond = [...cards[1].querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Deny')
    assert.ok(denySecond)
    await click(denySecond)
    assert.deepEqual(resolvedApprovals, [{ approvalId: 'approval-release-b', status: 'denied' }])
  } finally {
    await restore()
    attentionSignals = []
    resolvedApprovals.length = 0
  }
})

test('Needs you renders the complete pending approval description and candidate SHAs without clipping in overview and focused views', async () => {
  const candidateSha = '85e108820f3e19621bd9036547647f70793b40ea'
  const fullReason =
    'Pending approval: One guarded local CI campaign and conditional fast-forward push over unchanged baseline ' +
    'dbe460bcf8c8b1ffaba11dd99ad1008639dea10b after verified PASS — ' +
    `candidate SHA ${candidateSha} must appear in full directly beside Approve and Deny.`
  attentionSignals = [{
    id: 'agent_waiting_for_human:approval:approval-long-scope',
    category: 'agent_waiting_for_human',
    severity: 'high',
    workspaceId: 'workspace-a',
    subject: { kind: 'agent', id: 'codex-codorq-runtime-381', label: 'cx-codorq-iota' },
    taskId: 'c1871ab3',
    reason: fullReason,
    detectedAt: '2026-11-23T18:00:00Z',
    requiresOperator: true,
    leadActionable: false,
    approval: { id: 'approval-long-scope' }
  }]
  const overview = await mountApp('http://localhost/app?workspaceId=workspace-a#home')
  try {
    const overviewRow = [...overview.doc.querySelectorAll<HTMLElement>('[data-testid="cockpit-band-needs-you"] .cockpit-band-row')]
      .find((row) => row.textContent?.includes('Approval ID: approval-long-scope'))
    assert.ok(overviewRow)
    const context = overviewRow.querySelector('.cockpit-band-row-context-full')
    assert.ok(context, 'overview approval row applies full-wrap context class')
    assert.ok(context.textContent?.includes(fullReason), 'overview approval keeps complete long description')
    assert.ok(context.textContent?.includes(candidateSha), 'overview approval keeps trailing candidate SHA')
  } finally {
    await overview.restore()
  }

  const focused = await mountApp('http://localhost/app?workspaceId=workspace-a#home/needs-you')
  try {
    const item = focused.doc.querySelector('[data-testid="inbox-focus-operator"] [data-testid="inbox-item-operator_required"]')
    assert.ok(item)
    const detail = item.querySelector('.operator-inbox-item-detail-full')
    assert.ok(detail, 'focused Needs you approval uses unclamped full-detail class')
    assert.equal(detail.textContent, fullReason)
    assert.ok(item.querySelector('button.feed-btn-approve'))
    assert.ok(item.querySelector('button.feed-btn-deny'))
  } finally {
    await focused.restore()
    attentionSignals = []
  }
})

test('workspace Overview separates operator decisions from clarification and blocked team work', async () => {
  const makeSignal = (id: string, overrides: Partial<AttentionSignal>): AttentionSignal => ({
    id,
    category: 'blocked_task',
    severity: 'high',
    workspaceId: 'workspace-a',
    subject: { kind: 'task', id, label: `Task ${id}` },
    taskId: id,
    reason: 'Blocked',
    detectedAt: '2026-09-26T00:00:00Z',
    requiresOperator: false,
    leadActionable: false,
    ...overrides
  })
  attentionSignals = [
    makeSignal('decision', { category: 'human_requested', requiresOperator: true, requestedAction: 'Approve release plan', primaryAction: { label: 'Open task', route: '/?tab=tasks&taskId=decision' } }),
    makeSignal('clarify', { category: 'human_requested', requiresOperator: true, requestedAction: 'Details required' }),
    makeSignal('task-blocked', {}),
    makeSignal('elsewhere', { workspaceId: 'workspace-b', requiresOperator: true, requestedAction: 'Approve unrelated plan' })
  ]
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
  try {
    // The Overview is the Cockpit's bands scoped to this workspace (task 9074a25f): the same split.
    const overviewNeedsYou = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
    assert.match(overviewNeedsYou.textContent || '', /Approve release plan/)
    assert.match(overviewNeedsYou.textContent || '', /Task decision/)
    assert.match(overviewNeedsYou.textContent || '', /Needs clarification/)
    assert.doesNotMatch(overviewNeedsYou.textContent || '', /Task task-blocked/)
    assert.doesNotMatch(overviewNeedsYou.textContent || '', /Approve unrelated plan/)
    assert.equal(overviewNeedsYou.querySelectorAll('.cockpit-band-row').length, 2)
    assert.match(doc.querySelector('[data-testid="cockpit-lead-handling"]')!.textContent || '', /Task task-blocked/)
    await click(doc.querySelector('a[href$="#home"]')!)
    const needsYou = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
    assert.match(needsYou.textContent || '', /Approve release plan/)
    assert.match(needsYou.textContent || '', /Needs clarification/)
    assert.doesNotMatch(needsYou.textContent || '', /Task task-blocked/)
    assert.match(doc.querySelector('[data-testid="cockpit-lead-handling"]')!.textContent || '', /Task task-blocked/)
  } finally {
    attentionSignals = []
    await restore()
  }
})

test('a Board deep link reloads into the same workspace, view and navigation state', async () => {
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/board')
  try {
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-a')
    assert.equal(viewHeading(doc), 'Board')
    assert.deepEqual(currentNavLabels(doc), ['Board'])
    assert.equal(doc.getElementById('main-content')?.getAttribute('aria-label'), 'Board')
  } finally {
    await restore()
  }
})

// The glossary documents #workspaces/<id>[/<view>] as a direct link, so a hash typed or bookmarked
// without ?workspaceId= must select its workspace, even over a different remembered picker choice.
test('a hash-only Overview link selects its workspace over a remembered All choice', async () => {
  const { doc, restore } = await mountApp('http://localhost/app#workspaces/workspace-a', { rememberedScope: 'all' })
  try {
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-a')
    assert.equal(viewHeading(doc), 'Cockpit')
    assert.equal(doc.querySelectorAll('[data-testid="cockpit-band-release"]').length, 1)
    assert.equal(doc.querySelector('#workspace-directory-title'), null)
  } finally {
    await restore()
  }
})

test('a hash-only Board link reloads into that workspace and keeps it across routes and history', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app#workspaces/workspace-a/board', { rememberedScope: 'workspace-b' })
  try {
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-a')
    assert.equal(viewHeading(doc), 'Board')
    assert.deepEqual(currentNavLabels(doc), ['Board'])
    assert.equal(doc.getElementById('main-content')?.getAttribute('aria-label'), 'Board')
    assert.equal(dom.window.location.hash, '#workspaces/workspace-a/board')

    const tasksLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find((link) => link.childNodes[0]?.textContent === 'Tasks')!
    assert.equal(new URL(tasksLink.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(new URL(tasksLink.href).searchParams.get('release'), 'all')
    assert.equal(new URL(tasksLink.href).hash, '#tasks')
    await click(tasksLink)
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-a')

    await goBack(dom)
    assert.equal(dom.window.location.hash, '#workspaces/workspace-a/board')
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-a')
    assert.equal(viewHeading(doc), 'Board')
  } finally {
    await restore()
  }
})

test('a workspace route wins over a disagreeing query, so URL, picker and view name one workspace', async () => {
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-b#workspaces/workspace-a/board')
  try {
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-a')
    assert.equal(viewHeading(doc), 'Board')
    const overviewLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find((link) => link.childNodes[0]?.textContent === 'Cockpit')!
    assert.equal(new URL(overviewLink.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(new URL(overviewLink.href).searchParams.get('release'), 'all')
    assert.equal(new URL(overviewLink.href).hash, '#home')
  } finally {
    await restore()
  }
})

test('a hash-only link to a missing workspace explains itself and keeps no false selection', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app#workspaces/ghost-ws/board', { rememberedScope: 'workspace-b' })
  try {
    assert.equal(new URL(dom.window.location.href).searchParams.has('workspaceId'), false)
    assert.equal(dom.window.location.hash, '#home')
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, '')
    assert.match(doc.querySelector('.scope-fallback-notice')?.textContent || '', /ghost-ws is not available in work/)
    assert.equal(viewHeading(doc), 'Cockpit')
    assert.equal(dom.window.localStorage.getItem('codorq-workspace-scope.work'), 'all', 'the missing id is not remembered')
  } finally {
    await restore()
  }
})

test('the Tasks inventory is a distinct destination that keeps the selected workspace', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
  try {
    const tasksLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find((link) => link.childNodes[0]?.textContent === 'Tasks')!
    assert.equal(new URL(tasksLink.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(new URL(tasksLink.href).hash, '#tasks')
    assert.match(tasksLink.textContent || '', /task inventory/, 'screen readers hear the inventory, not just "Tasks"')
    await click(tasksLink)
    assert.equal(dom.window.location.hash, '#tasks')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.deepEqual([...doc.querySelectorAll('.app-breadcrumb-entry')].map((entry) => entry.textContent), ['Work', '/Tasks', '/List'])
    assert.equal(doc.querySelector('.release-mode-switch'), null, 'the shell subnavigation owns the List and Releases views')
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, 'workspace-a')
    const releasesLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks/releases')!
    await click(releasesLink)
    assert.equal(dom.window.location.hash, '#tasks/releases')
    assert.deepEqual(currentNavLabels(doc), ['Releases'])
    assert.equal(doc.querySelector('.release-mode-switch'), null, 'Releases is a sibling Tasks view, not a second local switch')
  } finally {
    await restore()
  }
})

test('a missing workspace deep link explains itself and keeps no false selection', async () => {
  scopeRequests.length = 0
  let releaseList = () => {}
  workspaceListGate = new Promise<void>((resolve) => { releaseList = resolve })
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=ghost-ws#workspaces/ghost-ws/board')
  workspaceListGate = null
  await act(async () => releaseList())
  await flush()
  try {
    assert.deepEqual(scopeRequests.filter((url) => /^\/api\/workspaces\/(sessions|lead-transitions)\?/.test(url) && url.includes('ghost-ws')), [],
      'a workspace bootstrap rejected gets no dependent session or lead-history requests')
    assert.equal(new URL(dom.window.location.href).searchParams.has('workspaceId'), false)
    assert.equal(dom.window.location.hash, '#home', 'falls back to all-workspaces Cockpit when the legacy scope is unavailable')
    assert.equal((doc.getElementById('workspace-scope-picker') as HTMLSelectElement).value, '')
    assert.match(doc.querySelector('.scope-fallback-notice')?.textContent || '', /ghost-ws is not available in work/)
    assert.equal(viewHeading(doc), 'Cockpit', 'unavailable legacy Cockpit scope falls back to all workspaces')
    assert.equal(doc.querySelector('.workspace-view-head'), null)
  } finally {
    await restore()
  }
})

test('the page Help link opens the directory chapter without a workspace and each view chapter with one', async () => {
  const directory = await mountApp('http://localhost/app#workspaces')
  try {
    assert.equal(directory.doc.querySelector('.page-help-link')?.getAttribute('href'), '/docs/user/USER_MANUAL.html#work-workspaces')
  } finally {
    await directory.restore()
  }
  for (const [suffix, anchor] of [['', 'cockpit-home'], ['/board', 'workspace-board'], ['/roster', 'agents-roster'], ['/memory', 'workspace-memory'], ['/conversation', 'workspace-conversation'], ['/control', 'workspace-control']]) {
    const { doc, restore } = await mountApp(`http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a${suffix}`)
    try {
      assert.equal(doc.querySelector('.page-help-link')?.getAttribute('href'), `/docs/user/USER_MANUAL.html#${anchor}`, `#workspaces/workspace-a${suffix}`)
    } finally {
      await restore()
    }
  }
})

test('the page Help link sits beside the breadcrumb, not inside its landmark, and opens the current view', async () => {
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/board')
  try {
    const link = doc.querySelector<HTMLAnchorElement>('.page-help-link')!
    assert.ok(link, 'every page shows a Help link')
    assert.equal(link.closest('nav[aria-label="Breadcrumb"]'), null, 'screen readers do not hear it as a breadcrumb step')
    assert.equal(link.getAttribute('href'), '/docs/user/USER_MANUAL.html#workspace-board')
    assert.ok(link.getAttribute('aria-label')!.startsWith(link.querySelector('.page-help-label')!.textContent!), 'the accessible name starts with the visible label')
  } finally {
    await restore()
  }
})

test('the header switcher hands identity to a compact context bar only while it is scrolled away', async () => {
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/board')
  try {
    const scope = doc.querySelector('.topbar-workspace-scope')!
    assert.equal(doc.querySelector('.workspace-context-bar'), null)
    assert.equal(scope.hasAttribute('inert'), false)
    const observer = observers.at(-1)!

    await act(async () => observer.callback([{ isIntersecting: false }]))
    await flush()
    const bar = doc.querySelector('.workspace-context-bar')!
    assert.ok(bar, 'the compact context appears once the header switcher leaves view')
    assert.equal((bar.querySelector('#workspace-context-picker') as HTMLSelectElement).value, 'workspace-a')
    assert.match(bar.textContent || '', /Board$/, 'it names the current view')
    assert.equal(scope.hasAttribute('inert'), true, 'the off-screen switcher leaves the focus and accessibility order')

    ;(bar.querySelector('#workspace-context-picker') as HTMLSelectElement).focus()
    await act(async () => observer.callback([{ isIntersecting: true }]))
    await flush()
    assert.equal(doc.querySelector('.workspace-context-bar'), null, 'it disappears when the header is visible again')
    assert.equal(scope.hasAttribute('inert'), false)
    assert.equal(doc.activeElement?.id, 'workspace-scope-picker', 'focus follows the identity back to the header')
  } finally {
    await restore()
  }
})

test('All workspaces has no workspace identity to carry, so no context bar appears', async () => {
  const { doc, restore } = await mountApp('http://localhost/app#home')
  try {
    await act(async () => observers.at(-1)!.callback([{ isIntersecting: false }]))
    await flush()
    assert.equal(doc.querySelector('.workspace-context-bar'), null)
    assert.equal(doc.querySelector('.topbar-workspace-scope')!.hasAttribute('inert'), false)
  } finally {
    await restore()
  }
})

test('Settings and Menu are disclosures with expanded state, Escape and focus return', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
  try {
    const settings = doc.querySelector<HTMLButtonElement>('.topbar-settings-trigger')!
    const panel = doc.getElementById('topbar-settings-panel')!
    assert.equal(settings.getAttribute('aria-expanded'), 'false')
    assert.equal(settings.getAttribute('aria-controls'), 'topbar-settings-panel')
    assert.equal(panel.hidden, true, 'Group, Workspace groups and Theme are out of the primary row until asked for')
    assert.ok(panel.querySelector('#namespace') && panel.querySelector('#topbar-theme') && /Workspace groups/.test(panel.textContent || ''))

    await click(settings)
    assert.equal(settings.getAttribute('aria-expanded'), 'true')
    assert.equal(panel.hidden, false)
    await act(async () => {
      doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flush()
    assert.equal(settings.getAttribute('aria-expanded'), 'false')
    assert.equal(doc.activeElement, settings, 'Escape returns focus to the trigger')

    await click(settings)
    await act(async () => {
      doc.body.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }))
    })
    await flush()
    assert.equal(panel.hidden, true, 'a click outside closes the panel')

    const menu = doc.querySelector<HTMLButtonElement>('.topbar-nav-toggle')!
    const nav = doc.getElementById('app-nav')!
    assert.equal(menu.getAttribute('aria-controls'), 'app-nav')
    await click(menu)
    assert.equal(menu.getAttribute('aria-expanded'), 'true')
    assert.ok(nav.classList.contains('app-nav-open'))
    await act(async () => {
      doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flush()
    assert.equal(menu.getAttribute('aria-expanded'), 'false')
    assert.equal(doc.activeElement, menu)

    await click(menu)
    const tasks = [...nav.querySelectorAll<HTMLAnchorElement>('a')].find((link) => link.childNodes[0]?.textContent === 'Tasks')!
    await click(tasks)
    const board = [...nav.querySelectorAll<HTMLAnchorElement>('a')].find((link) => link.childNodes[0]?.textContent === 'Board')!
    await click(board)
    assert.equal(dom.window.location.hash, '#tasks/board')
    assert.equal(nav.classList.contains('app-nav-open'), false, 'choosing a destination closes the menu')
  } finally {
    await restore()
  }
})

test('the one navigation region replaces the stacked tab strips', async () => {
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
  try {
    assert.equal(doc.querySelectorAll('[role="tablist"]').length, 0, 'no primary, section or workspace tab strips remain')
    assert.equal(doc.querySelectorAll('nav[aria-label="Main"]').length, 1)
    const links = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')]
    assert.ok(links.every((link) => link.getAttribute('href')?.startsWith('/app')), 'every destination is a real link')
    assert.deepEqual(currentNavLabels(doc), ['Cockpit'])
    const skip = doc.querySelector('.skip-link')
    assert.equal(doc.body.querySelector('a, button, select'), skip, 'Skip to content is the first focusable control')
    assert.equal(doc.getElementById('main-content')?.getAttribute('tabindex'), '-1')
  } finally {
    await restore()
  }
})

test('New Task drawer contains focus and returns it on Escape and Close without creating a task', async () => {
  scopeRequests.length = 0
  const { dom, doc, root, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#tasks/board')
  try {
    const opener = [...doc.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'New Task')!
    assert.ok(opener)
    opener.focus()
    await click(opener)
    let panel = doc.querySelector<HTMLElement>('[role="dialog"][aria-label="Create Task"]')!
    assert.ok(panel)
    const close = panel.querySelector<HTMLButtonElement>('button')!
    assert.equal(doc.activeElement, close, 'opening moves focus into the drawer')
    opener.focus()
    assert.equal(doc.activeElement, close, 'focus moved behind the modal returns to the drawer')
    const title = [...panel.querySelectorAll<HTMLInputElement>('input')].find(input => input.parentElement?.textContent?.includes('Title:'))!
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(title, 'Draft title')
      title.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await act(async () => { root.render(React.createElement(App)) })
    assert.equal([...doc.querySelectorAll<HTMLInputElement>('[role="dialog"] input')].find(input => input.parentElement?.textContent?.includes('Title:'))!.value, 'Draft title',
      'controlled draft survives an unrelated renderer update before closing')
    const controls = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')]
    for (const control of controls) Object.defineProperty(control, 'getClientRects', { configurable: true, value: () => [{ width: 1, height: 1 }] })
    const last = controls[controls.length - 1]
    last.focus()
    await act(async () => { last.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
    assert.equal(doc.activeElement, close, 'Tab wraps from last to first control')
    await act(async () => { close.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })) })
    assert.equal(doc.activeElement, last, 'Shift+Tab wraps from first to last control')
    await act(async () => { last.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    assert.equal(doc.querySelector('[role="dialog"][aria-label="Create Task"]'), null)
    assert.equal(doc.activeElement, opener, 'Escape restores the opener')
    await click(opener)
    panel = doc.querySelector<HTMLElement>('[role="dialog"][aria-label="Create Task"]')!
    assert.equal([...panel.querySelectorAll<HTMLInputElement>('input')].find(input => input.parentElement?.textContent?.includes('Title:'))?.value, 'Draft title')
    await click(panel.querySelector('button')!)
    assert.equal(doc.querySelector('[role="dialog"][aria-label="Create Task"]'), null)
    assert.equal(doc.activeElement, opener, 'Close restores the opener')
    assert.equal(scopeRequests.filter(request => request === '/api/tasks/create').length, 0)
  } finally { await restore() }
})

test('Overview queue tiles link to counted predicates and executing is a separate evidence figure', async () => {
  openFindings = [{
    id: 'finding-1', taskId: 'task-blocked', severity: 'high', category: 'bug', status: 'open',
    title: 'Board rail finding', detail: 'detail', createdAt: '2026-01-01', updatedAt: '2026-01-01'
  }]
  const originalTasks = [...boardTasks]
  const statusCounts = { in_progress: 2, review_in_progress: 1, ready_for_review: 2, ready_for_qa: 1, qa_in_progress: 3, qa_failed: 7, blocked: 6, done: 5 } as const
  boardTasks.splice(0, boardTasks.length, ...Object.entries(statusCounts).flatMap(([status, count]) =>
    Array.from({ length: count }, (_, index) => task({ id: `${status}-${index}`, title: `${status} card ${index}`, status: status as TaskNode['status'] }))))
  summaryTaskCounts = {
    total: boardTasks.length, inProgress: 2, reviewInProgress: 1, readyForReview: 2, readyForQa: 1, qaInProgress: 3, qaFailed: 7,
    blocked: 4, blockedStale: 2, done: 5
  }
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/metrics')
  try {
    const figures = kpiFigures(doc)
    assert.equal(figures['In Review / QA'], '7', 'qa_failed is rework, not review/QA')
    assert.equal(figures['Blocked'], '6', 'every blocked executable leaf, stale ones included')
    assert.equal(doc.querySelector('.kpi-strip'), null, 'Metrics uses concise rows rather than six tiles')
    assert.equal(doc.querySelector('[data-metric="Executing"]')?.tagName, 'SPAN', 'no broader status-only drilldown')
    assert.equal(figures['Executing'], '0', 'claims without evidence are not executing')
    assert.match(doc.querySelector('[data-testid=execution-evidence]')!.textContent || '', /6 unobserved claims/)
    const links = [...doc.querySelectorAll<HTMLAnchorElement>('a[data-metric]')]
    assert.deepEqual(links.map(link => [link.dataset.metric, new URL(link.href).hash]), [
      ['Blocked', '#tasks'], ['Open Findings', '#workspaces/workspace-a/findings'],
      ['In Review / QA', '#tasks'], ['Live Agents', '#agents']
    ])
    const blockedHref = new URL(doc.querySelector<HTMLAnchorElement>('a[data-metric="Blocked"]')!.href)
    assert.equal(blockedHref.searchParams.get('taskStatus'), 'blocked')
    assert.equal(blockedHref.searchParams.get('taskRows'), 'leaves')
    for (const tile of links) {
      assert.equal((tile as HTMLAnchorElement).tabIndex, 0)
      tile.focus()
      assert.equal(doc.activeElement, tile)
      assert.equal(new URL((tile as HTMLAnchorElement).href).searchParams.get('workspaceId'), 'workspace-a')
    }
    // Review/QA must show the exact counted predicate in the selected workspace.
    await click(doc.querySelector('a[data-metric="In Review / QA"]')!)
    assert.equal(dom.window.location.hash, '#tasks')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(new URL(dom.window.location.href).searchParams.get('taskStatus'), 'qa_in_progress,ready_for_qa,ready_for_review,review_in_progress')
    assert.equal(doc.querySelectorAll('.task-row-select').length, 7)
    assert.doesNotMatch(doc.querySelector('#main-content')?.textContent || '', /Other workspace review sentinel/)
    assert.doesNotMatch(doc.querySelector('#main-content')?.textContent || '', /qa_failed card/)
    await act(async () => { dom.window.history.back() })
    await flush()
    assert.equal(dom.window.location.hash, '#home/metrics')
    const blockedTile = doc.querySelector<HTMLAnchorElement>('a[data-metric="Blocked"]')!
    await click(blockedTile)
    assert.equal(dom.window.location.hash, '#tasks', 'Blocked opens the Tasks list of blocked leaves')
    await act(async () => { dom.window.history.back() })
    await flush()
    const tasksLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!
    await click(tasksLink)
    const boardLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks/board')!
    await click(boardLink)
    assert.equal(doc.querySelector('#board-lane-blocked .board-column-head span')?.textContent, figures['Blocked'], 'the Board lane and the tile agree when every blocked task is a leaf')
    const activeCount = [...doc.querySelectorAll('.board-status-target')]
      .filter(target => /^(In Progress|Review In Progress|QA In Progress) /i.test(target.textContent || ''))
      .reduce((count, target) => count + Number(target.querySelector('strong')?.textContent), 0)
    assert.equal(activeCount, 6, 'Board describes the six status claims, independent of zero observed executing')
    await act(async () => { dom.window.history.back() })
    await flush()
    await act(async () => { dom.window.history.back() })
    await flush()
    const findingsTile = doc.querySelector<HTMLAnchorElement>('a[data-metric="Open Findings"]')!
    await click(findingsTile)
    assert.equal(dom.window.location.hash, '#workspaces/workspace-a/findings')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(new URL(dom.window.location.href).searchParams.get('taskId'), null)
    assert.match(doc.querySelector('[aria-label="Open findings in scope"]')?.textContent || '', /Board rail finding/)
  } finally {
    boardTasks.splice(0, boardTasks.length, ...originalTasks)
    openFindings = []
    summaryTaskCounts = { total: 2, inProgress: 0, readyForReview: 0, blocked: 1, blockedStale: 0, done: 0 }
    await restore()
  }
})


test('workspace pickers put the current or restored workspace first without moving the All sentinel', async () => {
  for (const [url, rememberedScope] of [
    ['http://localhost/app?workspaceId=workspace-b#tasks', undefined],
    ['http://localhost/app#home', 'workspace-b']
  ] as const) {
    const { doc, restore } = await mountApp(url, { rememberedScope })
    try {
      const picker = doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!
      assert.deepEqual([...picker.options].map((option) => option.value), ['', 'workspace-b', 'workspace-a'])
      assert.equal(picker.value, 'workspace-b')
      await act(async () => observers.at(-1)!.callback([{ isIntersecting: false }]))
      await flush()
      const context = doc.querySelector<HTMLSelectElement>('#workspace-context-picker')!
      assert.deepEqual([...context.options].map((option) => option.value), ['', 'workspace-b', 'workspace-a'])
      await act(async () => {
        context.value = 'workspace-a'
        context.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }))
      })
      await flush()
      assert.deepEqual([...picker.options].map((option) => option.value), ['', 'workspace-a', 'workspace-b'])
      assert.equal(picker.value, 'workspace-a')
    } finally {
      await restore()
    }
  }
})

test('All workspaces preserves the API activity order of real workspaces', async () => {
  const { doc, restore } = await mountApp('http://localhost/app#home', { rememberedScope: 'all' })
  try {
    const picker = doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!
    assert.deepEqual([...picker.options].map((option) => option.value), ['', 'workspace-a', 'workspace-b'])
    assert.equal(picker.value, '')
  } finally {
    await restore()
  }
})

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
  } finally {
    boardTasks.splice(0, boardTasks.length, ...originalTasks)
    graphReleases = []
    summaryTaskCounts = originalCounts
    openFindings = []
    attentionSignals = []
  }
}

function kpiFigures(doc: Document): Record<string, string | undefined> {
  return Object.fromEntries([...doc.querySelectorAll<HTMLElement>('[data-metric]')]
    .map(row => [row.dataset.metric || '', row.dataset.metricValue]))
}

async function chooseScope(doc: Document, value: string) {
  const select = doc.querySelector<HTMLSelectElement>('#release-scope-picker')!
  await act(async () => {
    select.value = value
    select.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }))
  })
  await flush()
}

test('Open Findings shows the complete scoped read, including findings outside the review queue', async () => {
  const originalTasks = [...boardTasks]
  boardTasks.splice(0, boardTasks.length, task({ id: 'blocked-task', title: 'Blocked task', status: 'blocked' }))
  openFindings = Array.from({ length: 55 }, (_, index) => ({
    id: `full-finding-${index}`, taskId: 'blocked-task', severity: 'high', category: 'bug', status: 'open',
    title: `Finding ${index}`, detail: 'detail', createdAt: '2026-01-01', updatedAt: '2026-01-01'
  }))
  scopeRequests.length = 0
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all&taskId=stale#home/metrics')
  try {
    assert.equal(kpiFigures(doc)['Open Findings'], '55')
    const tile = doc.querySelector<HTMLAnchorElement>('a[data-metric="Open Findings"]')!
    tile.focus()
    assert.equal(doc.activeElement, tile)
    assert.equal(new URL(tile.href).searchParams.get('taskId'), null)
    await click(tile)
    const list = doc.querySelector('[aria-label="Open findings in scope"]')!
    assert.equal(list.querySelectorAll('li').length, 55)
    assert.match(list.textContent || '', /Finding 54/)
    assert.match(list.textContent || '', /55 open findings/)
    assert.equal(list.querySelector('a')?.getAttribute('href')?.split('#')[1], 'tasks/blocked-task')
    const request = scopeRequests.find(request => request.startsWith('/api/reviews/findings?'))!
    const query = new URL(request, 'http://localhost').searchParams
    assert.equal(query.get('namespace'), 'work')
    assert.equal(query.get('workspaceId'), 'workspace-a')
    assert.equal(query.get('status'), 'open')
    assert.equal(query.get('scope'), 'actionable')
    assert.equal(dom.window.location.hash, '#workspaces/workspace-a/findings')
  } finally {
    boardTasks.splice(0, boardTasks.length, ...originalTasks)
    openFindings = []
    await restore()
  }
})

test('findings refresh updates the list and metric after a peer change', async () => {
  openFindings = [{ id: 'before', taskId: 'task-blocked', severity: 'high', category: 'bug', status: 'open', title: 'Before refresh', detail: 'd' }]
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home/metrics')
  try {
    assert.equal(kpiFigures(doc)['Open Findings'], '1')
    const tile = doc.querySelector<HTMLAnchorElement>('a[data-metric="Open Findings"]')!
    await click(tile)
    openFindings = [
      { id: 'after-1', taskId: 'task-blocked', severity: 'high', category: 'bug', status: 'open', title: 'After refresh 1', detail: 'd' },
      { id: 'after-2', taskId: 'task-blocked', severity: 'high', category: 'bug', status: 'open', title: 'After refresh 2', detail: 'd' }
    ]
    const refresh = [...doc.querySelectorAll('button')].find(button => button.textContent === 'Refresh Open Findings')!
    await click(refresh)
    const list = doc.querySelector('[aria-label="Open findings in scope"]')!
    assert.match(list.textContent || '', /2 open findings/)
    assert.match(list.textContent || '', /After refresh 2/)
    assert.doesNotMatch(list.textContent || '', /Before refresh/)
    await goBack(dom)
    assert.equal(kpiFigures(doc)['Open Findings'], '2')
  } finally {
    openFindings = []
    await restore()
  }
})

test('Metrics can retry a failed findings read without presenting zero', async () => {
  findingsReadFails = true
  openFindings = [{ id: 'recovered', taskId: 'task-blocked', severity: 'high', category: 'bug', status: 'open', title: 'Recovered finding', detail: 'd' }]
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home/metrics')
  try {
    assert.equal(kpiFigures(doc)['Open Findings'], 'Unavailable')
    const retry = [...doc.querySelectorAll('button')].find(button => button.textContent === 'Retry findings')!
    assert.ok(retry)
    findingsReadFails = false
    await click(retry)
    assert.equal(kpiFigures(doc)['Open Findings'], '1')
    const tile = doc.querySelector<HTMLAnchorElement>('a[data-metric="Open Findings"]')!
    await click(tile)
    assert.match(doc.querySelector('[aria-label="Open findings in scope"]')?.textContent || '', /Recovered finding/)
  } finally {
    findingsReadFails = false
    openFindings = []
    await restore()
  }
})

test('one release scope follows scoped Cockpit decisions, detailed Metrics and task-linked findings', async () => {
  await withReleaseFixtures(async () => {
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&activeWithin=24h#workspaces/workspace-a')
    try {
      const select = doc.querySelector<HTMLSelectElement>('#release-scope-picker')!
      assert.equal(select.value, 'rel-05')
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'rel-05')
      const needsYou = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!.textContent || ''
      assert.match(needsYou, /Decide 0\.5 blocker/)
      assert.doesNotMatch(needsYou, /Decide 1\.0 scope/)
      assert.match(needsYou, /Workspace-wide.*Approval ID: approval-agent/)
      const metrics = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#home/metrics')!
      assert.equal(new URL(metrics.href).searchParams.get('release'), 'rel-05')
      assert.equal(new URL(metrics.href).searchParams.get('activeWithin'), '24h')
      await click(metrics)
      assert.equal(kpiFigures(doc)['Tasks'], '1')
      assert.equal(kpiFigures(doc)['Blocked'], '1')
      assert.equal(kpiFigures(doc)['In Review / QA'], '0')
      assert.equal(kpiFigures(doc)['Open Findings'], '1')
      assert.equal(doc.querySelector('[data-testid="cockpit-band-needs-you"]'), null)
      assert.match(doc.querySelector('[aria-label="Recorded task completion"]')!.textContent || '', /0 \/ 1 complete.*1 remaining/s)
      const blocked = doc.querySelector<HTMLAnchorElement>('a[data-metric="Blocked"]')!
      assert.equal(new URL(blocked.href).searchParams.get('release'), 'rel-05')
      assert.equal(new URL(blocked.href).searchParams.get('taskStatus'), 'blocked')
      const findings = doc.querySelector<HTMLAnchorElement>('a[data-metric="Open Findings"]')!
      await click(findings)
      assert.equal(dom.window.location.hash, '#workspaces/workspace-a/findings')
      assert.equal(new URL(dom.window.location.href).searchParams.get('taskId'), null)
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'rel-05')
      const list = doc.querySelector('[aria-label="Open findings in scope"]')!
      assert.match(list.textContent || '', /Finding on 0.5/)
      assert.doesNotMatch(list.textContent || '', /Finding on 1.0/)
      assert.equal(list.querySelectorAll('li').length, 1)
      await goBack(dom)
      assert.equal(viewHeading(doc), 'Metrics')
      await goBack(dom)
      assert.equal(viewHeading(doc), 'Cockpit')
      await chooseScope(doc, 'all')
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'all', 'All is explicit and reloadable')
      assert.match(doc.querySelector('[data-testid="cockpit-band-needs-you"]')!.textContent || '', /Decide 1\.0 scope/)
    } finally { await restore() }
  })
})

test('bare Tasks links preserve the legacy Releases view selected by a release query', async () => {
  await withReleaseFixtures(async () => {
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#tasks')
    try {
      await flush()
      assert.equal(new URL(dom.window.location.href).searchParams.get('view'), 'releases', 'the Tasks view records its canonical Releases mode')
      assert.equal(dom.window.location.hash, '#tasks/releases', 'the shell canonicalizes the legacy release URL to its Releases subview')
      assert.ok(currentNavLabels(doc).includes('Releases'), 'the shell marks Releases as the active Tasks subview')
    } finally {
      await restore()
    }
  })
})

test('Overview release scope restores the remembered choice and ignores a removed or foreign release', async () => {
  await withReleaseFixtures(async () => {
    const remembered = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/metrics',
      { storage: { 'codorq.release-selection.workspace-a': 'rel-10' } })
    try {
      assert.equal(remembered.doc.querySelector<HTMLSelectElement>('#release-scope-picker')!.value, 'rel-10')
      assert.equal(kpiFigures(remembered.doc)['In Review / QA'], '1')
    } finally {
      await remembered.restore()
    }

    const stale = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-from-workspace-b#workspaces/workspace-a/metrics',
      { storage: { 'codorq.release-selection.workspace-a': 'rel-removed' } })
    try {
      assert.equal(stale.doc.querySelector<HTMLSelectElement>('#release-scope-picker')!.value, 'rel-05',
        'an unknown URL id and a removed remembered release fall back to the active release, not All')
      assert.equal(new URL(stale.dom.window.location.href).searchParams.get('release'), 'rel-05', 'the foreign id is replaced in the URL')
    } finally {
      await stale.restore()
    }

    graphReleases = [...releaseFixtures, { id: 'rel-06', workspaceId: 'workspace-a', name: '0.6', rank: 3, state: 'active', revision: 1 }]
    const ambiguous = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/metrics')
    try {
      assert.equal(ambiguous.doc.querySelector<HTMLSelectElement>('#release-scope-picker')!.value, 'all',
        'two active releases are ambiguous, so the default is the entire workspace')
    } finally {
      await ambiguous.restore()
    }
  })
})

test('switching workspaces restores the destination remembered release scope instead of the carried URL scope', async () => {
  await withReleaseFixtures(async () => {
    for (const destinationChoice of ['all', 'rel-10']) {
      const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a',
        { storage: { 'codorq.release-selection.workspace-b': destinationChoice } })
      try {
        await chooseScope(doc, 'backlog')
        const switchTo = async (workspaceId: string) => {
          const picker = doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!
          await act(async () => {
            picker.value = workspaceId
            picker.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }))
          })
          await flush()
        }
        await switchTo('workspace-b')
        assert.equal(doc.querySelector<HTMLSelectElement>('#release-scope-picker')!.value, destinationChoice,
          'the backlog scope chosen in A must not override what B remembers')
        assert.equal(new URL(dom.window.location.href).searchParams.get('release'), destinationChoice)
        await switchTo('workspace-a')
        assert.equal(doc.querySelector<HTMLSelectElement>('#release-scope-picker')!.value, 'backlog', 'A restores its own remembered scope')
      } finally {
        await restore()
      }
    }
  })
})

test('cross-workspace Back/Forward honours the release scope recorded in that history entry', async () => {
  await withReleaseFixtures(async () => {
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-10#workspaces/workspace-a')
    try {
      const scopeValue = () => doc.querySelector<HTMLSelectElement>('#release-scope-picker')!.value
      const switchTo = async (workspaceId: string) => {
        const picker = doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!
        await act(async () => {
          picker.value = workspaceId
          picker.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }))
        })
        await flush()
      }
      assert.equal(scopeValue(), 'rel-10', 'the initial deep link wins')
      await switchTo('workspace-b')
      assert.equal(scopeValue(), 'rel-05', 'a picker switch discards the carried scope; B has no remembered choice')
      await switchTo('workspace-a')
      await chooseScope(doc, 'backlog')
      assert.equal(dom.window.localStorage.getItem('codorq.release-selection.workspace-a'), 'backlog')

      await goBack(dom)
      assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-b')
      assert.equal(scopeValue(), 'rel-05')
      await goBack(dom)
      assert.equal(scopeValue(), 'rel-10', 'the older A entry keeps its own scope over the newer remembered backlog')
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'rel-10', 'the history entry is not rewritten')

      await goForward(dom)
      await goForward(dom)
      assert.equal(scopeValue(), 'backlog', 'Forward returns to the later A entry and its scope')
    } finally {
      await restore()
    }
  })
})


test('one shell release selector governs the Overview and the Tasks Board lanes and cards', async () => {
  await withReleaseFixtures(async () => {
    const qaFixture = [
      { id: 'qa-05', workspaceId: 'workspace-a', taskId: 'child-05', agentId: 'qa', outcome: 'pass', executedChecks: ['0.5 check'], createdAt: '2026-01-01' },
      { id: 'qa-10', workspaceId: 'workspace-a', taskId: 'task-10', agentId: 'qa', outcome: 'fail', executedChecks: ['1.0 check'], createdAt: '2026-01-01' }
    ]
    recentQaResults = qaFixture
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
    try {
      assert.equal(doc.querySelectorAll('#release-scope-picker').length, 1, 'one selector, in the shell beside the workspace switcher')
      assert.ok(doc.querySelector('.topbar-workspace-scope #release-scope-picker'))
      assert.equal(doc.querySelector('.workspace-view-head select'), null, 'no separate Overview-local selector')
      assert.equal(doc.querySelector<HTMLSelectElement>('#release-scope-picker')!.value, 'rel-05')

      await click([...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!)
      const boardLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks/board')!
      await click(boardLink)
      assert.equal(new URL(dom.window.location.href).hash, '#tasks/board')
      assert.equal(doc.querySelector<HTMLSelectElement>('#release-scope-picker')!.value, 'rel-05', 'the Board keeps the Overview selection')
      const laneCount = (lane: string) => doc.querySelector(`.board-lane-toggle.board-lane-${lane} strong`)?.textContent
      assert.equal(laneCount('blocked'), '1', 'only the 0.5 child is blocked in scope')
      assert.equal(laneCount('review'), '0')
      const cards = [...doc.querySelectorAll<HTMLElement>('.workflow-board [data-task-id]')].map((card) => card.dataset.taskId).sort()
      assert.deepEqual(cards, ['child-05', 'summary-05'])
      assert.equal(doc.querySelector('.board-intelligence'), null, 'the consolidated Board leaves findings in task-specific Review & QA')
      assert.equal(doc.querySelector('.workspace-brief-panel'), null, 'the Board has no duplicate generic QA form')

      await act(async () => {
        const picker = doc.querySelector<HTMLSelectElement>('#release-scope-picker')!
        picker.value = 'rel-10'
        picker.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }))
      })
      await flush()
      assert.equal(laneCount('review'), '1')
      assert.equal(laneCount('blocked'), '0')
      assert.equal(doc.querySelector('.board-intelligence'), null)
      assert.equal(dom.window.localStorage.getItem('codorq.release-selection.workspace-a'), 'rel-10')

      await act(async () => observers.at(-1)!.callback([{ isIntersecting: false }]))
      await flush()
      assert.equal(doc.querySelector<HTMLSelectElement>('#release-scope-context-picker')!.value, 'rel-10', 'the sticky context bar shows the same selection')

      await act(async () => {
        const picker = doc.querySelector<HTMLSelectElement>('#release-scope-picker')!
        picker.value = 'all'
        picker.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }))
      })
      await flush()
      assert.equal(laneCount('blocked'), '2', 'All releases keeps the whole-workspace Board')
      assert.equal(laneCount('review'), '1')

      await click(doc.querySelector<HTMLAnchorElement>('a[href$="#agents"]')!)
      assert.equal(new URL(dom.window.location.href).hash, '#agents')
      assert.equal(doc.querySelector('#release-scope-picker'), null, 'views that are not release-scoped do not show the selector')
    } finally {
      recentQaResults = []
      await restore()
    }
  })
})

test('initial async Overview focuses its page heading', async () => {
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
  try {
    assert.match(doc.activeElement?.tagName || '', /^H[123]$/)
    assert.equal(doc.activeElement?.textContent, 'Cockpit')
  } finally { await restore() }
})

test('late heading readiness does not steal focus after deliberate keyboard input', async () => {
  let release!: () => void
  bootstrapGate = new Promise<void>(resolve => { release = resolve })
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
  try {
    const picker = doc.getElementById('workspace-scope-picker') as HTMLSelectElement
    picker.focus()
    picker.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    await act(async () => { release() })
    await flush()
    assert.equal(viewHeading(doc), 'Cockpit')
    assert.equal(doc.activeElement, picker, 'async content must respect the user continuing elsewhere')
  } finally {
    release()
    bootstrapGate = null
    await restore()
  }
})


test('graph failure survives later workspace-list success and native Retry recovers the workspace', async () => {
  let release!: () => void
  workspaceListGate = new Promise<void>(resolve => { release = resolve })
  let failing = true
  graphResponder = async () => failing
    ? jsonResponse({ error: 'Owned graph failure' }, 500)
    : jsonResponse({ graph: { tasks: boardTasks, dependencies: [] }, events: [], metricEvents: [] })
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/metrics')
  try {
    assert.match(doc.body.textContent || '', /Workspace unavailable/)
    await act(async () => release())
    await flush()
    assert.match(doc.body.textContent || '', /Workspace unavailable/)
    assert.match(doc.body.textContent || '', /Owned graph failure/)
    assert.doesNotMatch(doc.body.textContent || '', /Loading workspace/)
    const retry = [...doc.querySelectorAll('button')].find(button => button.textContent === 'Retry')!
    assert.ok(retry)
    failing = false
    await act(async () => retry.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    await flush()
    assert.equal(viewHeading(doc), 'Metrics')
    assert.ok(doc.querySelector('.task-evidence-summary'))
    assert.doesNotMatch(doc.body.textContent || '', /Workspace unavailable|Owned graph failure/)
  } finally { release(); workspaceListGate = null; graphResponder = null; await restore() }
})

test('delayed scope metrics stay loading and an older workspace response cannot overwrite the selected workspace', async () => {
  const pending: Array<{ listId: string; resolve: (response: Response) => void }> = []
  graphResponder = (url) => new Promise(resolve => pending.push({ listId: url.searchParams.get('listId')!, resolve }))
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
  const deliver = (listId: string, id: string) => {
    const request = pending.find(row => row.listId === listId)!
    assert.ok(request)
    request.resolve(jsonResponse({ graph: { tasks: [task({ id, listId, title: id, status: 'done' })], dependencies: [] }, events: [], metricEvents: [], metricAsOf: '2026-10-07T12:00:00.000Z' }))
  }
  try {
    assert.equal(doc.querySelector('.kpi-strip'), null)
    assert.equal(doc.querySelector('[data-testid=release-scope-delivery]'), null, 'loading never masquerades as a completed empty release')
    const picker = doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!
    await act(async () => {
      picker.value = 'workspace-b'
      picker.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await flush()
    assert.equal(doc.querySelector('.kpi-strip'), null, 'no workspace-wide KPI flash while destination is pending')
    assert.match(doc.body.textContent || '', /Loading release progress/)
    await act(async () => deliver('work::workspace-workspace-b', 'B-complete'))
    await flush()
    assert.match(doc.querySelector('[data-testid="cockpit-band-release"]')!.textContent || '', /1 of 1 executable leaves/)
    assert.match(doc.querySelector('[data-testid="cockpit-band-release"]')!.textContent || '', /1 recorded complete/)
    assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!.value, 'workspace-b')
    await act(async () => deliver('work::workspace-workspace-a', 'A-old-response'))
    await flush()
    assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!.value, 'workspace-b')
    assert.doesNotMatch(doc.body.textContent || '', /A-old-response/)
    assert.match(doc.querySelector('[data-testid="cockpit-band-release"]')!.textContent || '', /as of/)
  } finally { graphResponder = null; await restore() }
})

// Task 9074a25f: the Cockpit is five bounded bands. A band never grows past five rows, says how many
// it holds, and its View all is an exact URL that reload and Back reproduce.
test('scoped Cockpit bands stay bounded and drill down to exact, reversible URLs', async () => {
  const now = Date.now()
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString()
  const stale = Array.from({ length: 6 }, (_, index) => task({
    id: `stale-${index}`,
    title: `Stalled claim ${index}`,
    status: 'in_progress',
    metadata: {
      assignedAgentId: 'agent-dev',
      execution: { inProgressSince: iso(7_200_000), firstWorkEvidenceAt: iso(7_100_000), lastActivityAt: iso(3_600_000 + index * 60_000) }
    }
  }))
  const fresh = task({
    id: 'fresh-1',
    title: 'Fresh claim',
    status: 'in_progress',
    metadata: { assignedAgentId: 'agent-dev', execution: { inProgressSince: iso(600_000), lastActivityAt: iso(5_000) } }
  })
  graphResponder = async () => jsonResponse({ graph: { tasks: [...stale, fresh], dependencies: [], releases: [] }, events: [] })
  attentionSignals = Array.from({ length: 7 }, (_, index): AttentionSignal => ({
    id: `decide-${index}`,
    category: 'human_requested',
    severity: 'high',
    workspaceId: 'workspace-a',
    subject: { kind: 'task', id: `decide-${index}`, label: `Task decide-${index}` },
    taskId: `decide-${index}`,
    reason: 'Decision',
    detectedAt: iso(600_000),
    requiresOperator: true,
    leadActionable: false,
    requestedAction: `Approve decision ${index}`
  }))
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#home')
  try {
    const stalled = doc.querySelector('[data-testid="cockpit-band-stalled"]')!
    assert.match(stalled.textContent || '', /Claimed, no recent activity \(6\)/)
    assert.equal(stalled.querySelectorAll('.cockpit-band-row').length, 5)
    assert.match(stalled.textContent || '', /5 of 6 shown/)
    assert.match(stalled.querySelector('.cockpit-band-row')!.textContent || '', /Stalled claim 5/, 'the longest-silent claim leads')
    const stalledAll = stalled.querySelector<HTMLAnchorElement>('a.cockpit-band-viewall')!
    const drilldown = new URL(stalledAll.getAttribute('href')!, 'http://localhost')
    assert.equal(drilldown.hash, '#tasks')
    assert.equal(drilldown.searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(drilldown.searchParams.get('taskExecution'), 'stalled')

    const executing = doc.querySelector('[data-testid="cockpit-band-executing"]')!
    assert.match(executing.textContent || '', /Recent task activity \(1\)/)

    const needsYou = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
    assert.match(needsYou.textContent || '', /Needs you \(7\)/)
    assert.equal(needsYou.querySelectorAll('.cockpit-band-row').length, 5)
    assert.equal(doc.querySelector('.cockpit-grid-inspector'), null, 'no persistent Inspector')

    const cockpitUrl = dom.window.location.href
    await click(needsYou.querySelector('a.cockpit-band-viewall')!)
    assert.equal(dom.window.location.hash, '#home/needs-you')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.match(doc.querySelector('.cockpit-view-title')?.textContent || '', /Needs you/)
    assert.equal(doc.querySelectorAll('[data-testid="inbox-focus-operator"] .operator-inbox-item').length, 7, 'the full list is not bounded and equals the band total')
    await goBack(dom)
    assert.equal(dom.window.location.href, cockpitUrl, 'Back returns to the bands')
    assert.equal(doc.activeElement?.getAttribute('data-route-focus-key'), 'cockpit-band-needs-you',
      'Back restores focus to the View all control that opened the list')

    await click(doc.querySelector('[data-testid="cockpit-band-stalled"] a.cockpit-band-viewall')!)
    assert.equal(dom.window.location.hash, '#tasks')
    assert.equal(new URL(dom.window.location.href).searchParams.get('taskExecution'), 'stalled')

    // The workspace Overview is the same bands scoped to the workspace: identical counts.
    await click([...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => link.childNodes[0]?.textContent === 'Cockpit')!)
    assert.equal(dom.window.location.hash, '#home')
    const overviewStalled = doc.querySelector('[data-testid="cockpit-band-stalled"]')!
    assert.match(overviewStalled.textContent || '', /Claimed, no recent activity \(6\)/)
    assert.equal(overviewStalled.querySelectorAll('.cockpit-band-row').length, 5)
    assert.match(doc.querySelector('[data-testid="cockpit-band-needs-you"]')!.textContent || '', /Needs you \(7\)/)
    assert.equal(new URL(overviewStalled.querySelector<HTMLAnchorElement>('a.cockpit-band-viewall')!.href).searchParams.get('taskExecution'), 'stalled')
  } finally {
    graphResponder = null
    attentionSignals = []
    await restore()
  }
})

// QA finding a18b97f2: a band's View all must list exactly what the band counted -- the same
// release scope and only that band's class -- from both the Cockpit and the workspace Overview.
test('Needs you and Lead View all lists keep the band release scope and class from Cockpit and Overview', async () => {
  await withReleaseFixtures(async () => {
    const lead = (id: string, taskId: string, label: string): AttentionSignal => ({
      id, category: 'blocked_task', severity: 'high', workspaceId: 'workspace-a',
      subject: { kind: 'task', id: taskId, label }, taskId, reason: `Lead handles ${label}`,
      detectedAt: '2026-09-26T00:00:00Z', requiresOperator: false, leadActionable: true
    })
    attentionSignals = [...attentionSignals, lead('lead-in', 'child-05', 'Lead in 0.5'), lead('lead-out', 'task-10', 'Lead in 1.0')]
    for (const origin of ['#home', '#workspaces/workspace-a']) {
      const { dom, doc, restore } = await mountApp(`http://localhost/app?workspaceId=workspace-a&release=rel-05${origin}`)
      try {
        const needsYouBand = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
        assert.match(needsYouBand.textContent || '', /Needs you \(2\)/, `${origin} band counts the in-release decision and the workspace-wide approval`)
        await click(needsYouBand.querySelector('a.cockpit-band-viewall')!)
        assert.equal(dom.window.location.hash, '#home/needs-you')
        assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'rel-05')
        const operatorList = doc.querySelector('[data-testid="inbox-focus-operator"]')!
        assert.equal(operatorList.querySelectorAll('.operator-inbox-item').length, 2, `${origin} Needs you View all lists exactly the band`)
        assert.match(operatorList.textContent || '', /Decide 0\.5 blocker/)
        assert.doesNotMatch(operatorList.textContent || '', /Decide 1\.0 scope|Lead in|Approve agent command/)
        assert.match(operatorList.textContent || '', /Workspace-wide/)
        assert.match(operatorList.textContent || '', /1 item belongs to tasks outside this release and is not shown here/)
        await goBack(dom)

        const leadBand = doc.querySelector('[data-testid="cockpit-lead-handling"]')!
        assert.match(leadBand.textContent || '', /Lead is handling \(1\)/)
        await click(leadBand.querySelector('a.cockpit-band-viewall')!)
        assert.equal(dom.window.location.hash, '#home/lead-queue')
        const leadList = doc.querySelector('[data-testid="inbox-focus-lead"]')!
        assert.equal(leadList.querySelectorAll('.operator-inbox-item').length, 1, `${origin} Lead View all lists exactly the band`)
        assert.match(leadList.textContent || '', /Lead in 0\.5/)
        assert.doesNotMatch(leadList.textContent || '', /Lead in 1\.0|Decide/)
      } finally {
        await restore()
      }
    }
  })
})


test('restored shell scope reaches Cockpit subviews before any global request', async () => {
  for (const hash of ['cockpit', 'home/needs-you', 'home/feed']) {
    scopeRequests.length = 0
    const { dom, doc, restore } = await mountApp(`http://localhost/app#${hash}`, { rememberedScope: 'workspace-a' })
    try {
      assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')?.value, 'workspace-a')
      assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
      assert.equal(dom.window.location.hash, hash === 'cockpit' ? '#home' : `#${hash}`, 'restoring scope preserves subviews and the legacy default redirect')
      const requests = scopeRequests.filter((url) => /^\/api\/(attention|approvals\/history|operator-actions)(\?|$)/.test(url))
      assert.ok(requests.length > 0, 'the scoped Cockpit actually fetches')
      for (const request of requests) assert.equal(new URL(request, 'http://localhost').searchParams.get('workspaceId'), 'workspace-a', request)
      assert.doesNotMatch(doc.querySelector('.cockpit-header-scope-label')?.textContent || '', /All workspaces/)
    } finally { await restore() }
  }
})

test('explicit URL scope wins over remembered scope before Cockpit subviews fetch', async () => {
  scopeRequests.length = 0
  const { dom, doc, restore } = await mountApp(
    'http://localhost/app?workspaceId=workspace-b#home/needs-you',
    { rememberedScope: 'workspace-a' }
  )
  try {
    assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')?.value, 'workspace-b')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-b')
    const requests = scopeRequests.filter((url) => /^\/api\/(attention|approvals\/history|operator-actions)(\?|$)/.test(url))
    assert.ok(requests.length > 0, 'the scoped Cockpit actually fetches')
    for (const request of requests) {
      assert.equal(new URL(request, 'http://localhost').searchParams.get('workspaceId'), 'workspace-b', request)
    }
    assert.doesNotMatch(doc.querySelector('.cockpit-header-scope-label')?.textContent || '', /All workspaces/)
  } finally {
    await restore()
  }
})


test('workspace memory renders Postgres-omitted role briefs without losing the workspace brief', async () => {
  bootstrapOverrides = { roleBriefs: undefined }
  const { doc, restore } = await mountApp('http://localhost/app#workspaces/workspace-a/memory')
  try {
    assert.ok(doc.querySelector('.workspace-brief-panel'))
    assert.match(doc.body.textContent || '', /Role briefs are unavailable/)
    assert.match(doc.body.textContent || '', /Workspace Brief/)
    assert.match(doc.body.textContent || '', /No deterministic memory consistency issues/)
    assert.doesNotMatch(doc.body.textContent || '', /This view could not be rendered/)
  } finally { await restore(); bootstrapOverrides = {} }
})

test('workspace memory distinguishes unavailable optional data from empty loaded lists', async () => {
  bootstrapOverrides = {
    roleBriefs: undefined, consistencyChecks: undefined,
    workspace: { ...workspaceA, paths: undefined },
    brief: { text: 'Workspace brief sentinel' },
    agentBrief: { text: 'Personal brief sentinel' }
  }
  const { doc, restore } = await mountApp('http://localhost/app#workspaces/workspace-a/memory')
  try {
    const text = doc.body.textContent || ''
    assert.match(text, /Workspace brief sentinel/)
    assert.match(text, /Personal brief sentinel/)
    assert.match(text, /Blockers: Unavailable/)
    assert.match(text, /Open findings: Unavailable/)
    assert.match(text, /QA signals: Unavailable/)
    assert.match(text, /Consistency checks are unavailable/)
    assert.match(text, /No workspace paths available/)
    assert.doesNotMatch(text, /No deterministic memory consistency issues|This view could not be rendered/)
  } finally { await restore(); bootstrapOverrides = {} }
})

test('workspace memory shows the verified living brief source and keeps startup diagnostics collapsed', async () => {
  for (const sourceId of ['current-summary', undefined]) {
    bootstrapOverrides = {
      brief: {
        text: 'Raw startup workspaceId and actorAgentId diagnostic',
        lead: 'cx-example-lead',
        currentSummaryTask: { id: 'current-summary', title: 'Current release work', status: 'in_progress', phase: 'execution' },
        livingBriefSummaryTaskId: sourceId,
        livingBrief: sourceId ? 'Verified current brief' : 'Old parked brief'
      }
    }
    const { doc, restore } = await mountApp('http://localhost/app#workspaces/workspace-a/memory')
    try {
      const diagnostics = [...doc.querySelectorAll<HTMLDetailsElement>('details')].find(element =>
        element.querySelector('summary')?.textContent === 'Startup instructions and diagnostics')
      assert.ok(diagnostics)
      assert.equal(diagnostics.open, false)
      assert.match(diagnostics.textContent || '', /Raw startup workspaceId and actorAgentId/)
      assert.match(doc.body.textContent || '', /cx-example-lead/)
      if (sourceId) {
        assert.match(doc.body.textContent || '', /Summary task Current release work/)
        assert.match(doc.body.textContent || '', /Verified current brief/)
      } else {
        assert.match(doc.body.textContent || '', /Current Summary.*Current release work/)
        assert.match(doc.body.textContent || '', /No living brief from a current summary task/)
        assert.doesNotMatch(doc.body.textContent || '', /No current summary task|Old parked brief|Edit Brief/)
      }
    } finally { await restore(); bootstrapOverrides = {} }
  }
})

test('workspace memory mounts an actual Postgres bootstrap with omitted role briefs', async () => {
  const { createTestMemoryDb } = await import('./support/memory-db.js')
  const { partialServiceOptions } = await import('./support/service-options.js')
  const { MemoryService } = await import('../src/core/service.js')
  const db = await createTestMemoryDb({ dbEngine: 'postgres' })
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', schedulerDisabled: true, backgroundTimersDisabled: true }))
  let mounted: Mounted | undefined
  try {
    await service.upsertWorkspaceAsync({ id: workspaceA.id, title: workspaceA.title, paths: workspaceA.paths })
    const bootstrap = await service.workspaceBootstrap(workspaceA.id, undefined, {
      sections: ['workspace', 'agents', 'tasks', 'brief', 'reviews', 'qa', 'roleBriefs', 'agentBrief']
    })
    assert.ok(bootstrap)
    assert.equal(db.getAdapter().engine, 'postgres')
    assert.equal(bootstrap.roleBriefs, undefined, 'the supported Postgres contract omits default role briefs')
    bootstrapOverrides = bootstrap as unknown as Record<string, unknown>
    mounted = await mountApp('http://localhost/app#workspaces/workspace-a/memory')
    assert.match(mounted.doc.body.textContent || '', /Role briefs are unavailable/)
    assert.ok(mounted.doc.querySelector('.workspace-brief-panel'))
    assert.doesNotMatch(mounted.doc.body.textContent || '', /This view could not be rendered/)
  } finally {
    await mounted?.restore()
    bootstrapOverrides = {}
    await service.close()
    await db.close()
  }
})

test('task detail owns one breadcrumb and its back link preserves scope and filters', async () => {
  const selected = boardTasks[0]
  const { dom, doc, restore } = await mountApp(`http://localhost/app?workspaceId=workspace-a&release=backlog#tasks/${selected.id}`)
  try {
    assert.equal(doc.querySelectorAll('nav[aria-label="Breadcrumb"]').length, 1)
    assert.equal(doc.querySelector('.tasks-tab-breadcrumb [aria-current="page"]')?.textContent, selected.title)
    const back = doc.querySelector<HTMLAnchorElement>('.tasks-tab-breadcrumb-link')!
    assert.equal(new URL(back.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(new URL(back.href).searchParams.get('release'), 'backlog')
    await click(back)
    assert.equal(dom.window.location.hash, '#tasks')
    assert.equal(doc.querySelectorAll('.app-breadcrumb').length, 1)
  } finally { await restore() }
})


test('managed group scope is distinct from namespace, filters decisions and full lists, and survives Back and reload', async () => {
  workspaceGroups = [{ id: 'group-stable-id', title: 'Delivery team', memberWorkspaceIds: ['workspace-b'] }]
  const decision = (id: string, workspaceId: string): AttentionSignal => ({ id, workspaceId, taskId: id,
    category: 'human_requested', severity: 'high', subject: { kind: 'task', id, label: id }, reason: `Decide ${id}`,
    detectedAt: '2026-10-10T12:00:00Z', requiresOperator: true, leadActionable: false })
  attentionSignals = [decision('A outside group', 'workspace-a'), decision('B in group', 'workspace-b')]
  const { dom, doc, restore } = await mountApp('http://localhost/app?groupId=group-stable-id&activeWithin=all#home', { rememberedScope: 'workspace-a' })
  let url = ''
  try {
    assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!.value, '', 'explicit group scope overrides a remembered workspace')
    assert.equal(doc.querySelector<HTMLSelectElement>('#namespace')!.value, 'work', 'managed group does not change namespace')
    assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-group-scope-picker')!.value, 'group-stable-id')
    const band = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
    assert.match(band.textContent || '', /Needs you \(1\)/)
    assert.match(band.textContent || '', /B in group/)
    assert.doesNotMatch(band.textContent || '', /A outside group/)
    const link = band.querySelector<HTMLAnchorElement>('a.cockpit-band-viewall')!
    assert.equal(new URL(link.href).searchParams.get('groupId'), 'group-stable-id')
    await click(link)
    assert.equal(doc.querySelectorAll('[data-testid="inbox-focus-operator"] .operator-inbox-item').length, 1)
    assert.doesNotMatch(doc.querySelector('[data-testid="inbox-focus-operator"]')!.textContent || '', /A outside group/)
    await goBack(dom)
    assert.equal(new URL(dom.window.location.href).searchParams.get('groupId'), 'group-stable-id')
    url = dom.window.location.href
    const picker = doc.querySelector<HTMLSelectElement>('#workspace-group-scope-picker')!
    await act(async () => { picker.value = ''; picker.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    await flush()
    assert.equal(new URL(dom.window.location.href).searchParams.has('groupId'), false)
    assert.match(doc.querySelector('[data-testid="cockpit-band-needs-you"]')!.textContent || '', /Needs you \(2\)/)
    await goBack(dom)
    assert.equal(new URL(dom.window.location.href).searchParams.get('groupId'), 'group-stable-id')
  } finally { await restore() }
  const reloaded = await mountApp(url)
  try {
    assert.equal(reloaded.doc.querySelector<HTMLSelectElement>('#workspace-group-scope-picker')!.value, 'group-stable-id')
    assert.match(reloaded.doc.querySelector('[data-testid="cockpit-band-needs-you"]')!.textContent || '', /Needs you \(1\)/)
  } finally { await reloaded.restore(); workspaceGroups = []; attentionSignals = [] }
})

for (const path of ['home', 'home/needs-you', 'home/progress', 'home/activity']) {
  test(`missing managed group fails closed on ${path}`, async () => {
    workspaceGroups = []
    const mounted = await mountApp(`http://localhost/app?groupId=missing-group#${path}`)
    try {
      assert.match(mounted.doc.querySelector('[role="alert"]')?.textContent || '', /missing or archived/)
      assert.equal(mounted.doc.querySelector('[data-testid="inbox-focus-operator"]'), null)
      assert.equal(mounted.doc.querySelector('.workspace-matrix-row'), null)
    } finally { await mounted.restore() }
  })
}

test('Cockpit full-list modified click preserves browser navigation and scope', async () => {
  attentionSignals = [{ id: 'native-link-decision', workspaceId: 'workspace-a', category: 'human_requested', severity: 'high', subject: { kind: 'agent', id: 'native-link-agent', label: 'Native link agent' }, reason: 'Choose the owned option', detectedAt: '2026-10-10T12:00:00Z', requiresOperator: true, leadActionable: false }]
  const mounted = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home')
  try {
    const link = mounted.doc.querySelector<HTMLAnchorElement>('[data-testid="cockpit-band-needs-you"] .cockpit-band-viewall')!
    const event = new mounted.dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })
    await act(async () => {
      link.dispatchEvent(event)
      // JSDOM later navigates this window for a modified click instead of opening a native tab.
      // Assert the React handler leaves routing alone before that simulated default action.
      assert.equal(mounted.dom.window.location.hash, '#home')
    })
    assert.equal(event.defaultPrevented, false)
    assert.equal(new URL(link.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(new URL(link.href).searchParams.get('release'), 'all')
  } finally { await mounted.restore(); attentionSignals = [] }
})

test('Task flow has no implicit task gate and onboarding never falls back to a first task', async () => {
  const mounted = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/board')
  try {
    assert.equal(mounted.doc.querySelector('.workflow-status-panel'), null)
    assert.match(mounted.doc.querySelector('.workspace-board-panel h3')?.textContent || '', /Board/)
    await click(mounted.doc.querySelector<HTMLAnchorElement>('#app-nav a[href$="#agents"]')!)
    const deliveryLink = mounted.doc.querySelector('nav[aria-label="Onboarding navigation"] a[href*="#tasks/"]')
    assert.equal(deliveryLink, null, 'no delivery summary means no implicit first-task navigation')
  } finally { await mounted.restore() }
})

test('release Cockpit never flashes workspace-wide decision counts while its graph is loading', async () => {
  let releaseGraph!: () => void
  const gate = new Promise<void>(resolve => { releaseGraph = resolve })
  graphResponder = async () => { await gate; return jsonResponse({ graph: { tasks: boardTasks, dependencies: [], releases: [] }, events: [] }) }
  attentionSignals = [{ id: 'loading-decision', workspaceId: 'workspace-a', taskId: 'outside-release', category: 'human_requested', severity: 'high', subject: { kind: 'task', id: 'outside-release', label: 'outside' }, reason: 'Needs a decision', detectedAt: '2026-10-10T12:00:00Z', requiresOperator: true, leadActionable: false }]
  const mounted = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home')
  try {
    const band = mounted.doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
    assert.equal(band.querySelector('h2')?.textContent, 'Needs you')
    assert.equal(band.querySelector('.cockpit-band-row'), null)
    await act(async () => { releaseGraph(); await Promise.resolve() }); await flush()
    assert.match(band.querySelector('h2')?.textContent || '', /Needs you \(1\)/)
  } finally { releaseGraph(); graphResponder = null; attentionSignals = []; await mounted.restore() }
})

for (const hash of ['workspaces/workspace-a/metrics', 'workspaces/workspace-a/board', 'tasks']) {
  test(`explicit All releases survives focused ${hash} entry and reload`, async () => {
    const url = `http://localhost/app?workspaceId=workspace-a&release=all&activeWithin=24h#${hash}`
    const mounted = await mountApp(url)
    let finalUrl = ''
    try {
      assert.equal(new URL(mounted.dom.window.location.href).searchParams.get('release'), 'all')
      assert.equal(new URL(mounted.dom.window.location.href).searchParams.get('activeWithin'), '24h')
      finalUrl = mounted.dom.window.location.href
    } finally { await mounted.restore() }
    const reloaded = await mountApp(finalUrl)
    try { assert.equal(new URL(reloaded.dom.window.location.href).searchParams.get('release'), 'all') }
    finally { await reloaded.restore() }
  })
}
test('workspace Control owns one content column and accessible independent wake fields', async () => {
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a/control')
  try {
    const layout = doc.querySelector('.workspace-control-layout')!
    assert.ok(layout, 'Control selects its own layout')
    assert.equal(layout.children.length, 1, 'no phantom left stack')
    assert.equal(layout.querySelector('.workspace-main-stack'), null)
    assert.match(layout.firstElementChild?.textContent || '', /Workspace Actions.*Wake Cadence Settings/s)
    assert.equal(layout.querySelectorAll('label label').length, 0, 'no nested checkbox label in a number field')
    for (const id of ['workspace-lead-wake', 'workspace-worker-wake', 'workspace-lead-recovery']) {
      const input = doc.getElementById(id) as HTMLInputElement
      assert.equal(input.type, 'number')
      assert.ok(doc.querySelector(`label[for="${id}"]`))
      assert.ok(doc.getElementById(input.getAttribute('aria-describedby')!))
    }
    const recovery = doc.getElementById('workspace-lead-recovery') as HTMLInputElement
    const toggle = [...layout.querySelectorAll('label')].find(label => label.textContent?.trim() === 'Enable lead recovery')!.querySelector('input') as HTMLInputElement
    assert.equal(recovery.disabled, false)
    await click(toggle)
    assert.equal(recovery.disabled, true)
    assert.match(doc.getElementById('workspace-lead-recovery-effective')?.textContent || '', /Off:/)
    await click(toggle)
    assert.equal(recovery.disabled, false)
    const info = layout.querySelector('.workspace-wake-field-heading .setting-info-button')!
    await click(info)
    assert.ok(doc.querySelector('[role="dialog"]'))
    await click(doc.querySelector('[role="dialog"] button')!)
    assert.equal(doc.activeElement, info, 'help returns focus to the field info button')
  } finally { await restore() }
})

test('workspace Memory and the consolidated Tasks Board each use one content stack', async () => {
  for (const [view, count] of [['memory', 1], ['board', 1]] as const) {
    const { doc, restore } = await mountApp(`http://localhost/app#workspaces/workspace-a/${view}`)
    try {
      const layout = doc.querySelector(`.workspace-${view}-layout`)!
      assert.equal(layout.children.length, count)
      for (const stack of layout.children) assert.ok(stack.textContent?.trim(), `${view} stack is populated`)
    } finally { await restore() }
  }
})


test('live release report shows current scoped lanes and follows exact task and Metrics links with Back/reload', async (t) => {
  const original = boardTasks.slice()
  // Restore even if the first mounted journey fails before the reload journey begins.
  t.after(() => { boardTasks.splice(0, boardTasks.length, ...original) })
  boardTasks.splice(0, boardTasks.length,
    task({ id: 'qa-live', title: 'Unassigned QA sentinel', listId: 'work::workspace-workspace-a', status: 'ready_for_qa', releaseId: 'r05' }),
    task({ id: 'qa-extra', title: 'More QA sentinel', listId: 'work::workspace-workspace-a', status: 'ready_for_qa', releaseId: 'r05' }),
    task({ id: 'tested-live', title: 'Tested delivery sentinel', listId: 'work::workspace-workspace-a', status: 'tested', releaseId: 'r05' }),
    task({ id: 'legacy-done', title: 'Legacy done sentinel', listId: 'work::workspace-workspace-a', status: 'done', releaseId: 'r05' }),
    task({ id: 'other-release', title: 'Outside release sentinel', listId: 'work::workspace-workspace-a', status: 'ready_for_review', releaseId: 'r10' }))
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home')
  let metricsUrl = ''
  try {
    const report = doc.querySelector('[aria-label="Release status report"]')!
    assert.match(report.textContent || '', /1 tested, awaiting delivery: 0 integrated, awaiting remaining gates.*1 integration unverified/)
    assert.match(report.textContent || '', /Ready for QA.*\(2\).*More QA sentinel/s)
    assert.equal(report.querySelectorAll('.release-report-lane a').length, 2, 'one task per nonempty lane')
    assert.match(report.textContent || '', /Unassigned/)
    const taskLink = report.querySelector<HTMLAnchorElement>('a[href*="#tasks/qa-"]')!
    assert.equal(new URL(taskLink.href).searchParams.get('release'), 'all')
    await click(taskLink)
    assert.match(dom.window.location.hash, /^#tasks\/qa-/)
    await goBack(dom)
    assert.equal(dom.window.location.hash, '#home')
    await click(doc.querySelector('[aria-label="Release status report"] .release-report-header a')!)
    metricsUrl = dom.window.location.href
    assert.equal(dom.window.location.hash, '#home/metrics')
    assert.equal(new URL(metricsUrl).searchParams.get('release'), 'all')
    const full = doc.querySelector('.release-status-report-full')!
    assert.ok(full)
    assert.equal(full.querySelectorAll('a[href*="#tasks/qa-"]').length, 2)
    assert.match(full.querySelector('.release-report-lanes details summary')?.textContent || '', /Ready for review|Ready for QA/)
  } finally { await restore() }
  const reloaded = await mountApp(metricsUrl)
  try {
    assert.equal(reloaded.doc.querySelectorAll('.release-status-report-full a[href*="#tasks/qa-"]').length, 2)
    assert.equal(new URL(reloaded.dom.window.location.href).searchParams.get('release'), 'all')
  } finally { await reloaded.restore() }
})

test('late old-workspace graph cannot replace live report lanes after an async scope switch', async () => {
  let releaseOld!: () => void
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve })
  graphResponder = async url => {
    const isOld = url.searchParams.get('listId') === 'work::workspace-workspace-a'
    if (isOld) await oldGate
    const id = isOld ? 'workspace-a' : 'workspace-b'
    return jsonResponse({ namespace: 'work', graph: { tasks: [task({ id: id+'-task', title: id+' scoped sentinel',
      listId: 'work::workspace-'+id, status: 'ready_for_qa' })], dependencies: [], releases: [] }, events: [] })
  }
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home')
  try {
    const report = doc.querySelector('[aria-label="Release status report"]')!
    assert.match(report.textContent || '', /Loading release status/)
    assert.doesNotMatch(report.textContent || '', /0 done|0 executable leaves/)
    const picker = doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!
    await act(async () => { picker.value = 'workspace-b'; picker.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    await flush()
    assert.match(doc.querySelector('[aria-label="Release status report"]')?.textContent || '', /workspace-b scoped sentinel/)
    releaseOld()
    await flush()
    assert.doesNotMatch(doc.querySelector('[aria-label="Release status report"]')?.textContent || '', /workspace-a scoped sentinel/)
  } finally { releaseOld(); await restore(); graphResponder = null }
})


test('failed report refresh keeps last counts labelled stale and Retry recovers current graph', async () => {
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home')
  try {
    const initial = doc.querySelector('[aria-label="Release status report"]')!.textContent!
    await act(async () => { scheduleResourceFetch('cockpit-scope:work:workspace-a', async () => { throw new Error('Owned refresh failure') }, { retry: 0 }) })
    await flush()
    const report = doc.querySelector('[aria-label="Release status report"]')!
    assert.match(report.textContent || '', /Last successful delivery and hold data shown.*Owned refresh failure/s)
    assert.match(report.textContent || '', /2 executable leaves/)
    assert.match(initial, /2 executable leaves/)
    const retry = report.querySelector('button')!
    await click(retry)
    assert.doesNotMatch(doc.querySelector('[aria-label="Release status report"]')?.textContent || '', /Last successful delivery and hold data shown/)
    assert.match(doc.querySelector('[aria-label="Release status report"]')?.textContent || '', /2 executable leaves/)
  } finally { await restore() }
})

test('managed group live report lists exact member tasks and preserves group on full/task links', async () => {
  workspaceGroups = [{ id: 'report-group', title: 'Report group', memberWorkspaceIds: ['workspace-b'] }]
  graphResponder = async url => {
    const b = url.searchParams.get('listId')?.endsWith('workspace-b')
    return jsonResponse({ graph: { tasks: [task({ id: b ? 'group-task' : 'outside-task', title: b ? 'Inside report group' : 'Outside report group',
      listId: b ? 'work::workspace-workspace-b' : 'work::workspace-workspace-a', status: 'ready_for_qa' })], dependencies: [], releases: [] }, events: [] })
  }
  const { dom, doc, restore } = await mountApp('http://localhost/app?groupId=report-group#home')
  try {
    const report = doc.querySelector('[aria-label="Release status report"]')!
    assert.match(report.textContent || '', /Inside report group/)
    assert.doesNotMatch(report.textContent || '', /Outside report group/)
    assert.equal(new URL(report.querySelector<HTMLAnchorElement>('a[href*="#tasks/"]')!.href).searchParams.get('groupId'), 'report-group')
    await click(report.querySelector('.release-report-header a')!)
    assert.equal(dom.window.location.hash, '#home/progress')
    assert.equal(new URL(dom.window.location.href).searchParams.get('groupId'), 'report-group')
    assert.match(doc.querySelector('.release-status-report-full')?.textContent || '', /Inside report group/)
  } finally { await restore(); graphResponder = null; workspaceGroups = [] }
})


test('a failed current family hold feed cannot present refreshed report counts or no holds', async () => {
  familyHoldResponder = () => new Response(JSON.stringify({ error: 'Current hold feed unavailable' }), { status: 500, headers: { 'content-type': 'application/json' } })
  const { doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home')
  try {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
    await flush()
    const report = doc.querySelector('[aria-label="Release status report"]')!
    assert.match(report.textContent || '', /Release report unavailable/)
    assert.doesNotMatch(report.textContent || '', /executable leaves|0 done|No holds/)
    familyHoldResponder = url => jsonResponse({ workspaceId: url.searchParams.get('workspaceId'), families: [{ family: 'claude', configured: 'inherit', effective: 'disabled', source: 'global' }] })
    await click(report.querySelector('button')!)
    assert.match(report.textContent || '', /Current operational holds.*claude family.*global policy/s)
    assert.match(report.textContent || '', /2 executable leaves/)
  } finally { familyHoldResponder = null; await restore() }
})


test('legacy Cockpit metrics stays in Cockpit while legacy Task flow resolves under Tasks', async () => {
  let saved = ''
  const { dom, doc, restore } = await mountApp('http://localhost/app?release=all&activeWithin=24h#workspaces/workspace-a/metrics')
  try {
    const checkMetrics = () => {
      assert.equal(dom.window.location.hash, '#home/metrics')
      assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'all')
      assert.equal(new URL(dom.window.location.href).searchParams.get('activeWithin'), '24h')
      assert.deepEqual(currentNavLabels(doc), ['Metrics'])
      assert.match(doc.querySelector('[aria-label="Breadcrumb"]')!.textContent || '', /Cockpit.*Metrics/)
      assert.equal(doc.querySelector('[aria-label="Breadcrumb"] a')?.getAttribute('href')?.split('#')[1], 'home')
      assert.equal(doc.querySelector('nav[aria-label="Cockpit views"]'), null, 'no inner Cockpit/Metrics pair duplicates the primary navigation')
    }
    checkMetrics()
    assert.match(doc.querySelector('.page-help-link')!.getAttribute('href')!, /#workspace-metrics$/)
    await click([...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!)
    await click([...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks/board')!)
    assert.equal(dom.window.location.hash, '#tasks/board')
    assert.deepEqual(currentNavLabels(doc), ['Board'])
    assert.match(doc.querySelector('[aria-label="Breadcrumb"]')!.textContent || '', /Work.*Tasks.*Board/)
    assert.ok(doc.querySelector('.workflow-board'))
    assert.match(doc.querySelector('.page-help-link')!.getAttribute('href')!, /#workspace-board$/)
    await click([...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => link.getAttribute('href')?.endsWith('#events'))!)
    assert.equal(dom.window.location.hash, '#events')
    assert.deepEqual(currentNavLabels(doc), ['Events'])
    assert.match(doc.querySelector('[aria-label="Breadcrumb"]')!.textContent || '', /Observability.*Events/)
    assert.match(doc.querySelector('.page-help-link')!.getAttribute('href')!, /#cockpit-activity$/)
    await goBack(dom)
    assert.equal(dom.window.location.hash, '#tasks/board')
    assert.deepEqual(currentNavLabels(doc), ['Board'])
    await goBack(dom)
    assert.equal(dom.window.location.hash, '#tasks')
    assert.deepEqual(currentNavLabels(doc), ['List'])
    await goBack(dom); checkMetrics()
    await goForward(dom)
    assert.equal(dom.window.location.hash, '#tasks')
    await goForward(dom)
    assert.equal(dom.window.location.hash, '#tasks/board')
    assert.deepEqual(currentNavLabels(doc), ['Board'])
    saved = dom.window.location.href
  } finally { await restore() }
  const reloaded = await mountApp(saved)
  try {
    assert.equal(reloaded.dom.window.location.hash, '#tasks/board')
    assert.deepEqual(currentNavLabels(reloaded.doc), ['Board'])
    assert.match(reloaded.doc.querySelector('#app-nav a[aria-current="page"]')?.textContent || '', /^Board/)
  } finally { await reloaded.restore() }
})

test('managed group Cockpit and Tasks subviews retain group, release and window on clicks and reload', async () => {
  workspaceGroups = [{ id: 'cockpit-group', title: 'Cockpit group', memberWorkspaceIds: ['workspace-b'] }]
  const { dom, doc, restore } = await mountApp('http://localhost/app?groupId=cockpit-group&release=all&activeWithin=7d#home/metrics')
  let saved = ''
  try {
    await click([...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!)
    await click([...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks/board')!)
    for (const label of ['Board']) {
      const url = new URL(dom.window.location.href)
      assert.equal(url.hash, '#tasks/board')
      assert.equal(url.searchParams.get('groupId'), 'cockpit-group')
      assert.equal(url.searchParams.get('workspaceId'), null)
      assert.equal(url.searchParams.get('release'), 'all')
      assert.equal(url.searchParams.get('activeWithin'), '7d')
      assert.deepEqual(currentNavLabels(doc), [label])
      assert.match(doc.querySelector('[aria-label="Breadcrumb"]')!.textContent || '', /Work.*Tasks.*Board/)
    }
    saved = dom.window.location.href
  } finally { await restore() }
  const reloaded = await mountApp(saved)
  try { assert.equal(new URL(reloaded.dom.window.location.href).searchParams.get('groupId'), 'cockpit-group'); assert.deepEqual(currentNavLabels(reloaded.doc), ['Board']) }
  finally { await reloaded.restore(); workspaceGroups = [] }
})


test('changing workspace from the Tasks Board changes scope without changing navigation parent', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#home/board')
  try {
    const picker = doc.getElementById('workspace-scope-picker') as HTMLSelectElement
    await act(async () => { picker.value = 'workspace-b'; picker.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    await flush()
    assert.equal(dom.window.location.hash, '#tasks/board')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-b')
    assert.deepEqual(currentNavLabels(doc), ['Board'])
    await goBack(dom)
    assert.equal(dom.window.location.hash, '#home/board')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
  } finally { await restore() }
})


test('legacy Activity opens Observability Events with preserved read-only integrity history', async () => {
  channelHistory = [
    { topic: 'workspace/workspace-a/control', sender: 'codorq-integrity-guard', timestamp: '2026-09-01T10:00:00Z', message: 'INTEGRITY ALERT historical technical record' },
    { topic: 'workspace/workspace-b/control', sender: 'codorq-integrity-guard', timestamp: '2026-09-01T10:00:00Z', message: 'Foreign workspace history' }
  ]
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all&activeWithin=7d#home/activity')
  try {
    assert.equal(dom.window.location.hash, '#events')
    assert.deepEqual(currentNavLabels(doc), ['Events'])
    assert.match(doc.querySelector('[aria-label="Breadcrumb"]')!.textContent || '', /Observability.*Events/)
    const history = doc.querySelector('[aria-label="Technical channel history"]')!
    assert.match(history.textContent || '', /codorq-integrity-guard.*INTEGRITY ALERT historical technical record/s)
    assert.doesNotMatch(history.textContent || '', /Foreign workspace history/)
    assert.equal(history.querySelector('textarea'), null)
    assert.equal(history.querySelector('[role="alert"]'), null, 'a historical message is not an active incident')
    assert.equal(doc.querySelector('nav[aria-label="Cockpit views"]'), null)
    assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'all')
    assert.equal(new URL(dom.window.location.href).searchParams.get('activeWithin'), '7d')
    await click([...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => link.getAttribute('href')?.endsWith('#workspaces/workspace-a/control'))!)
    assert.doesNotMatch(doc.querySelector('main')!.textContent || '', /Human Channel|INTEGRITY ALERT historical technical record|Post to workspace/)
    await goBack(dom)
    assert.match(doc.querySelector('[aria-label="Technical channel history"]')!.textContent || '', /INTEGRITY ALERT historical technical record/)
  } finally { await restore(); channelHistory = [] }
})


test('Events retains remembered workspace and managed Group history scope through workspace changes', async () => {
  channelHistory = [
    { topic: 'workspace/workspace-a/control', sender: 'guard', timestamp: '2026-09-01T10:00:00Z', message: 'Workspace A technical history' },
    { topic: 'workspace/workspace-b/control', sender: 'guard', timestamp: '2026-09-01T10:00:00Z', message: 'Workspace B technical history' }
  ]
  const remembered = await mountApp('http://localhost/app#home/activity', { rememberedScope: 'workspace-a' })
  try {
    assert.equal(remembered.dom.window.location.hash, '#events')
    assert.equal(new URL(remembered.dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.match(remembered.doc.querySelector('[aria-label="Technical channel history"]')!.textContent || '', /Workspace A technical history/)
    const picker = remembered.doc.getElementById('workspace-scope-picker') as HTMLSelectElement
    await act(async () => { picker.value = 'workspace-b'; picker.dispatchEvent(new remembered.dom.window.Event('change', { bubbles: true })) })
    await flush()
    assert.equal(remembered.dom.window.location.hash, '#events')
    assert.match(remembered.doc.querySelector('[aria-label="Technical channel history"]')!.textContent || '', /Workspace B technical history/)
    assert.doesNotMatch(remembered.doc.querySelector('[aria-label="Technical channel history"]')!.textContent || '', /Workspace A technical history/)

  } finally { await remembered.restore() }
  workspaceGroups = [{ id: 'events-group', title: 'Events group', memberWorkspaceIds: ['workspace-b'] }]
  const { dom, doc, restore } = await mountApp('http://localhost/app?groupId=events-group&release=all&activeWithin=7d#events')
  let saved = ''
  try {
    const history = () => doc.querySelector('[aria-label="Technical channel history"]')!.textContent || ''
    assert.match(history(), /Workspace B technical history/)
    assert.doesNotMatch(history(), /Workspace A technical history/)
    const picker = doc.getElementById('workspace-scope-picker') as HTMLSelectElement
    await act(async () => { picker.value = 'workspace-b'; picker.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    await flush()
    assert.equal(dom.window.location.hash, '#events')
    assert.match(history(), /Workspace B technical history/)
    assert.doesNotMatch(history(), /Workspace A technical history/)
    await goBack(dom)
    assert.equal(new URL(dom.window.location.href).searchParams.get('groupId'), 'events-group')
    assert.match(history(), /Workspace B technical history/)
    saved = dom.window.location.href
  } finally { await restore() }
  const reloaded = await mountApp(saved)
  try {
    assert.deepEqual(currentNavLabels(reloaded.doc), ['Events'])
    assert.match(reloaded.doc.querySelector('[aria-label="Technical channel history"]')!.textContent || '', /Workspace B technical history/)
    assert.doesNotMatch(reloaded.doc.querySelector('[aria-label="Technical channel history"]')!.textContent || '', /Workspace A technical history/)
  } finally { await reloaded.restore(); workspaceGroups = []; channelHistory = [] }
})


// Task 361d1a9c: actual shell, legacy destinations, scope, history, shortcut and local drafts.
test('every legacy Settings page has one parent, focused links, canonical crumbs and exact page manual', async () => {
  for (const page of SETTINGS_PAGES) {
    const mounted = await mountApp(`http://localhost/app?workspaceId=workspace-a#admin/${page.id === 'overview' ? '' : page.id}`)
    try {
      assert.equal(mounted.dom.window.location.hash, `#${settingsHash(page.id)}`)
      assert.deepEqual(currentNavLabels(mounted.doc), ['Settings'])
      const categories = mounted.doc.querySelectorAll('.admin-category-nav a')
      assert.equal(categories.length, 4)
      const visible = [...mounted.doc.querySelectorAll<HTMLElement>('.admin-section-panel')].filter(panel => !panel.hidden)
      assert.deepEqual(visible.map(panel => panel.getAttribute('aria-label')), [page.label])
      assert.equal(mounted.doc.querySelector('.app-breadcrumb-current')?.textContent, page.label)
      assert.equal(mounted.doc.querySelector('.page-help-link')?.getAttribute('href'), `/docs/user/USER_MANUAL.html#${page.help}`)
      if (page.category) {
        assert.equal(mounted.doc.querySelector('.admin-category-nav [aria-current="true"]')?.textContent?.toLowerCase(), page.category)
        assert.equal(mounted.doc.querySelectorAll('.admin-section-nav a').length, SETTINGS_PAGES.filter(entry => entry.category === page.category).length)
      }
    } finally { await mounted.restore() }
  }
})
test('scope preserves Settings and directory remains reachable through shortcut, Back, Forward and reload', async () => {
  const mounted = await mountApp('http://localhost/app?workspaceId=workspace-a#admin/runtime')
  let destination = ''
  try {
    const picker = mounted.doc.getElementById('workspace-scope-picker') as HTMLSelectElement
    await act(async () => { picker.value = 'workspace-b'; picker.dispatchEvent(new mounted.dom.window.Event('change', { bubbles: true })) })
    await flush()
    assert.equal(mounted.dom.window.location.hash, '#admin/system/runtime')
    assert.equal(new URL(mounted.dom.window.location.href).searchParams.get('workspaceId'), 'workspace-b')
    assert.deepEqual(currentNavLabels(mounted.doc), ['Settings'])
    const directory = mounted.doc.querySelector<HTMLAnchorElement>('#app-nav a[href$="#workspaces"]')!
    assert.ok(directory)
    assert.equal(new URL(directory.href).searchParams.get('workspaceId'), 'workspace-b')
    await act(async () => { mounted.dom.window.dispatchEvent(new mounted.dom.window.KeyboardEvent('keydown', { key: '2', bubbles: true })) })
    await flush()
    assert.equal(mounted.dom.window.location.hash, '#workspaces')
    assert.deepEqual(currentNavLabels(mounted.doc), ['Workspaces'])
    assert.ok(mounted.doc.querySelector('.workspace-directory'))
    destination = mounted.dom.window.location.href
    await goBack(mounted.dom)
    assert.equal(mounted.dom.window.location.hash, '#admin/system/runtime')
    await goForward(mounted.dom)
    assert.equal(mounted.dom.window.location.hash, '#workspaces')
  } finally { await mounted.restore() }
  const reload = await mountApp(destination)
  try { assert.equal(reload.dom.window.location.hash, '#workspaces'); assert.deepEqual(currentNavLabels(reload.doc), ['Workspaces']); assert.ok(reload.doc.querySelector('.workspace-directory')) }
  finally { await reload.restore() }
})
test('Settings subpage navigation preserves an unsaved workspace draft across Groups and System', async () => {
  const mounted = await mountApp('http://localhost/app#admin/workspaces')
  try {
    const input = mounted.doc.querySelector<HTMLInputElement>('input[placeholder="e.g. My Project"]') || mounted.doc.querySelector<HTMLInputElement>('.admin-section-panel[aria-label="Workspaces"] input')!
    assert.ok(input)
    const proto = mounted.dom.window.HTMLElement.prototype as unknown as Record<string, unknown>
    proto.attachEvent = () => undefined; proto.detachEvent = () => undefined
    await act(async () => {
      input.focus()
      Object.getOwnPropertyDescriptor(mounted.dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'Unsaved workspace title')
      input.dispatchEvent(new mounted.dom.window.Event('input', { bubbles: true }))
    })
    await act(async () => { mounted.root.render(React.createElement(App)) })
    assert.equal(input.value, 'Unsaved workspace title', 'controlled settings draft survives rerender before navigation')
    const clickHash = async (hash: string) => { const a = mounted.doc.querySelector<HTMLAnchorElement>(`.admin-page a[href="#${hash}"]`)!; assert.ok(a); await click(a) }
    await clickHash('admin/workspaces/groups')
    assert.equal(mounted.doc.querySelector('.admin-section-panel:not([hidden])')?.getAttribute('aria-label'), 'Groups')
    await clickHash('admin/system/runtime')
    await clickHash('admin/workspaces/workspaces')
    assert.equal(input.value, 'Unsaved workspace title')
  } finally { await mounted.restore() }
})

test('managed Group changes preserve focused Settings and deep Cockpit views identify the current local page', async () => {
  workspaceGroups = [{ id: 'navigation-group', title: 'Navigation group', memberWorkspaceIds: ['workspace-b'] }]
  const mounted = await mountApp('http://localhost/app?workspaceId=workspace-a#admin/skills')
  try {
    const picker = mounted.doc.getElementById('workspace-group-scope-picker') as HTMLSelectElement
    await act(async () => { picker.value = 'navigation-group'; picker.dispatchEvent(new mounted.dom.window.Event('change', { bubbles: true })) })
    await flush()
    assert.equal(mounted.dom.window.location.hash, '#admin/agents/skills')
    assert.equal(new URL(mounted.dom.window.location.href).searchParams.get('groupId'), 'navigation-group')
    assert.equal(new URL(mounted.dom.window.location.href).searchParams.get('workspaceId'), null)
    assert.deepEqual(currentNavLabels(mounted.doc), ['Settings'])
    await goBack(mounted.dom)
    assert.equal(new URL(mounted.dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
  } finally { await mounted.restore(); workspaceGroups = [] }
  for (const [route, label] of [['needs-you','Needs you'],['lead-queue','Lead is handling'],['feed','Feed']]) {
    const view = await mountApp(`http://localhost/app?workspaceId=workspace-a#home/${route}`)
    try {
      assert.equal(view.doc.querySelector('.app-breadcrumb-current')?.textContent, label)
      assert.deepEqual(currentNavLabels(view.doc), ['Cockpit'])
      assert.equal(view.doc.querySelector('nav[aria-label="Cockpit views"]'), null)
      assert.equal(view.doc.querySelector('.app-breadcrumb a')?.getAttribute('href')?.endsWith('#home'), true)
    } finally { await view.restore() }
  }
  const convAlias = await mountApp('http://localhost/app?workspaceId=workspace-a#home/conversation')
  try {
    assert.equal(convAlias.dom.window.location.hash, '#workspaces/workspace-a/conversation')
    assert.equal(convAlias.doc.querySelector('.app-breadcrumb-current')?.textContent, 'Conversation')
    assert.deepEqual(currentNavLabels(convAlias.doc), ['Conversation'])
  } finally { await convAlias.restore() }
})


// Rebase 8a252abd: preserve current workspace-wide approvals and resolved scope on native links.
test('release decision links wait for graph and carry resolved scope through native navigation and Back', async () => {
  await withReleaseFixtures(async () => {
    clearAllResources()
    let releaseGraph!: () => void
    const gate = new Promise<void>(resolve => { releaseGraph = resolve })
    graphResponder = async () => {
      await gate
      return jsonResponse({ graph: { tasks: boardTasks, dependencies: [], releases: graphReleases }, events: [] })
    }
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05&activeWithin=8h#home')
    try {
      const pending = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
      assert.equal(pending.querySelector('a.cockpit-band-viewall'), null)
      assert.equal(pending.querySelector('h2')?.textContent, 'Needs you')
      await act(async () => { releaseGraph(); await Promise.resolve() })
      await flush()
      const band = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
      assert.match(band.textContent || '', /Needs you \(2\)/)
      assert.match(band.textContent || '', /Workspace-wide/)
      const link = band.querySelector<HTMLAnchorElement>('a.cockpit-band-viewall')!
      const destination = new URL(link.href)
      assert.equal(destination.searchParams.get('workspaceId'), 'workspace-a')
      assert.equal(destination.searchParams.get('release'), 'rel-05')
      assert.equal(destination.searchParams.get('activeWithin'), '8h')
      const native = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })
      await act(async () => { link.dispatchEvent(native) })
      assert.equal(native.defaultPrevented, false)
      await click(link)
      assert.equal(doc.querySelectorAll('[data-testid="inbox-focus-operator"] .operator-inbox-item').length, 2)
      assert.doesNotMatch(doc.querySelector('[data-testid="inbox-focus-operator"]')!.textContent || '', /Decide 1\.0 scope/)
      await goBack(dom)
      assert.equal(dom.window.location.hash, '#home')
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'rel-05')
    } finally { releaseGraph(); graphResponder = null; await restore() }
  })
})

test('Cockpit All releases remains explicit in decision links and reloaded full lists', async () => {
  await withReleaseFixtures(async () => {
    clearAllResources()
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05#home')
    let destination = ''
    try {
      const select = doc.querySelector<HTMLSelectElement>('#release-scope-picker')!
      await act(async () => { select.value = 'all'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
      await flush()
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'all')
      const band = doc.querySelector('[data-testid="cockpit-band-needs-you"]')!
      assert.match(band.textContent || '', /Needs you \(3\)/)
      const link = band.querySelector<HTMLAnchorElement>('a.cockpit-band-viewall')!
      destination = link.href
      assert.equal(new URL(destination).searchParams.get('release'), 'all')
      await click(link)
      assert.equal(doc.querySelectorAll('[data-testid="inbox-focus-operator"] .operator-inbox-item').length, 3)
      await goBack(dom)
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'all')
    } finally { await restore() }
    const reloaded = await mountApp(destination)
    try {
      assert.equal(new URL(reloaded.dom.window.location.href).searchParams.get('release'), 'all')
      assert.equal(reloaded.doc.querySelectorAll('[data-testid="inbox-focus-operator"] .operator-inbox-item').length, 3)
    } finally { await reloaded.restore() }
  })
})


for (const destination of ['board', 'review', 'task-ready']) {
  test(`named task quality actions save QA and update findings from ${destination}`, async () => {
    const posts: Array<{ path: string; body: Record<string, unknown> }> = []
    const saved: Array<Record<string, unknown>> = []
    let rejectQa = true
    const finding = { id: 'finding-a', taskId: 'task-ready', workspaceId: 'workspace-a', title: 'Scoped finding', detail: 'Original detail', status: 'open', severity: 'medium', category: 'bug', authorAgentId: 'reviewer-a' }
    qualityResponder = (url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        posts.push({ path: url.pathname, body })
        if (url.pathname === '/api/qa/results' && rejectQa) { rejectQa = false; return jsonResponse({ error: 'QA fixture refuses first attempt' }, 409) }
        if (url.pathname === '/api/qa/results') { saved.unshift({ ...body, id: 'saved-qa', createdAt: '2026-10-15' }); return jsonResponse({ ok: true, result: saved[0] }) }
        if (url.pathname.endsWith('/update')) Object.assign(finding, body)
        return jsonResponse({ ok: true, finding })
      }
      if (url.pathname.endsWith('/agents')) return jsonResponse({ agents: [
        { id: 'qa-a', workspaceId: 'workspace-a', displayName: 'QA Alpha', roles: ['qa'], status: 'active' },
        { id: 'qa-foreign', workspaceId: 'workspace-b', displayName: 'Foreign QA', roles: ['qa'], status: 'active' },
        { id: 'reviewer-a', workspaceId: 'workspace-a', displayName: 'Reviewer Alpha', roles: ['reviewer'], status: 'idle' }
      ] })
      return url.pathname.includes('/qa/') ? jsonResponse({ results: saved }) : jsonResponse({ findings: [finding] })
    }
    const mounted = await mountApp(`http://localhost/app?workspaceId=workspace-a&release=all${destination === 'review' ? '&taskId=task-ready' : ''}#tasks/${destination}`)
    const { doc, dom } = mounted
    try {
      if (destination === 'board') {
        assert.equal(doc.querySelector('[aria-label="Task quality actions"]'), null, 'no generic Board writer')
        await click(doc.querySelector('[data-task-id="task-ready"]')!)
      }
      const quality = doc.querySelector<HTMLElement>('[aria-label="Task quality actions"]')
      assert.ok(quality, 'selected task has a quality writer')
      assert.match(quality.textContent || '', /Ready card/)
      for (const detail of quality.querySelectorAll('details')) detail.open = true
      const field = (name: string) => Array.from(quality.querySelectorAll('label')).find(l => l.textContent?.trim().startsWith(name))!.querySelector('input,select,textarea') as HTMLInputElement
      const change = async (name: string, value: string) => {
        const node = field(name)
        await act(async () => {
          const prototype = node.tagName === 'SELECT' ? dom.window.HTMLSelectElement.prototype : node.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype
          node.focus()
          Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(node, value)
          if (node.tagName !== 'SELECT') node.dispatchEvent(new dom.window.KeyboardEvent('keyup', { bubbles: true }))
          node.dispatchEvent(new dom.window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
        })
      }
      assert.doesNotMatch(quality.textContent || '', /Foreign QA/)
      const save = () => Array.from(quality.querySelectorAll('button')).find(b => b.textContent === 'Add QA Result')!
      assert.equal(save().disabled, true)
      await change('QA agent', 'qa-a')
      await change('Executed checks', 'mounted journey, keyboard')
      await change('Outcome', 'fail')
      await change('Failing checks', 'route mismatch')
      await change('Notes', 'Private fixture evidence')
      await click(save())
      assert.equal(saved.length, 0)
      assert.match(quality.querySelector('[role="alert"]')?.textContent || '', /refuses first attempt/)
      assert.equal(field('Executed checks').value, 'mounted journey, keyboard', 'failed save retains the draft')
      await click(save())
      assert.deepEqual(posts[0], { path: '/api/qa/results', body: { workspaceId: 'workspace-a', taskId: 'task-ready', agentId: 'qa-a', outcome: 'fail', executedChecks: ['mounted journey', 'keyboard'], failingChecks: ['route mismatch'], notes: 'Private fixture evidence' } })
      assert.match(quality.textContent || '', /QA result saved/)
      assert.match(quality.querySelector('[aria-label="Latest task QA result"]')?.textContent || '', /fail.*qa-a.*mounted journey, keyboard/)
      await change('Finding', 'finding-a')
      await change('Finding detail', 'Verified task-scoped detail')
      await change('Finding status', 'fixed')
      await click(Array.from(quality.querySelectorAll('button')).find(b => b.textContent === 'Update Finding')!)
      assert.equal(posts[2].path, '/api/reviews/findings/update')
      assert.equal(posts[2].body.id, 'finding-a')
      assert.equal(posts[2].body.status, 'fixed')
      assert.equal(posts[2].body.detail, 'Verified task-scoped detail')
      await change('Finding author', 'reviewer-a')
      await change('Finding title', 'New task finding')
      await change('Finding detail', 'New task evidence')
      await click(Array.from(quality.querySelectorAll('button')).find(b => b.textContent === 'Add Finding')!)
      assert.equal(posts[3].path, '/api/reviews/findings')
      assert.equal(posts[3].body.workspaceId, 'workspace-a')
      assert.equal(posts[3].body.taskId, 'task-ready')
      assert.equal(posts[3].body.authorAgentId, 'reviewer-a')
      assert.equal(posts[3].body.title, 'New task finding')

      assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
      assert.equal(new URL(dom.window.location.href).searchParams.get('taskId'), destination === 'review' ? 'task-ready' : null, 'quality actions do not contaminate route selection')
      await act(async () => {
        dom.window.location.hash = '#tasks/task-blocked'
        dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'))
      })
      await flush()
      const next = doc.querySelector('[aria-label="Task quality actions"]')!
      assert.match(next.textContent || '', /Blocked card/)
      assert.doesNotMatch(next.textContent || '', /QA result saved|Latest QA:|Scoped finding/)
      assert.equal(next.querySelector('select')!.value, '', 'agent selection does not leak between tasks')

    } finally { await mounted.restore(); qualityResponder = null }
  })
}


for (const [route, fallback, heading] of [['roster', '#agents', 'Agent roster'], ['board', '#home', 'Cockpit']]) {
  test(`missing-workspace ${route} fallback clears namespace scope and explains the destination`, async () => {
    const { dom, doc, restore } = await mountApp(`http://localhost/app?workspaceId=ghost-ws#workspaces/ghost-ws/${route}`, { rememberedScope: 'workspace-b' })
    try {
      assert.equal(dom.window.location.hash, fallback)
      assert.equal(new URL(dom.window.location.href).searchParams.has('workspaceId'), false)
      assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!.value, '')
      assert.equal(dom.window.localStorage.getItem('codorq-workspace-scope.work'), 'all')
      assert.match(doc.querySelector('.scope-fallback-notice')?.textContent || '', /ghost-ws is not available in work; showing all workspaces/)
      assert.equal(fallback === '#agents' ? doc.querySelector('.agents-header h2')?.textContent : viewHeading(doc), heading)
      assert.equal(doc.querySelector('.workspace-view-head'), null)
    } finally { await restore() }
  })
}


test('pending quality save stays attached to its original task after selection changes', async () => {
  let finish!: (value: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  let savedCallbacks = 0
  qualityResponder = (url, init) => {
    if (init?.method === 'POST') return pending
    if (url.pathname.endsWith('/agents')) return jsonResponse({ agents: [{ id: 'qa-a', workspaceId: 'workspace-a', roles: ['qa'], status: 'active', displayName: 'QA Alpha' }] })
    return jsonResponse({ findings: [], results: [] })
  }
  const mounted = await mountApp('http://localhost/app?workspaceId=workspace-a#tasks/task-ready')
  try {
    const render = async (id: string) => {
      await act(async () => mounted.root.render(React.createElement(TaskQualityActions, { key: id, taskId: id, taskTitle: id, workspaceId: 'workspace-a', namespace: 'work', onSaved: () => { savedCallbacks++ } })))
      await flush()
    }
    await render('task-a')
    const select = mounted.doc.querySelector('select')!
    await act(async () => { select.value = 'qa-a'; select.dispatchEvent(new mounted.dom.window.Event('change', { bubbles: true })) })
    const checks = mounted.doc.querySelector('input')!
    await act(async () => {
      checks.focus()
      Object.getOwnPropertyDescriptor(mounted.dom.window.HTMLInputElement.prototype, 'value')!.set!.call(checks, 'Pending original task check')
      checks.dispatchEvent(new mounted.dom.window.Event('input', { bubbles: true }))
    })
    await click(mounted.doc.querySelector('button')!)
    assert.equal(mounted.doc.querySelector('button')!.textContent, 'Saving…')
    await render('task-b')
    await act(async () => finish(jsonResponse({ ok: true })))
    await flush()
    assert.equal(savedCallbacks, 0, 'late completion must not refresh or reset the new selection')
    assert.match(mounted.doc.body.textContent || '', /task-b/)
    assert.doesNotMatch(mounted.doc.body.textContent || '', /QA result saved/)
    assert.equal(mounted.doc.querySelector('input')!.value, '')
  } finally { await mounted.restore(); qualityResponder = null }
})


for (const legacyHash of ['workspaces/workspace-a/board', 'home/board']) {
  test(`legacy ${legacyHash} renders scoped Tasks Board through history and reload`, async () => {
    graphResponder = async url => {
      const inScope = url.searchParams.get('listId') === 'work::workspace-workspace-a'
      return jsonResponse({ graph: { tasks: [task({ id: inScope ? 'legacy-board-a' : 'legacy-board-b',
        title: inScope ? 'Scoped Board sentinel A' : 'Foreign Board sentinel B', status: 'ready',
        listId: inScope ? 'work::workspace-workspace-a' : 'work::workspace-workspace-b' })], dependencies: [], releases: [] }, events: [] })
    }
    const assertBoard = (dom: JSDOM, doc: Document) => {
      const resolved = resolveHashLocation(dom.window.location.hash)
      assert.equal(resolved.tab, 'tasks')
      assert.equal(resolved.route, 'board')
      assert.equal(viewHeading(doc), 'Board')
      assert.deepEqual(currentNavLabels(doc), ['Board'])
      assert.match(doc.querySelector('[aria-label="Breadcrumb"]')?.textContent || '', /Work.*Tasks.*Board/)
      assert.equal(doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!.value, 'workspace-a')
      const params = new URL(dom.window.location.href).searchParams
      assert.equal(params.get('workspaceId'), 'workspace-a')
      assert.equal(params.get('release'), 'all')
      assert.equal(params.get('activeWithin'), '24h')
      assert.equal(params.get('taskStatus'), 'ready')
      const board = doc.querySelector('.workflow-board')!
      assert.ok(board, 'the destination renders the actual task Board')
      assert.match(board.textContent || '', /Scoped Board sentinel A/)
      assert.doesNotMatch(board.textContent || '', /Foreign Board sentinel B/)
      assert.equal(doc.querySelector('[aria-label="Task quality actions"]'), null, 'no named task means no generic quality form')
    }
    const mounted = await mountApp(`http://localhost/app?workspaceId=workspace-a&release=all&activeWithin=24h&taskStatus=ready#${legacyHash}`)
    let destination = ''
    try {
      assertBoard(mounted.dom, mounted.doc)
      await click(Array.from(mounted.doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')).find(link => new URL(link.href).hash === '#events')!)
      assert.equal(mounted.dom.window.location.hash, '#events')
      await goBack(mounted.dom)
      assertBoard(mounted.dom, mounted.doc)
      await goForward(mounted.dom)
      assert.equal(mounted.dom.window.location.hash, '#events')
      await goBack(mounted.dom)
      assertBoard(mounted.dom, mounted.doc)
      destination = mounted.dom.window.location.href
    } finally { await mounted.restore() }
    try {
      const reloaded = await mountApp(destination)
      try { assertBoard(reloaded.dom, reloaded.doc) }
      finally { await reloaded.restore() }
    } finally { graphResponder = null }
  })
}

test('Tasks subnav links drop view=releases and set view=triage when scoped to release (finding aad89ce8)', async () => {
  await withReleaseFixtures(async () => {
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05&view=releases#tasks/releases')
    try {
      const listLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!
      assert.ok(listLink, 'List link exists in Tasks subnav')
      const listUrl = new URL(listLink.href)
      assert.notEqual(listUrl.searchParams.get('view'), 'releases', 'List href must not carry view=releases')
      assert.equal(listUrl.searchParams.get('view'), 'triage', 'List href carries view=triage when release scope is active')
      assert.equal(listUrl.searchParams.get('release'), 'rel-05', 'List href retains release scope')

      const direct = await mountApp(listLink.href)
      try {
        assert.equal(direct.dom.window.location.hash, '#tasks')
        assert.equal(new URL(direct.dom.window.location.href).searchParams.get('view'), 'triage')
      } finally {
        await direct.restore()
      }

      await click(listLink)
      assert.equal(dom.window.location.hash, '#tasks')
      assert.equal(new URL(dom.window.location.href).searchParams.get('view'), 'triage')
    } finally {
      await restore()
    }
  })
})

test('legacy #review/<id> canonicalizes to #tasks/review and does not revert selected task on popstate (finding 6b1ce0b6)', async () => {
  const { dom, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a#review/task-initial')
  try {
    assert.equal(dom.window.location.hash, '#tasks/review')
    assert.equal(new URL(dom.window.location.href).searchParams.get('taskId'), 'task-initial')

    const url = new URL(dom.window.location.href)
    url.searchParams.set('taskId', 'task-updated')
    dom.window.history.pushState(null, '', url.toString())

    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
    assert.equal(new URL(dom.window.location.href).searchParams.get('taskId'), 'task-updated')
    assert.equal(dom.window.location.hash, '#tasks/review')
  } finally {
    await restore()
  }
})

test('navigating from Review & QA to List drops review taskId so reload stays on List (finding 15c19795)', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&taskId=task-review-selected#tasks/review')
  try {
    const listLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!
    assert.ok(listLink, 'List link exists')
    assert.equal(new URL(listLink.href).searchParams.has('taskId'), false, 'List subnav href drops review taskId')

    await click(listLink)
    assert.equal(dom.window.location.hash, '#tasks')
    assert.equal(new URL(dom.window.location.href).searchParams.has('taskId'), false, 'address bar drops review taskId on navigation to List')

    const reloaded = await mountApp(dom.window.location.href)
    try {
      assert.equal(reloaded.dom.window.location.hash, '#tasks')
      assert.equal(new URL(reloaded.dom.window.location.href).searchParams.has('taskId'), false)
    } finally {
      await reloaded.restore()
    }
  } finally {
    await restore()
  }
})

test('resolveDestinationLocation produces consistent destination across sibling subviews and release scopes', () => {
  // Release-scoped Review -> List
  const fromReview = new URL('http://localhost/app?workspaceId=workspace-a&release=rel-05&taskId=task-selected#tasks/review')
  const toList = resolveDestinationLocation(fromReview, 'tasks')
  assert.equal(toList.canonicalHash, 'tasks')
  assert.equal(toList.url.hash, '#tasks')
  assert.equal(toList.url.searchParams.get('view'), 'triage')
  assert.equal(toList.url.searchParams.get('release'), 'rel-05')
  assert.equal(toList.url.searchParams.has('taskId'), false)

  // Releases -> Review -> List
  const fromReleases = new URL('http://localhost/app?workspaceId=workspace-a&release=rel-05&view=releases#tasks/releases')
  const toReview = resolveDestinationLocation(fromReleases, 'tasks/review')
  assert.equal(toReview.canonicalHash, 'tasks/review')
  assert.equal(toReview.url.hash, '#tasks/review')
  assert.equal(toReview.url.searchParams.has('view'), false)
  assert.equal(toReview.url.searchParams.get('release'), 'rel-05')

  const toListFromReleases = resolveDestinationLocation(fromReleases, 'tasks')
  assert.equal(toListFromReleases.canonicalHash, 'tasks')
  assert.equal(toListFromReleases.url.hash, '#tasks')
  assert.equal(toListFromReleases.url.searchParams.get('view'), 'triage')
  assert.equal(toListFromReleases.url.searchParams.get('release'), 'rel-05')

  // List -> Releases
  const fromList = new URL('http://localhost/app?workspaceId=workspace-a&release=rel-05&view=triage#tasks')
  const backToReleases = resolveDestinationLocation(fromList, 'tasks/releases')
  assert.equal(backToReleases.canonicalHash, 'tasks/releases')
  assert.equal(backToReleases.url.hash, '#tasks/releases')
  assert.equal(backToReleases.url.searchParams.has('view'), false)
  assert.equal(backToReleases.url.searchParams.get('release'), 'rel-05')

  // Legacy #review/<id>
  const toLegacyReview = resolveDestinationLocation(new URL('http://localhost/app?workspaceId=workspace-a#tasks'), '#review/task-xyz')
  assert.equal(toLegacyReview.canonicalHash, 'tasks/review')
  assert.equal(toLegacyReview.url.hash, '#tasks/review')
  assert.equal(toLegacyReview.url.searchParams.get('taskId'), 'task-xyz')
  assert.equal(toLegacyReview.url.searchParams.has('view'), false)
})

test('release-scoped Review to List click matches href, retains release, sets view=triage, and survives reload and history (finding c9d76145)', async () => {
  await withReleaseFixtures(async () => {
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05&taskId=task-selected#tasks/review')
    let reloadUrl = ''
    try {
      const listLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!
      assert.ok(listLink, 'List link exists in subnav')

      const hrefUrl = new URL(listLink.href)
      assert.equal(hrefUrl.hash, '#tasks')
      assert.equal(hrefUrl.searchParams.get('view'), 'triage', 'href sets view=triage to avoid bare-release routing')
      assert.equal(hrefUrl.searchParams.get('release'), 'rel-05', 'href retains release')
      assert.equal(hrefUrl.searchParams.has('taskId'), false, 'href drops review taskId')

      // Click navigation
      await click(listLink)
      const currentUrl = new URL(dom.window.location.href)
      assert.equal(currentUrl.hash, '#tasks', 'click routes to #tasks')
      assert.equal(currentUrl.searchParams.get('view'), 'triage', 'click destination sets view=triage')
      assert.equal(currentUrl.searchParams.get('release'), 'rel-05', 'click destination retains release')
      assert.equal(currentUrl.searchParams.has('taskId'), false, 'click destination drops review taskId')

      // Reload
      reloadUrl = dom.window.location.href

      // History back
      await goBack(dom)
      const backUrl = new URL(dom.window.location.href)
      assert.equal(backUrl.hash, '#tasks/review', 'history back returns to #tasks/review')
      assert.equal(backUrl.searchParams.get('taskId'), 'task-selected', 'history back restores review taskId')
      assert.equal(backUrl.searchParams.get('release'), 'rel-05', 'history back retains release')
      assert.equal(doc.getElementById('main-content')?.getAttribute('aria-label'), 'Review & QA', 'history back renders the Review & QA view')
      assert.ok(doc.querySelector('section[aria-label="Review and QA queues"]'), 'history back renders the review queues')

      // History forward
      await goForward(dom)
      const forwardUrl = new URL(dom.window.location.href)
      assert.equal(forwardUrl.hash, '#tasks', 'history forward returns to #tasks')
      assert.equal(forwardUrl.searchParams.get('view'), 'triage', 'history forward preserves view=triage')
      assert.equal(forwardUrl.searchParams.get('release'), 'rel-05', 'history forward retains release')
      assert.equal(forwardUrl.searchParams.has('taskId'), false, 'history forward drops review taskId')
      assert.equal(doc.getElementById('main-content')?.getAttribute('aria-label'), 'List', 'history forward renders the List view')
      await waitForRendered(doc, () => !!doc.querySelector('#main-content .task-list-scroll'), 'history-forward task inventory')
      assert.ok(doc.querySelector('#main-content .task-list-scroll'), 'history forward renders task inventory rows')
    } finally {
      await restore()
    }

    const reloaded = await mountApp(reloadUrl)
    try {
      const reloadedUrl = new URL(reloaded.dom.window.location.href)
      assert.equal(reloadedUrl.hash, '#tasks', 'reload stays on #tasks')
      assert.equal(reloadedUrl.searchParams.get('view'), 'triage', 'reload preserves view=triage')
      assert.equal(reloadedUrl.searchParams.get('release'), 'rel-05', 'reload preserves release')
      assert.equal(reloadedUrl.searchParams.has('taskId'), false, 'reload does not restore review taskId')
    } finally {
      await reloaded.restore()
    }
  })
})

test('Releases to Review to List click progression preserves release, cleans params, and supports history traversal (finding c9d76145)', async () => {
  await withReleaseFixtures(async () => {
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=rel-05&view=releases#tasks/releases')
    let reloadUrl = ''
    try {
      // 1. Navigate Releases -> Review
      const reviewLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks/review')!
      assert.ok(reviewLink, 'Review link exists')
      await click(reviewLink)

      const reviewUrl = new URL(dom.window.location.href)
      assert.equal(reviewUrl.hash, '#tasks/review')
      assert.equal(reviewUrl.searchParams.get('release'), 'rel-05')
      assert.equal(reviewUrl.searchParams.has('view'), false, 'entering review drops view=releases')

      // 2. Navigate Review -> List
      const listLink = [...doc.querySelectorAll<HTMLAnchorElement>('#app-nav a')].find(link => new URL(link.href).hash === '#tasks')!
      assert.ok(listLink, 'List link exists')
      await click(listLink)

      const listUrl = new URL(dom.window.location.href)
      assert.equal(listUrl.hash, '#tasks')
      assert.equal(listUrl.searchParams.get('view'), 'triage')
      assert.equal(listUrl.searchParams.get('release'), 'rel-05')
      assert.equal(listUrl.searchParams.has('taskId'), false)

      // 3. Reload from List
      reloadUrl = dom.window.location.href

      // 4. Back to Review
      await goBack(dom)
      assert.equal(dom.window.location.hash, '#tasks/review')
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'rel-05')
      assert.equal(doc.getElementById('main-content')?.getAttribute('aria-label'), 'Review & QA', 'history back renders the Review & QA view')
      assert.ok(doc.querySelector('section[aria-label="Review and QA queues"]'), 'history back renders the review queues')

      // 5. Back to Releases
      await goBack(dom)
      assert.equal(dom.window.location.hash, '#tasks/releases')
      assert.equal(new URL(dom.window.location.href).searchParams.get('release'), 'rel-05')
      await waitForRendered(doc, () => doc.querySelector('section[aria-label="Current release scope"] h3')?.textContent === '0.5', 'history-back selected release')
      assert.equal(doc.querySelector('section[aria-label="Current release scope"] h3')?.textContent, '0.5', 'history back renders the selected release heading')

      // 6. Forward to Review
      await goForward(dom)
      assert.equal(dom.window.location.hash, '#tasks/review')
      assert.equal(doc.getElementById('main-content')?.getAttribute('aria-label'), 'Review & QA', 'history forward renders the Review & QA view')
      assert.ok(doc.querySelector('section[aria-label="Review and QA queues"]'), 'history forward renders the review queues')

      // 7. Forward to List
      await goForward(dom)
      assert.equal(dom.window.location.hash, '#tasks')
      assert.equal(new URL(dom.window.location.href).searchParams.get('view'), 'triage')
      assert.equal(doc.getElementById('main-content')?.getAttribute('aria-label'), 'List', 'history forward renders the List view')
      await waitForRendered(doc, () => !!doc.querySelector('#main-content .task-list-scroll'), 'history-forward task inventory')
      assert.ok(doc.querySelector('#main-content .task-list-scroll'), 'history forward renders task inventory rows')
    } finally {
      await restore()
    }

    const reloaded = await mountApp(reloadUrl)
    try {
      const reloadedUrl = new URL(reloaded.dom.window.location.href)
      assert.equal(reloadedUrl.hash, '#tasks')
      assert.equal(reloadedUrl.searchParams.get('view'), 'triage')
    } finally {
      await reloaded.restore()
    }
  })
})

test('Metrics content tabs preserve scoped URL history and count destinations through the actual App shell', async () => {
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all&activeWithin=24h#home/metrics')
  try {
    const tabs = () => [...doc.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Metrics views"] [role="tab"]')]
    const selected = () => tabs().find(tab => tab.getAttribute('aria-selected') === 'true')!
    assert.equal(selected().textContent, 'Overview')
    const historyBefore = dom.window.history.length
    await act(async () => selected().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    await flush()
    // Native Enter activation of the now-selected button must not push a second entry.
    await click(selected())
    assert.equal(dom.window.history.length, historyBefore + 1)
    assert.equal(selected().textContent, 'Delivery')
    assert.equal(new URL(dom.window.location.href).searchParams.get('metricsView'), 'delivery')
    assert.equal(new URL(dom.window.location.href).searchParams.get('activeWithin'), '24h')
    await goBack(dom)
    assert.equal(selected().textContent, 'Overview')
    await goForward(dom)
    assert.equal(selected().textContent, 'Delivery')
    await act(async () => selected().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    await flush()
    assert.equal(selected().textContent, 'Flow & quality')
    assert.equal(doc.activeElement, selected())
    assert.equal(doc.querySelectorAll('[role="tabpanel"]:not([hidden])').length, 1)
    await click(tabs()[0])
    const remaining = [...doc.querySelectorAll<HTMLAnchorElement>('.metrics-completion a')].find(link => link.textContent?.endsWith(' remaining'))!
    assert.ok(remaining)
    await click(remaining)
    assert.equal(dom.window.location.hash, '#tasks')
    const params = new URL(dom.window.location.href).searchParams
    assert.equal(params.get('release'), 'all')
    assert.equal(params.get('taskRows'), 'leaves')
    assert.equal(params.get('taskExcludeTags'), 'all')
    assert.equal(params.get('taskStatus')?.split(',').includes('done'), false)
    await goBack(dom)
    assert.equal(selected().textContent, 'Overview')
  } finally { await restore() }
})

for (const failedResource of ['bootstrap', 'graph'] as const) {
  test(`Metrics retains matching-scope counts, timestamps and holds after ${failedResource} refresh failure and retries`, async () => {
    const initialAsOf = '2026-11-15T12:00:00.000Z'
    const recoveredAsOf = '2026-11-15T13:00:00.000Z'
    let recovered = false
    const originalGraphResponder = graphResponder
    const originalFamilyResponder = familyHoldResponder
    graphResponder = async () => jsonResponse({ graph: {
      tasks: [task({ id: 'retained-done', status: 'done' }), task({ id: 'retained-ready', status: recovered ? 'done' : 'ready' })],
      dependencies: [], releases: []
    }, events: [], metricEvents: [], metricAsOf: recovered ? recoveredAsOf : initialAsOf })
    familyHoldResponder = url => jsonResponse({ workspaceId: url.searchParams.get('workspaceId'), families: [
      { family: 'claude', configured: 'inherit', effective: 'disabled', source: 'global' }
    ] })
    const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home/metrics')
    const originalFetch = globalThis.fetch
    let fail = true
    let releaseRetry: (() => void) | undefined
    let retryGate: Promise<void> | undefined
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(failedResource === 'bootstrap' ? '/api/workspaces/bootstrap?' : '/api/tasks/graph?')) {
        if (retryGate) await retryGate
        if (fail) throw new Error(`Owned ${failedResource} refresh fault`)
      }
      return originalFetch(input, init)
    }
    const metrics = () => doc.querySelector('.workspace-metrics')!
    const taskTime = () => metrics().querySelector('.metrics-count-row > .muted')!.textContent
    try {
      assert.match(doc.querySelector('.metrics-completion')!.textContent!, /1 \/ 2 complete/)
      assert.match(metrics().textContent!, /claude family.*global policy/s)
      const before = taskTime()
      const resourceTimes = [...metrics().querySelectorAll('.muted')].find(node => node.textContent?.startsWith('Findings refreshed:'))!.textContent
      await click([...metrics().querySelectorAll('button')].find(button => button.textContent === 'Refresh task data')!)
      assert.match(metrics().textContent!, /Last successful task data shown; it may be stale/)
      assert.match(metrics().textContent!, new RegExp(`Owned ${failedResource} refresh fault`))
      assert.equal(taskTime(), before, 'a failed attempt must not advance the task timestamp')
      assert.equal([...metrics().querySelectorAll('.muted')].find(node => node.textContent?.startsWith('Findings refreshed:'))!.textContent, resourceTimes,
        'task refresh failure must not relabel findings/delivery timestamps')
      assert.match(doc.querySelector('.metrics-completion')!.textContent!, /1 \/ 2 complete/)
      assert.doesNotMatch(doc.body.textContent!, /Workspace unavailable/)
      for (const id of ['delivery', 'flow', 'overview']) {
        await click(doc.getElementById(`metrics-tab-${id}`)!)
        assert.match(metrics().textContent!, /Last successful task data shown/)
        assert.match(metrics().textContent!, /claude family.*global policy/s)
      }
      retryGate = new Promise<void>(resolve => { releaseRetry = resolve })
      recovered = true
      await click([...metrics().querySelectorAll('button')].find(button => button.textContent === 'Retry task data')!)
      assert.match(metrics().textContent!, /Last successful task data shown/, 'warning stays visible during retry')
      fail = false
      await act(async () => releaseRetry!())
      await flush()
      assert.match(doc.querySelector('.metrics-completion')!.textContent!, /2 \/ 2 complete/)
      assert.notEqual(taskTime(), before)
      assert.doesNotMatch(metrics().textContent!, /Last successful task data shown|Owned .* refresh fault/)
    } finally {
      releaseRetry?.()
      globalThis.fetch = originalFetch
      graphResponder = originalGraphResponder
      familyHoldResponder = originalFamilyResponder
      await restore()
    }
  })
}

test('Metrics never retains a previous workspace snapshot when the destination graph fails', async () => {
  const originalResponder = graphResponder
  graphResponder = async url => url.searchParams.get('listId')?.endsWith('workspace-b')
    ? jsonResponse({ error: 'Destination graph fault' }, 500)
    : jsonResponse({ graph: { tasks: [task({ id: 'only-a', status: 'done' })], dependencies: [], releases: [] }, events: [] })
  const { dom, doc, restore } = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home/metrics')
  try {
    assert.match(doc.querySelector('.metrics-completion')!.textContent!, /1 \/ 1 complete/)
    const picker = doc.querySelector<HTMLSelectElement>('#workspace-scope-picker')!
    await act(async () => {
      picker.value = 'workspace-b'
      picker.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await flush()
    assert.match(doc.body.textContent!, /Workspace unavailable.*Destination graph fault/s)
    assert.equal(Boolean(doc.querySelector('.metrics-completion')), false)
    assert.doesNotMatch(doc.body.textContent!, /1 \/ 1 complete|Last successful task data shown/)
  } finally { graphResponder = originalResponder; await restore() }
})

test('Metrics never retains a same-id workspace snapshot from another namespace after failure', async () => {
  const mounted = await mountApp('http://localhost/app?workspaceId=workspace-a&release=all#home/metrics')
  const originalFetch = globalThis.fetch
  const props = { namespace: 'work', workspaceId: 'workspace-a', view: 'metrics' as const, humanName: 'Operator' }
  const pending: Array<() => void> = []
  try {
    await act(async () => mounted.root.render(React.createElement(WorkspacesTab, props)))
    await flush()
    assert.ok(mounted.doc.querySelector('.metrics-completion'))
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.searchParams.get('namespace') === 'other' && /\/api\/(workspaces\/bootstrap|tasks\/graph)$/.test(url.pathname)) {
        await new Promise<void>(resolve => pending.push(resolve))
        throw new Error('Other namespace fault')
      }
      return originalFetch(input, init)
    }
    await act(async () => mounted.root.render(React.createElement(WorkspacesTab, { ...props, namespace: 'other' })))
    assert.equal(Boolean(mounted.doc.querySelector('.metrics-completion')), false, 'old namespace counts are hidden while loading')
    await act(async () => pending.forEach(resolve => resolve()))
    await flush()
    assert.match(mounted.doc.body.textContent!, /Workspace unavailable.*Other namespace fault/s)
    assert.equal(Boolean(mounted.doc.querySelector('.metrics-completion')), false)
    assert.doesNotMatch(mounted.doc.body.textContent!, /Last successful task data shown/)
  } finally { pending.forEach(resolve => resolve()); globalThis.fetch = originalFetch; await mounted.restore() }
})
