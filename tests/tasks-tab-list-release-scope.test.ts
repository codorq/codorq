// Regression for task 6a3e3170: the Tasks List view filtered its rows by the release scope but
// only the Releases view published the shared release selector, so an incoming
// ?release=<id>&view=triage URL showed a silently narrowed list with no visible or editable scope.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { TasksTab } from '../web/src/TasksTab.js'
import { PublishReleaseScopeContext, ReleaseScopeSelect, type ReleaseScopeControl } from '../web/src/shared/releaseScopeControl.js'
import type { TabId, TaskNode } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

function ScopedTasks(props: React.ComponentProps<typeof TasksTab>) {
  const [control, setControl] = React.useState<ReleaseScopeControl | null>(null)
  return React.createElement(PublishReleaseScopeContext.Provider, { value: setControl }, control ? React.createElement(ReleaseScopeSelect, { id: 'test-scope', control }) : null, React.createElement(TasksTab, props))
}

const LIST_ID = 'work::workspace-alpha'
const ACTIVE_RELEASE_ID = 'aaaaaaaa-0000-0000-0000-0000000000a1'
const PLANNED_RELEASE_ID = 'bbbbbbbb-0000-0000-0000-0000000000b1'
const RELEASES = [
  { id: ACTIVE_RELEASE_ID, name: 'Codorq 0.5.0', rank: 1, state: 'active', revision: 1 },
  { id: PLANNED_RELEASE_ID, name: 'Codorq 0.6.0', rank: 2, state: 'planned', revision: 1 }
]

function task(overrides: Partial<TaskNode> & { releaseId?: string | null }): TaskNode {
  return {
    listId: LIST_ID,
    status: 'ready',
    priority: 2,
    complexity: 1,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    dependsOn: [],
    blockedBy: [],
    isReady: true,
    ...overrides
  } as TaskNode
}

const TASKS = [
  task({ id: '22222222-2222-2222-2222-222222222222', title: 'Active release task', releaseId: ACTIVE_RELEASE_ID }),
  task({ id: '33333333-3333-3333-3333-333333333333', title: 'Planned release task', releaseId: PLANNED_RELEASE_ID }),
  task({ id: '44444444-4444-4444-4444-444444444444', title: 'Backlog task', releaseId: null })
]

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let releasesFail = false

async function mockFetch(input: string | URL | Request): Promise<Response> {
  const url = String(input)
  if (url.startsWith('/api/workspaces?')) return jsonResponse({ workspaces: [] })
  if (url.startsWith('/api/tasks/lists?')) return jsonResponse({ items: [{ id: LIST_ID, title: 'Alpha tasks' }] })
  if (url.startsWith('/api/tasks/graph?')) return jsonResponse({ graph: { tasks: TASKS }, events: [] })
  if (url.startsWith('/api/releases?')) {
    return releasesFail
      ? jsonResponse({ error: { code: 'RELEASES_UNAVAILABLE', message: 'Release service down' } }, 500)
      : jsonResponse({ releases: RELEASES })
  }
  if (url.startsWith('/api/reviews/findings?')) return jsonResponse({ ok: true, findings: [] })
  if (url.startsWith('/api/qa/results?')) return jsonResponse({ ok: true, results: [] })
  if (url.startsWith('/api/tasks/events?')) return jsonResponse({ ok: true, items: [] })
  if (url.startsWith('/api/tasks/timeline?')) return jsonResponse({ ok: true, timeline: null })
  if (url.startsWith('/api/tasks/resolve?')) return jsonResponse({ ok: true, namespace: 'work', candidates: [] })
  throw new Error(`Unexpected request: ${url}`)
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
  const root = createRoot(container)
  const restore = async () => {
    await act(async () => root.unmount())
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
  return { dom, container, root, restore }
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

const onNavigate = (_tab: TabId, _route?: string) => undefined
const TITLES = ['Active release task', 'Planned release task', 'Backlog task']

function scopeSelect(container: HTMLElement): HTMLSelectElement | null {
  return container.querySelector<HTMLSelectElement>('select.release-scope-select')
}
function pressedView(container: HTMLElement): string | undefined {
  return [...container.querySelectorAll('.release-mode-switch button')]
    .find((button) => button.getAttribute('aria-pressed') === 'true')?.textContent?.trim()
}
function shownTitles(container: HTMLElement): string[] {
  const text = container.textContent || ''
  return TITLES.filter((title) => text.includes(title))
}
async function choose(dom: JSDOM, container: HTMLElement, value: string): Promise<void> {
  const select = scopeSelect(container)!
  await act(async () => {
    select.value = value
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
}
async function historyStep(dom: JSDOM, direction: 'back' | 'forward'): Promise<void> {
  await act(async () => {
    dom.window.history[direction]()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}

test('the List view shows the incoming release scope in the shared selector, and every choice and history step keeps rows, selector and URL in agreement', async () => {
  const { dom, container, root, restore } = setupDom(`http://localhost/app?workspaceId=alpha&release=${PLANNED_RELEASE_ID}&view=triage#tasks`)
  const releaseParam = () => new URL(dom.window.location.href).searchParams.get('release')
  try {
    await act(async () => {
      root.render(React.createElement(ScopedTasks, { namespace: 'work', route: '', onNavigate }))
      await Promise.resolve()
    })
    await waitFor(() => shownTitles(container).length > 0 && scopeSelect(container)?.disabled === false, 'scoped List with a loaded selector')
    assert.equal(pressedView(container), 'Triage', 'view=triage stays in the List view')
    assert.equal(container.querySelectorAll('select.release-scope-select').length, 1, 'exactly one release selector')
    assert.equal(scopeSelect(container)!.value, PLANNED_RELEASE_ID, 'the incoming named release is visible as the selected scope')
    assert.deepEqual(shownTitles(container), ['Planned release task'], 'rows match the visible scope')
    assert.equal(releaseParam(), PLANNED_RELEASE_ID)

    await choose(dom, container, 'all')
    await waitFor(() => shownTitles(container).length === 3, 'All releases shows every task')
    assert.equal(releaseParam(), 'all')

    await choose(dom, container, 'backlog')
    await waitFor(() => shownTitles(container).join() === 'Backlog task', 'Backlog shows only unassigned-release work')
    assert.equal(releaseParam(), 'backlog')

    await choose(dom, container, ACTIVE_RELEASE_ID)
    await waitFor(() => shownTitles(container).join() === 'Active release task', 'a named release shows only its work')
    assert.equal(releaseParam(), ACTIVE_RELEASE_ID)
    assert.equal(pressedView(container), 'Triage', 'changing scope does not leave the List view')

    const releasesButton = [...container.querySelectorAll('.release-mode-switch button')].find((button) => button.textContent?.trim() === 'Releases')!
    await act(async () => { releasesButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await waitFor(() => pressedView(container) === 'Releases', 'switched to Releases')
    assert.equal(scopeSelect(container)!.value, ACTIVE_RELEASE_ID, 'the same scope carries into Releases')

    await historyStep(dom, 'back')
    await waitFor(() => pressedView(container) === 'Triage', 'Back returns to the List view')
    assert.equal(scopeSelect(container)!.value, ACTIVE_RELEASE_ID)
    assert.deepEqual(shownTitles(container), ['Active release task'])

    await historyStep(dom, 'back')
    await waitFor(() => scopeSelect(container)!.value === 'backlog', 'Back restores the previous scope')
    assert.deepEqual(shownTitles(container), ['Backlog task'], 'rows follow the restored scope, no stale hidden filter')
    assert.equal(pressedView(container), 'Triage')

    await historyStep(dom, 'forward')
    await waitFor(() => scopeSelect(container)!.value === ACTIVE_RELEASE_ID, 'Forward restores the later scope')
    assert.deepEqual(shownTitles(container), ['Active release task'])
  } finally {
    await restore()
  }
})

test('a failed release read keeps the List scope explicit instead of silently broadening to all tasks', async () => {
  releasesFail = true
  const { container, root, restore } = setupDom(`http://localhost/app?workspaceId=alpha&release=${PLANNED_RELEASE_ID}&view=triage#tasks`)
  try {
    await act(async () => {
      root.render(React.createElement(ScopedTasks, { namespace: 'work', route: '', onNavigate }))
      await Promise.resolve()
    })
    await waitFor(() => shownTitles(container).length > 0 && scopeSelect(container)?.selectedOptions[0]?.textContent === 'Releases unavailable', 'failed release read shown in the selector')
    const select = scopeSelect(container)!
    assert.equal(select.disabled, true, 'the scope cannot be changed against unknown releases')
    assert.equal(select.value, PLANNED_RELEASE_ID, 'the selected scope is not replaced by All releases')
    assert.deepEqual(shownTitles(container), ['Planned release task'], 'rows stay scoped to the incoming release')
  } finally {
    releasesFail = false
    await restore()
  }
})
