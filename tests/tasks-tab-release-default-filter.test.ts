// Regression for finding 3377fc17 on task cebe4437: a fresh Tasks URL with no `release` query,
// once switched into Releases mode, selected "All" instead of the workspace's single active
// release, violating AC8 ("the active release is prominent and selected by default when
// appropriate"). This renders TasksTab against a real JSDOM document, exactly as
// tests/tasks-tab-release-hierarchy-route.test.ts does, and proves the default only applies on a
// genuinely fresh entry -- an explicit URL release, an explicit All/Backlog click, and a
// Back/Forward-restored URL selection all still win over the default.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { TasksTab } from '../web/src/TasksTab.js'
import { ReleaseUpdateInputSchema } from '../src/core/releases.js'
import { PublishReleaseScopeContext, ReleaseScopeSelect, type ReleaseScopeControl } from '../web/src/shared/releaseScopeControl.js'

function ScopedTasks(props: React.ComponentProps<typeof TasksTab>) {
  const [control, setControl] = React.useState<ReleaseScopeControl | null>(null)
  return React.createElement(PublishReleaseScopeContext.Provider, { value: setControl }, control ? React.createElement(ReleaseScopeSelect, { id: 'test-scope', control }) : null, React.createElement(TasksTab, props))
}
import type { TabId, TaskNode } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const LIST_ID = 'work::workspace-alpha'
const ACTIVE_RELEASE_ID = 'aaaaaaaa-0000-0000-0000-0000000000a1'
const PLANNED_RELEASE_ID = 'bbbbbbbb-0000-0000-0000-0000000000b1'

const RELEASES = [
  { id: ACTIVE_RELEASE_ID, name: 'Codorq 0.5.0', rank: 1, state: 'active', revision: 1 },
  { id: PLANNED_RELEASE_ID, name: 'Codorq 0.6.0', rank: 2, state: 'planned', revision: 1 }
]

function task(overrides: Partial<TaskNode> & { releaseId?: string | null } = {}): TaskNode {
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
  } as TaskNode
}

const ACTIVE_RELEASE_TASK = task({
  id: '22222222-2222-2222-2222-222222222222',
  title: 'Active release task',
  releaseId: ACTIVE_RELEASE_ID
})
const PLANNED_RELEASE_TASK = task({
  id: '33333333-3333-3333-3333-333333333333',
  title: 'Planned release task',
  releaseId: PLANNED_RELEASE_ID
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let releaseUpdateResponder: ((body: unknown) => Response) | null = null
let releaseSnapshot = RELEASES

async function mockFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input)
  if (url === '/api/releases/update' && releaseUpdateResponder) return releaseUpdateResponder(JSON.parse(String(init?.body)))
  if (url.startsWith('/api/workspaces?')) return jsonResponse({ workspaces: [] })
  if (url.startsWith('/api/tasks/lists?')) return jsonResponse({ items: [{ id: LIST_ID, title: 'Alpha tasks' }] })
  if (url.startsWith('/api/tasks/graph?')) return jsonResponse({ graph: { tasks: [ACTIVE_RELEASE_TASK, PLANNED_RELEASE_TASK] }, events: [] })
  if (url.startsWith('/api/releases?')) return jsonResponse({ releases: releaseSnapshot })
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

function selectedRailEntryLabel(container: HTMLElement): string | null {
  return container.querySelector('.release-scope-heading h3')?.textContent ?? null
}

async function enterReleasesMode(dom: JSDOM, container: HTMLElement): Promise<void> {
  const releasesButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Releases')
  if (!releasesButton) throw new Error('Releases mode switch must be present')
  await click(dom, releasesButton)
}

const onNavigate = (_tab: TabId, _route?: string) => undefined

test('a fresh Releases entry (no ?release= in the URL) defaults to the active release, not All', async () => {
  const { dom, container, restore } = setupDom('http://localhost/app?workspaceId=alpha#tasks')
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(ScopedTasks, { namespace: 'work', route: '', onNavigate }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Active release task'), 'triage list rendered')

    await enterReleasesMode(dom, container)
    await waitFor(() => Boolean(container.querySelector('.release-scope-heading h3')), 'a rail entry becomes selected')

    assert.equal(selectedRailEntryLabel(container), 'Codorq 0.5.0', 'the active release is selected by default, not All')
    const url = new URL(dom.window.location.href)
    assert.equal(url.searchParams.get('release'), ACTIVE_RELEASE_ID, 'the default is reflected in the URL too')
  } finally {
    await restore(root)
  }
})

test('an explicit ?release= in the URL wins over the active-release default', async () => {
  const { dom, container, restore } = setupDom(`http://localhost/app?workspaceId=alpha&release=${PLANNED_RELEASE_ID}#tasks`)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(ScopedTasks, { namespace: 'work', route: '', onNavigate }))
      await Promise.resolve()
    })
    // An explicit ?release= in the URL also starts releaseMode itself already true (pre-existing
    // behavior: the mode switch's own initial state reads the same URL flag), so this lands
    // directly in Releases mode showing the named release -- no click, and no Triage list, needed.
    await waitFor(() => Boolean(container.querySelector('.release-scope-heading h3')), 'a rail entry becomes selected')

    assert.equal(selectedRailEntryLabel(container), 'Codorq 0.6.0', 'the explicit URL release stays selected, not the active one')
  } finally {
    await restore(root)
  }
})

test('explicitly choosing All survives a later releases refresh instead of reverting to the active default', async () => {
  const { dom, container, restore } = setupDom('http://localhost/app?workspaceId=alpha#tasks')
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(ScopedTasks, { namespace: 'work', route: '', onNavigate }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Active release task'), 'triage list rendered')

    await enterReleasesMode(dom, container)
    await waitFor(() => selectedRailEntryLabel(container) === 'Codorq 0.5.0', 'active release selected by default first')

    const select = container.querySelector<HTMLSelectElement>('select.release-scope-select')!
    assert.ok(select, 'the shell scope selector must be present')
    await act(async () => { select.value = 'all'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    await waitFor(() => selectedRailEntryLabel(container) === 'All releases', 'All becomes the explicit selection')

    // A manual refresh re-fetches releases (the same effect the fresh-default logic runs from);
    // the explicit All choice must not be silently reverted back to the active release.
    const refreshButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim().startsWith('Refresh'))
    assert.ok(refreshButton, 'Refresh control must be present')
    await click(dom, refreshButton)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

    assert.equal(selectedRailEntryLabel(container), 'All releases', 'the explicit All choice survives a releases refresh')
  } finally {
    await restore(root)
  }
})

test('a Back/Forward-restored URL release selection is applied', async () => {
  const { dom, container, restore } = setupDom('http://localhost/app?workspaceId=alpha#tasks')
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(ScopedTasks, { namespace: 'work', route: '', onNavigate }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Active release task'), 'triage list rendered')

    await enterReleasesMode(dom, container)
    await waitFor(() => selectedRailEntryLabel(container) === 'Codorq 0.5.0', 'active release selected by default first')

    await act(async () => {
      const url = new URL(dom.window.location.href)
      url.searchParams.set('release', PLANNED_RELEASE_ID)
      dom.window.history.pushState(null, '', url.toString())
      dom.window.dispatchEvent(new dom.window.Event('popstate'))
      await Promise.resolve()
    })

    await waitFor(() => selectedRailEntryLabel(container) === 'Codorq 0.6.0', 'the Back/Forward-restored release becomes selected')
  } finally {
    await restore(root)
  }
})

// Task d8c29be5: the Triage / Releases switch is the `view` URL param. Switching adds a history
// entry, Back restores the other view, and a reload of either URL rehydrates the same view. A
// selected release opens its page with the planning controls, which the rail no longer carries.
test('the view param rehydrates Releases, switches with history, and a selected release exposes management controls', async () => {
  const { dom, container, restore } = setupDom(`http://localhost/app?workspaceId=alpha&view=releases#tasks`)
  const root = createRoot(container)
  const pressed = (label: string) => Array.from(container.querySelectorAll('.release-mode-switch button'))
    .find((button) => button.textContent?.trim() === label)?.getAttribute('aria-pressed')
  try {
    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work', route: '', onNavigate }))
      await Promise.resolve()
    })
    await waitFor(() => Boolean(container.querySelector('.release-scope-bar')), 'Releases view rehydrated from view=releases')
    assert.equal(pressed('Releases'), 'true')
    assert.match(container.querySelector('.release-scope-bar')?.textContent || '', /Codorq 0\.5\.0/)
    await click(dom, [...container.querySelectorAll('button')].find(button => button.textContent === 'Manage releases')!)
    await waitFor(() => Boolean(container.querySelector('.release-manage-list')), 'management panel opened')
    assert.ok(container.querySelector('.release-manage-controls select'), 'execution mode is in management panel')
    assert.ok(container.querySelector('[aria-label="Move Codorq 0.5.0 later"]'), 'ordering is in management panel')
    assert.equal(container.querySelector('.release-rail'), null, 'tree retains full content width')

    const entriesBefore = dom.window.history.length
    const triage = Array.from(container.querySelectorAll('.release-mode-switch button')).find((button) => button.textContent?.trim() === 'Triage')!
    await click(dom, triage)
    await waitFor(() => pressed('Triage') === 'true', 'Triage selected')
    assert.equal(new URL(dom.window.location.href).searchParams.get('view'), 'triage')
    assert.equal(dom.window.history.length, entriesBefore + 1, 'switching view adds one history entry')

    await act(async () => {
      dom.window.history.back()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    await waitFor(() => pressed('Releases') === 'true', 'Back restores the Releases view')
  } finally {
    await restore(root)
  }
})


test('confirmed release mode sends the loaded revision; conflict reloads without replaying the write', async () => {
  const updates: Array<Record<string, unknown>> = []
  releaseSnapshot = RELEASES.map(release => ({ ...release, revision: 7, executionMode: 'open' }))
  releaseUpdateResponder = body => {
    const parsed = ReleaseUpdateInputSchema.parse(body)
    updates.push(parsed)
    if (updates.length === 1) {
      releaseSnapshot = RELEASES.map(release => ({ ...release, revision: 8, executionMode: 'planning_only' }))
      return jsonResponse({ error: { code: 'RELEASE_REVISION_CONFLICT', message: 'Release changed' } }, 409)
    }
    releaseSnapshot = RELEASES.map(release => ({ ...release, revision: 9, executionMode: parsed.executionMode }))
    return jsonResponse({ ok: true })
  }
  const { dom, container, restore } = setupDom(`http://localhost/app?workspaceId=alpha&release=${ACTIVE_RELEASE_ID}&view=releases#tasks`)
  const root = createRoot(container)
  const modeSelect = () => container.querySelector<HTMLSelectElement>('.release-manage-controls select')!
  const choose = (mode: string) => act(async () => {
    modeSelect().value = mode
    modeSelect().dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  const answer = (label: string) => click(dom, [...container.querySelectorAll('[role="alertdialog"] button')].find(button => button.textContent === label)!)
  try {
    await act(async () => { root.render(React.createElement(TasksTab, { namespace: 'work', route: '', onNavigate })); await Promise.resolve() })
    await waitFor(() => Boolean(container.querySelector('.release-scope-bar')), 'release scope loaded')
    await click(dom, [...container.querySelectorAll('button')].find(button => button.textContent === 'Manage releases')!)
    await waitFor(() => Boolean(modeSelect()), 'release mode control')
    await choose('selective')
    await answer('Cancel')
    assert.equal(updates.length, 0)
    await choose('selective')
    await answer('Change mode')
    await waitFor(() => modeSelect()?.value === 'planning_only', 'fresh conflicting release loaded')
    assert.equal(updates.length, 1, 'a conflicting write is never retried automatically')
    assert.equal(updates[0].expectedRevision, 7)
    assert.match(container.querySelector('[role="alert"]')?.textContent || '', /review the current mode before retrying/)
    await choose('selective')
    await answer('Change mode')
    await waitFor(() => modeSelect()?.value === 'selective', 'confirmed retry succeeded')
    assert.equal(updates.length, 2)
    assert.equal(updates[1].expectedRevision, 8, 'the next confirmation uses the refreshed revision')
    assert.equal(container.querySelector('[role="alert"]'), null)
  } finally {
    await restore(root)
    releaseUpdateResponder = null
    releaseSnapshot = RELEASES
  }
})
