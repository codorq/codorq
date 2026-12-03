// Regression for finding 2896d6eb on task cebe4437: the Release Hierarchy's click-to-detail wiring
// was reviewed against an obsolete tip of the full-width/stable-route work (d733fe65) and did not
// compose with its actual permanent-split-free architecture. This renders TasksTab in Releases mode
// against a real JSDOM document, exactly as tests/tasks-tab-detail-navigation.test.ts does for the
// Triage board, and proves a hierarchy title click opens the same #tasks/<taskId> route and Back
// restores the full-width Releases view with mode and root selection intact.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { TasksTab } from '../web/src/TasksTab.js'
import type { TabId, TaskNode } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const LIST_ID = 'work::workspace-alpha'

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

const SUMMARY_TASK = task({
  id: '11111111-1111-1111-1111-111111111111',
  title: 'Epic root',
  metadata: { isSummaryTask: true }
})
const CHILD_TASK = task({
  id: '22222222-2222-2222-2222-222222222222',
  title: 'Child task',
  metadata: { summaryTaskId: SUMMARY_TASK.id }
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let graphTasks = [SUMMARY_TASK, CHILD_TASK]

async function mockFetch(input: string | URL | Request): Promise<Response> {
  const url = String(input)
  if (url.startsWith('/api/workspaces?')) return jsonResponse({ workspaces: [] })
  if (url.startsWith('/api/tasks/lists?')) return jsonResponse({ items: [{ id: LIST_ID, title: 'Alpha tasks' }] })
  if (url.startsWith('/api/tasks/graph?')) return jsonResponse({ graph: { tasks: graphTasks }, events: [] })
  if (url.startsWith('/api/releases?')) return jsonResponse({ releases: [] })
  if (url.startsWith('/api/reviews/findings?')) return jsonResponse({ ok: true, findings: [] })
  if (url.startsWith('/api/qa/results?')) return jsonResponse({ ok: true, results: [] })
  if (url.startsWith('/api/tasks/events?')) return jsonResponse({ ok: true, items: [] })
  if (url.startsWith('/api/tasks/timeline?')) return jsonResponse({ ok: true, timeline: null })
  if (url.startsWith('/api/tasks/resolve?')) return jsonResponse({ ok: true, namespace: 'work', candidates: [] })
  throw new Error(`Unexpected request: ${url}`)
}

// App.tsx's routeFromHash(): the sub-route TasksTab receives has the tab segment already stripped.
function stripTabPrefix(route: string): string {
  return route.split('/').slice(1).join('/')
}

class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

function setupDom(initialUrl: string) {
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
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
  return { dom, container, restore }
}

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
    element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
}

test('a Release Hierarchy title click opens the stable task route, and Back restores the full-width Releases view with mode and selection intact', async () => {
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
    await waitFor(() => (container.textContent || '').includes('Epic root'), 'triage list rendered')

    const releasesButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Releases')
    assert.ok(releasesButton, 'Releases mode switch must be present')
    await click(dom, releasesButton)
    await waitFor(() => Boolean(container.querySelector('.release-hierarchy')), 'release hierarchy rendered')

    const rootCheckbox = container.querySelector<HTMLInputElement>('[aria-label^="Select Epic root"]')
    assert.ok(rootCheckbox, 'root checkbox must be present')
    await click(dom, rootCheckbox)
    assert.equal(rootCheckbox.checked, true, 'root selection registers before navigating away')

    const childRow = container.querySelector<HTMLElement>('[data-task-id="22222222-2222-2222-2222-222222222222"]')
    assert.ok(childRow, 'hierarchy row for the child task must be present')
    const childTitleButton = childRow.querySelector('button.release-hierarchy-title')
    assert.ok(childTitleButton, 'child row title must be a clickable button, not inert text')
    await click(dom, childTitleButton)

    assert.equal(route, '22222222-2222-2222-2222-222222222222', 'clicking the hierarchy title navigates to the stable #tasks/<taskId> route')
    await renderRoute()
    await waitFor(() => document.activeElement?.tagName === 'H3', 'focus moved to the detail heading')
    assert.equal(document.activeElement?.textContent, 'Child task', 'detail heading names the opened task')

    const backLink = Array.from(container.querySelectorAll('a')).find((b) => b.textContent?.trim() === '← Tasks')
    assert.ok(backLink, 'breadcrumb back link must be present')
    await click(dom, backLink)
    await renderRoute()
    await waitFor(() => Boolean(container.querySelector('.release-hierarchy')), 'release hierarchy re-rendered after Back')

    const restoredReleasesButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Releases')
    assert.equal(restoredReleasesButton?.getAttribute('aria-pressed'), 'true', 'Releases mode stays active across the round trip')

    const restoredCheckbox = container.querySelector<HTMLInputElement>('[aria-label^="Select Epic root"]')
    assert.ok(restoredCheckbox, 'root checkbox must be present again after Back')
    assert.equal(restoredCheckbox.checked, true, 'root selection survives the detail round trip')
  } finally {
    await restore(root)
  }
})


test('Back from a directly opened task reveals and focuses its row beyond the initial release page', async () => {
  const deepId = 'late-child'
  graphTasks = [SUMMARY_TASK, ...Array.from({ length: 12 }, (_, index) => task({
    id: index === 11 ? deepId : `child-${index}`,
    title: `Child ${index}`,
    metadata: { summaryTaskId: SUMMARY_TASK.id }
  }))]
  const { dom, container, restore } = setupDom(`http://localhost/app?workspaceId=alpha&view=releases#tasks/${deepId}`)
  const root = createRoot(container)
  let route = deepId
  const onNavigate = (_tab: TabId, nextRoute?: string) => { route = stripTabPrefix(nextRoute || 'tasks') }
  const render = () => act(async () => {
    root.render(React.createElement(TasksTab, { namespace: 'work', route, onNavigate }))
    await Promise.resolve()
  })
  try {
    await render()
    await waitFor(() => Boolean(container.querySelector('.task-inspector-title')), 'direct task detail rendered')
    const back = [...container.querySelectorAll('a')].find(link => link.textContent?.trim() === '← Tasks')!
    assert.ok(back)
    await click(dom, back)
    await render()
    await waitFor(() => Boolean(container.querySelector(`[data-task-id="${deepId}"]`)), 'late row revealed on return')
    await waitFor(() => document.activeElement === container.querySelector(`[data-task-id="${deepId}"] .release-hierarchy-title`), 'late row focused')
  } finally {
    await restore(root)
    graphTasks = [SUMMARY_TASK, CHILD_TASK]
  }
})
