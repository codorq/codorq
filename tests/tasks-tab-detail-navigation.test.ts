// Behavioral regression for finding ceef5c66 on task d733fe65: TaskList unmounts entirely while a
// task is open in detail view, so returning via Back/breadcrumb used to reset scroll to the top and
// drop focus to <body> instead of the row that opened detail. Source-pattern assertions cannot
// observe this -- it requires a real render, a real list->detail->list transition, and reading
// document.activeElement -- so this file renders TasksTab with react-dom/client against a JSDOM
// document and a mocked fetch, exactly as a browser would drive it.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { TasksTab } from '../web/src/TasksTab.js'
import { clearAllResources, getResourceSnapshot } from '../web/src/lib/resource-cache.js'
import type { TabId, TaskNode } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const LIST_ID = 'work::workspace-alpha'
const unexpectedRequests: string[] = []

function task(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    listId: LIST_ID,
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

const TASK_1 = task({ id: '11111111-1111-1111-1111-111111111111', title: 'First task' })
const TASK_2 = task({ id: '22222222-2222-2222-2222-222222222222', title: 'Second task' })
const TASK_3 = task({ id: '33333333-3333-3333-3333-333333333333', title: 'Third task' })
let graphRequest: (url: string) => Response | Promise<Response> = () => jsonResponse({ graph: { tasks: [TASK_1, TASK_2, TASK_3] }, events: [] })
let taskGetRequest: (url: string) => Response | Promise<Response> = () => jsonResponse({ ok: false, task: null })
let releaseRequest: () => Response | Promise<Response> = () => jsonResponse({ releases: [] })
let listRequest: () => Response | Promise<Response> = () => jsonResponse({ items: [{ id: LIST_ID, title: 'Alpha tasks' }] })

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function mockFetch(input: string | URL | Request): Promise<Response> {
  const url = String(input)
  if (url.startsWith('/api/workspaces?')) return jsonResponse({ workspaces: [] })
  if (url.startsWith('/api/tasks/lists?')) return listRequest()
  if (url.startsWith('/api/tasks/graph?')) return graphRequest(url)
  if (url.startsWith('/api/tasks/get?')) return taskGetRequest(url)
  if (url.startsWith('/api/releases?')) return releaseRequest()
  if (url.startsWith('/api/workspaces/agents?')) return jsonResponse({ ok: true, agents: [] })
  if (url.startsWith('/api/reviews/findings?')) return jsonResponse({ ok: true, findings: [] })
  if (url.startsWith('/api/qa/results?')) return jsonResponse({ ok: true, results: [] })
  if (url.startsWith('/api/tasks/events?')) return jsonResponse({ ok: true, items: [] })
  if (url.startsWith('/api/tasks/timeline?')) return jsonResponse({ ok: true, timeline: null })
  if (url.startsWith('/api/tasks/resolve?')) return jsonResponse({ ok: true, namespace: 'work', candidates: [] })
  unexpectedRequests.push(url)
  throw new Error(`Unexpected request: ${url}`)
}

// App.tsx's routeFromHash(): the sub-route TasksTab receives has the tab segment already stripped.
// TasksTab calls onNavigate('tasks', 'tasks/<id>' | 'tasks'); this reproduces that stripping so the
// harness feeds TasksTab exactly what App.tsx would.
function stripTabPrefix(route: string): string {
  return route.split('/').slice(1).join('/')
}

class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

function setupDom(initialUrl: string) {
  unexpectedRequests.length = 0
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: initialUrl })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'fetch', 'ResizeObserver', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    fetch: { configurable: true, writable: true, value: mockFetch },
    ResizeObserver: { configurable: true, writable: true, value: FakeResizeObserver },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const container = dom.window.document.getElementById('root')!
  const restore = async (root: ReturnType<typeof createRoot>) => {
    await act(async () => root.unmount())
    // Keep transport stubbed until a graph retry already in flight has settled.
    // Unmount clears subscriptions, but the shared resource promise may still be pending.
    await waitFor(() => [LIST_ID, 'work::workspace-beta'].every(listId =>
      !getResourceSnapshot(`task-workflow:work:${listId}`).isFetching), 'workflow requests settled before restoring transport')
    clearAllResources()
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
    assert.deepEqual(unexpectedRequests, [], 'every frontend request has an explicit transport stub')
  }
  return { dom, container, restore }
}

// The whole poll lives inside ONE act() call, not one act() per tick: act() only tracks updates
// that happen while its own callback is still pending, so re-entering it on every iteration leaves
// a gap between calls where a state update from a still-settling fetch lands untracked and React
// logs a spurious "not wrapped in act" warning.
async function waitFor(predicate: () => boolean, description: string, timeoutMs = 2000): Promise<void> {
  await act(async () => {
    const start = Date.now()
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${description}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })
}

function click(dom: JSDOM, element: Element): Promise<void> {
  return act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    await Promise.resolve()
  })
}

test('list -> detail -> Back restores focus to the originating row and the list scroll offset', async () => {
  const { dom, container, restore } = setupDom('http://localhost/app?workspaceId=alpha#tasks')
  const root = createRoot(container)
  try {
    let route: string | undefined = ''
    const onNavigate = (_tab: TabId, nextRoute?: string) => {
      route = nextRoute === undefined ? undefined : stripTabPrefix(nextRoute)
    }

    const renderRoute = () => act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work', route, onNavigate }))
      await Promise.resolve()
    })

    await renderRoute()
    await waitFor(() => (container.textContent || '').includes('Second task'), 'task list rendered')

    const scrollContainer = container.querySelector<HTMLElement>('.task-list-scroll')
    assert.ok(scrollContainer, 'list must render its scroll container')
    await act(async () => {
      scrollContainer.scrollTop = 240
      scrollContainer.dispatchEvent(new dom.window.Event('scroll'))
      await Promise.resolve()
    })

    const secondRow = container.querySelector<HTMLElement>('[data-task-id="22222222-2222-2222-2222-222222222222"]')
    assert.ok(secondRow, 'row for the second task must be present')
    await click(dom, secondRow)
    await renderRoute()
    await waitFor(() => document.activeElement?.tagName === 'H3', 'focus moved to the detail heading')
    assert.equal(document.activeElement?.textContent, 'Second task', 'detail heading names the opened task')

    const backLink = Array.from(container.querySelectorAll('a')).find((b) => b.textContent?.trim() === '← Tasks')
    assert.ok(backLink, 'breadcrumb back link must be present')
    await click(dom, backLink)
    await renderRoute()
    await waitFor(() => (container.textContent || '').includes('Second task'), 'list re-rendered after Back')

    const restoredRow = container.querySelector<HTMLElement>('[data-task-id="22222222-2222-2222-2222-222222222222"]')
    assert.ok(restoredRow, 'originating row must be present again after Back')
    assert.equal(document.activeElement, restoredRow, 'focus returns to the row that opened detail view')

    const restoredScrollContainer = container.querySelector<HTMLElement>('.task-list-scroll')
    assert.ok(restoredScrollContainer, 'list scroll container must remount after Back')
    assert.equal(restoredScrollContainer.scrollTop, 240, 'the list scroll offset survives the detail round trip')
  } finally {
    await restore(root)
  }
})

test('list -> detail -> filter change -> Back focuses a stable list heading when the originating row is no longer visible', async () => {
  const { dom, container, restore } = setupDom('http://localhost/app?workspaceId=alpha#tasks')
  const root = createRoot(container)
  try {
    let route: string | undefined = ''
    const onNavigate = (_tab: TabId, nextRoute?: string) => {
      route = nextRoute === undefined ? undefined : stripTabPrefix(nextRoute)
    }
    const renderRoute = () => act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work', route, onNavigate }))
      await Promise.resolve()
    })

    await renderRoute()
    await waitFor(() => (container.textContent || '').includes('Second task'), 'task list rendered')

    const secondRow = container.querySelector<HTMLElement>('[data-task-id="22222222-2222-2222-2222-222222222222"]')
    assert.ok(secondRow, 'row for the second task must be present')
    await click(dom, secondRow)
    await renderRoute()
    await waitFor(() => document.activeElement?.tagName === 'H3', 'focus moved to the detail heading')

    // Simulate the active filters changing while detail is open (e.g. a synced tab, or the URL
    // being edited directly) so the row that opened detail no longer matches on return.
    await act(async () => {
      dom.window.history.pushState(null, '', 'http://localhost/app?workspaceId=alpha&taskQuery=Third#tasks/22222222-2222-2222-2222-222222222222')
      dom.window.dispatchEvent(new dom.window.Event('popstate'))
      await Promise.resolve()
    })

    const backLink = Array.from(container.querySelectorAll('a')).find((b) => b.textContent?.trim() === '← Tasks')
    assert.ok(backLink, 'breadcrumb back link must be present')
    await click(dom, backLink)
    await renderRoute()
    await waitFor(() => (container.textContent || '').includes('Third task'), 'filtered list re-rendered after Back')

    assert.equal(
      container.querySelector('[data-task-id="22222222-2222-2222-2222-222222222222"]'),
      null,
      'the originating row is excluded by the new filter'
    )
    await waitFor(() => document.activeElement?.tagName === 'H2', 'focus falls back to the list heading')
    assert.equal(document.activeElement?.textContent, 'Tasks', 'the fallback focus target is the stable list heading')
  } finally {
    await restore(root)
  }
})

test('an invalid deep link focuses the not-found status instead of leaving focus on nothing', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#tasks')
  const root = createRoot(container)
  try {
    const route = 'does-not-exist-0000-0000-0000-000000000000'
    const onNavigate = () => undefined

    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work', route, onNavigate }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('No task with ID'), 'not-found message rendered')
    await waitFor(() => document.activeElement?.getAttribute('role') === 'status', 'focus moved to the not-found status')
    assert.match(document.activeElement?.textContent || '', /No task with ID/)
  } finally {
    await restore(root)
  }
})

test('a scoped task deep link renders from direct task detail when its graph fails', async () => {
  const routed = task({
    id: 'cb734c8c-c871-46a9-8262-007a988ef202',
    listId: LIST_ID,
    title: 'Workflow coordination parent'
  })
  graphRequest = () => jsonResponse({ ok: false, error: 'Graph unavailable' }, 503)
  taskGetRequest = () => jsonResponse({ ok: true, task: routed })
  releaseRequest = () => jsonResponse({ releases: [{ id: 'release-alpha', name: 'Alpha', rank: 1, state: 'active', revision: 1 }] })
  const url = `http://localhost/app?workspaceId=alpha&release=release-alpha&taskQuery=kept#tasks/${routed.id}`
  const { dom, container, restore } = setupDom(url)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work', route: routed.id }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Workflow coordination parent'), 'direct task detail rendered')
    assert.ok(container.querySelector('.task-inspector-panel'), 'the resolved task is rendered in the detail panel')
    const current = new URL(dom.window.location.href)
    assert.equal(current.searchParams.get('workspaceId'), 'alpha', 'the workspace scope is retained')
    assert.equal(current.searchParams.get('release'), 'release-alpha', 'the release scope is retained')
    assert.equal(current.searchParams.get('taskQuery'), 'kept', 'the task query is retained')
  } finally {
    graphRequest = () => jsonResponse({ graph: { tasks: [TASK_1, TASK_2, TASK_3] }, events: [] })
    taskGetRequest = () => jsonResponse({ ok: false, task: null })
    releaseRequest = () => jsonResponse({ releases: [] })
    listRequest = () => jsonResponse({ items: [{ id: LIST_ID, title: 'Alpha tasks' }] })
    await restore(root)
  }
})

test('a pending task detail request can fail, offer retry and distinguish the error from a missing task', async () => {
  const routed = task({ id: '44444444-4444-4444-4444-444444444444', title: 'Recovered task' })
  let attempts = 0
  let finishFirstAttempt: ((response: Response) => void) | undefined
  taskGetRequest = () => {
    attempts += 1
    if (attempts === 1) return new Promise((resolve) => { finishFirstAttempt = resolve })
    return jsonResponse({ ok: true, task: routed })
  }
  releaseRequest = () => jsonResponse({ releases: [{ id: 'release-alpha', name: 'Alpha', rank: 1, state: 'active', revision: 1 }] })
  const { dom, container, restore } = setupDom(`http://localhost/app?workspaceId=alpha&release=release-alpha&taskQuery=kept#tasks/${routed.id}`)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work', route: routed.id }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Loading task…'), 'pending task detail state rendered')
    assert.ok(container.querySelector('[role="status"]'), 'pending detail remains an announced loading state')
    await act(async () => {
      finishFirstAttempt?.(jsonResponse({ ok: false, error: 'Task service unavailable' }, 503))
      await Promise.resolve()
    })
    await waitFor(() => Boolean(container.querySelector('[role="alert"]')), 'recoverable network error rendered')
    assert.match(container.querySelector('[role="alert"]')?.textContent || '', /Could not load this task/)
    assert.match(container.textContent || '', /Retry/)
    const retry = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Retry')
    assert.ok(retry, 'detail error exposes Retry')
    await click(dom, retry)
    await waitFor(() => (container.textContent || '').includes('Recovered task'), 'retry resolved the task')
    assert.equal(attempts, 2, 'retry repeats the direct task request')
    const current = new URL(dom.window.location.href)
    assert.equal(current.searchParams.get('workspaceId'), 'alpha')
    assert.equal(current.searchParams.get('release'), 'release-alpha')
    assert.equal(current.searchParams.get('taskQuery'), 'kept')
  } finally {
    taskGetRequest = () => jsonResponse({ ok: false, task: null })
    releaseRequest = () => jsonResponse({ releases: [] })
    listRequest = () => jsonResponse({ items: [{ id: LIST_ID, title: 'Alpha tasks' }] })
    await restore(root)
  }
})

test('a task absent from a successful same-list graph resolves through task detail', async () => {
  const routed = task({ id: '55555555-5555-5555-5555-555555555555', title: 'Graph-missing task' })
  graphRequest = () => jsonResponse({ graph: { tasks: [TASK_1] }, events: [] })
  taskGetRequest = () => jsonResponse({ ok: true, task: routed })
  const { container, restore } = setupDom(`http://localhost/app?workspaceId=alpha#tasks/${routed.id}`)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work', route: routed.id }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Graph-missing task'), 'direct same-list task detail rendered')
    const detail = container.querySelector('.tasks-tab-detail')
    assert.ok(detail?.querySelector('.task-inspector-panel'), 'the direct result owns the detail panel')
    const detailStatus = [...(detail?.querySelectorAll('[role="status"]') || [])].map(node => node.textContent?.trim())
    assert.ok(!detailStatus.includes('Loading task…'), 'the direct detail loading state is gone')
    assert.ok(detail?.querySelector('.task-workflow-gate'), 'the independently loaded workflow section remains mounted')
    assert.ok(detailStatus.includes('Loading task workflow…'), 'a graph missing this task leaves only the nested workflow loading state')
    assert.doesNotMatch(detail?.textContent || '', /No task with ID/, 'the direct result replaces not-found state')
  } finally {
    graphRequest = () => jsonResponse({ graph: { tasks: [TASK_1, TASK_2, TASK_3] }, events: [] })
    taskGetRequest = () => jsonResponse({ ok: false, task: null })
    await restore(root)
  }
})

test('a cross-list deep link selects the task list and retains unrelated query scope', async () => {
  const routed = task({
    id: '66666666-6666-6666-6666-666666666666',
    listId: 'work::workspace-beta',
    title: 'Beta task'
  })
  listRequest = () => jsonResponse({ items: [
    { id: LIST_ID, title: 'Alpha tasks' },
    { id: 'work::workspace-beta', title: 'Beta tasks' }
  ] })
  taskGetRequest = () => jsonResponse({ ok: true, task: routed })
  releaseRequest = () => jsonResponse({ releases: [{ id: 'release-alpha', name: 'Beta release', rank: 1, state: 'active', revision: 1 }] })
  const { dom, container, restore } = setupDom(`http://localhost/app?workspaceId=alpha&release=release-alpha&taskQuery=kept#tasks/${routed.id}`)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work', route: routed.id }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Beta task'), 'cross-list task detail rendered')
    const current = new URL(dom.window.location.href)
    assert.equal(current.searchParams.get('workspaceId'), 'beta', 'workspace scope follows the resolved task list')
    assert.equal(current.searchParams.get('release'), 'release-alpha', 'release scope survives list resolution')
    assert.equal(current.searchParams.get('taskQuery'), 'kept', 'task filter survives list resolution')
  } finally {
    taskGetRequest = () => jsonResponse({ ok: false, task: null })
    releaseRequest = () => jsonResponse({ releases: [] })
    listRequest = () => jsonResponse({ items: [{ id: LIST_ID, title: 'Alpha tasks' }] })
    await restore(root)
  }
})
