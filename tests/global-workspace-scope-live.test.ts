// Behavioral regression for review findings 46bd9526 and 0d608b7d on task 4bcd579d: source-pattern
// tests cannot observe whether a tab actually reacts to the global scope picker changing after
// mount, or whether an unknown deep-linked taskId is silently replaced instead of showing the
// required not-found panel. This file renders ReviewTab, TasksTab and ChannelsTab with
// react-dom/client against a JSDOM document and a mocked fetch, exactly as a browser would drive
// them, and drives the global picker's own mechanism (writeWorkspaceIdToUrl's synthetic
// 'codorq:workspace-scope-changed' event, which subscribeToWorkspaceScope listens for).
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { JSDOM } from 'jsdom'
import { ReviewTab } from '../web/src/ReviewTab.js'
import { TasksTab } from '../web/src/TasksTab.js'
import { ChannelsTab } from '../web/src/ChannelsTab.js'
import type { ConfigResponse, TaskNode } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

function task(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    listId: 'work::workspace-alpha',
    title: 'Task',
    status: 'ready_for_review',
    priority: 2,
    complexity: 1,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    dependsOn: [],
    blockedBy: [],
    isReady: false,
    ...overrides
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

// ChannelsTab's useLiveEvents opens a real EventSource; this test never needs it to actually
// deliver events, just to not throw during mount/unmount.
class FakeEventSource {
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}

async function setupDom(initialUrl: string, fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: initialUrl })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'fetch', 'ResizeObserver', 'EventSource', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    fetch: { configurable: true, writable: true, value: fetchImpl },
    ResizeObserver: { configurable: true, writable: true, value: FakeResizeObserver },
    EventSource: { configurable: true, writable: true, value: FakeEventSource },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const container = dom.window.document.getElementById('root')!
  // Load the renderer only after its first DOM globals exist (React input-event feature detection).
  const { createRoot } = await import('react-dom/client')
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

// Reproduces writeWorkspaceIdToUrl's effect on a *different* mounted component: a URL change plus
// the synthetic scope-changed event subscribeToWorkspaceScope listens for.
function setGlobalScope(dom: JSDOM, workspaceId: string): void {
  const url = new URL(dom.window.location.href)
  if (workspaceId) url.searchParams.set('workspaceId', workspaceId)
  else url.searchParams.delete('workspaceId')
  dom.window.history.pushState(null, '', url.toString())
  dom.window.dispatchEvent(new dom.window.Event('codorq:workspace-scope-changed'))
}

test('ReviewTab reacts to the global picker (workspace -> All) and keeps its dataset aligned with the scope', async () => {
  const taskAlpha = task({ id: 'aaaaaaaa-0000-0000-0000-000000000001', title: 'Alpha review task' })
  const taskBeta = task({ id: 'bbbbbbbb-0000-0000-0000-000000000002', title: 'Beta review task', listId: 'work::workspace-beta' })
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (url.startsWith('/api/repositories/review')) {
      return jsonResponse({
        repositories: [{
          path: '/repo',
          workspaces: [
            { id: 'alpha', title: 'Alpha', status: 'active', graph: { tasks: [taskAlpha] } },
            { id: 'beta', title: 'Beta', status: 'active', graph: { tasks: [taskBeta] } }
          ]
        }]
      })
    }
    if (url.startsWith('/api/reviews/findings')) return jsonResponse({ ok: true, findings: [] })
    if (url.startsWith('/api/qa/results')) return jsonResponse({ ok: true, results: [] })
    if (url.startsWith('/api/tasks/events')) return jsonResponse({ ok: true, items: [] })
    if (url.startsWith('/api/tasks/timeline')) return jsonResponse({ ok: true, timeline: null })
    throw new Error(`Unexpected request: ${url}`)
  }

  const { dom, container, root, restore } = await setupDom('http://localhost/app?workspaceId=alpha#review', fetchImpl)
  try {
    await act(async () => {
      root.render(React.createElement(ReviewTab, { namespace: 'work' }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Alpha review task'), 'alpha task rendered')

    // The header switcher is the one workspace label (task 1926fe68); the tab repeats no chip.
    assert.equal(container.querySelector('.workspace-scope-chip'), null)
    assert.doesNotMatch(container.textContent || '', /Beta review task/, 'a workspace scope excludes the other workspace\'s tasks')
    // Other controls in the task detail are selects too (the release execution policy); only a
    // select that offers the workspaces themselves would be a leftover local scope picker.
    const workspacePickers = [...container.querySelectorAll('select')].filter((select) =>
      [...select.options].some((option) => option.value === 'alpha' || option.value === 'beta')
    )
    assert.equal(workspacePickers.length, 0, 'no interactive workspace <select> remains')

    await act(async () => {
      setGlobalScope(dom, '')
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Beta review task'), 'scope cleared to All shows every workspace')

    assert.match(container.textContent || '', /Alpha review task/, 'All scope shows both workspaces\' tasks')
  } finally {
    await restore()
  }
})

test('ReviewTab: an unknown deep-linked taskId shows a not-found panel with a back action, and the URL stays put until Back is used', async () => {
  const taskAlpha = task({ id: 'aaaaaaaa-0000-0000-0000-000000000001', title: 'Alpha review task' })
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (url.startsWith('/api/repositories/review')) {
      return jsonResponse({
        repositories: [{
          path: '/repo',
          workspaces: [{ id: 'alpha', title: 'Alpha', status: 'active', graph: { tasks: [taskAlpha] } }]
        }]
      })
    }
    if (url.startsWith('/api/reviews/findings')) return jsonResponse({ ok: true, findings: [] })
    if (url.startsWith('/api/qa/results')) return jsonResponse({ ok: true, results: [] })
    if (url.startsWith('/api/tasks/events')) return jsonResponse({ ok: true, items: [] })
    if (url.startsWith('/api/tasks/timeline')) return jsonResponse({ ok: true, timeline: null })
    throw new Error(`Unexpected request: ${url}`)
  }

  const unknownId = 'does-not-exist-0000-0000-0000-000000000000'
  const { dom, container, root, restore } = await setupDom(`http://localhost/app?taskId=${unknownId}#review`, fetchImpl)
  try {
    await act(async () => {
      root.render(React.createElement(ReviewTab, { namespace: 'work' }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('No task with ID'), 'not-found panel rendered')

    const inspector = container.querySelector('.review-qa-inspector')
    assert.ok(inspector, 'inspector section must render')
    assert.doesNotMatch(
      inspector.textContent || '',
      /Alpha review task/,
      'the not-found panel replaces the inspector\'s own content, not just adds to it (the queue list on the left legitimately still shows other tasks)'
    )
    assert.equal(
      new URL(dom.window.location.href).searchParams.get('taskId'),
      unknownId,
      'the unknown id is never silently swapped out of the URL for another task'
    )

    const backButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Back to queue')
    assert.ok(backButton, 'a back action must be present')
    await act(async () => {
      backButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Alpha review task'), 'Back returns to the queue')
    // Clearing selection re-triggers the tab's existing "no task requested, default to the first
    // queue item" convenience -- so the URL now names that real task, never the stale unknown one.
    assert.equal(
      new URL(dom.window.location.href).searchParams.get('taskId'),
      taskAlpha.id,
      'Back clears the stale unknown taskId and lands on a real queue task, not on the URL staying stuck at the unknown id'
    )
  } finally {
    await restore()
  }
})

test('TasksTab reacts to the global picker without a selector or scope chip of its own', async () => {
  const taskAlpha = task({ id: 'aaaaaaaa-0000-0000-0000-000000000001', title: 'Alpha task', listId: 'work::workspace-alpha' })
  const taskBeta = task({ id: 'bbbbbbbb-0000-0000-0000-000000000002', title: 'Beta task', listId: 'work::workspace-beta' })
  let listFetchCount = 0
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (url.startsWith('/api/workspaces?')) return jsonResponse({ workspaces: [] })
    if (url.startsWith('/api/tasks/lists?')) {
      listFetchCount++
      return jsonResponse({ items: [{ id: 'work::workspace-alpha', title: 'Alpha tasks' }, { id: 'work::workspace-beta', title: 'Beta tasks' }] })
    }
    if (url.startsWith('/api/tasks/graph?listId=work%3A%3Aworkspace-alpha') || url.includes('listId=work%3A%3Aworkspace-alpha')) {
      return jsonResponse({ graph: { tasks: [taskAlpha] }, events: [] })
    }
    if (url.startsWith('/api/tasks/graph?') || url.includes('listId=work%3A%3Aworkspace-beta')) {
      return jsonResponse({ graph: { tasks: [taskBeta] }, events: [] })
    }
    if (url.startsWith('/api/releases?')) return jsonResponse({ releases: [] })
    throw new Error(`Unexpected request: ${url}`)
  }

  const { dom, container, root, restore } = await setupDom('http://localhost/app?workspaceId=alpha#tasks', fetchImpl)
  try {
    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work' }))
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Alpha task'), 'alpha list rendered')
    assert.equal(container.querySelector('.workspace-scope-chip'), null, 'the header switcher is the one workspace label')

    await act(async () => {
      setGlobalScope(dom, 'beta')
      await Promise.resolve()
    })
    await waitFor(() => (container.textContent || '').includes('Beta task'), 'scope change to beta switches the list')
    assert.doesNotMatch(container.textContent || '', /Alpha task/, 'the previous scope\'s tasks are no longer shown')

    // Finding 250990cc: clearing the picker back to All used to return early and leave the previous
    // workspace's list and graph in place, contradicting the URL.
    await act(async () => {
      setGlobalScope(dom, '')
      await Promise.resolve()
    })
    await waitFor(
      () => /Select a workspace above to view its tasks/.test(container.textContent || ''),
      'the cleared scope reaches the tab'
    )
    assert.doesNotMatch(container.textContent || '', /Beta task/, 'the prior workspace\'s tasks are no longer shown once cleared to All')
    assert.doesNotMatch(container.textContent || '', /Alpha task/, 'no other workspace\'s tasks leak in once cleared to All')
    assert.match(
      container.textContent || '',
      /Select a workspace above to view its tasks/,
      'an honest not-selected state renders instead of a stale board or an eternal loading message'
    )

    // A relist (auto-refresh, or a manual Refresh click) must not silently reclaim the first
    // workspace once the picker has been explicitly cleared to All.
    const refreshButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Refresh')
    assert.ok(refreshButton, 'Refresh control must be present')
    const fetchCountBeforeRefresh = listFetchCount
    await act(async () => {
      refreshButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    await waitFor(() => listFetchCount > fetchCountBeforeRefresh, 'manual refresh re-fetches the list of lists')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    assert.match(
      container.textContent || '',
      /Select a workspace above to view its tasks/,
      'the All scope survives a refresh instead of silently reclaiming the first workspace'
    )
    assert.doesNotMatch(container.textContent || '', /Alpha task/, 'refresh must not silently re-select a workspace')
    assert.doesNotMatch(container.textContent || '', /Beta task/, 'refresh must not silently re-select a workspace')
  } finally {
    await restore()
  }
})

test('TasksTab mounted with no workspace parameter at all stays at All instead of defaulting to the first workspace', async () => {
  const taskAlpha = task({ id: 'aaaaaaaa-0000-0000-0000-000000000001', title: 'Alpha task', listId: 'work::workspace-alpha' })
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (url.startsWith('/api/workspaces?')) return jsonResponse({ workspaces: [] })
    if (url.startsWith('/api/tasks/lists?')) {
      return jsonResponse({ items: [{ id: 'work::workspace-alpha', title: 'Alpha tasks' }] })
    }
    if (url.startsWith('/api/tasks/graph?')) return jsonResponse({ graph: { tasks: [taskAlpha] }, events: [] })
    if (url.startsWith('/api/releases?')) return jsonResponse({ releases: [] })
    throw new Error(`Unexpected request: ${url}`)
  }

  const { container, root, restore } = await setupDom('http://localhost/app#tasks', fetchImpl)
  try {
    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work' }))
      await Promise.resolve()
    })
    await waitFor(
      () => /Select a workspace above to view its tasks/.test(container.textContent || ''),
      'the tab starts at All with no workspace parameter'
    )
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    assert.match(
      container.textContent || '',
      /Select a workspace above to view its tasks/,
      'an unscoped initial mount shows the honest All state, not the first workspace picked for it'
    )
    assert.doesNotMatch(container.textContent || '', /Alpha task/, 'no workspace is silently defaulted to on mount')
  } finally {
    await restore()
  }
})

test('ChannelsTab derives its workspace scope from the global picker, not the first topic returned by the API', async () => {
  const config = { channel: { socketPath: '/tmp/x.sock', historyDir: '/tmp/hist', presenceTtlMs: 60000 } } as unknown as ConfigResponse
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (url.startsWith('/api/channels/status')) return jsonResponse({})
    if (url.startsWith('/api/channels/topics')) {
      // The first topic names a DIFFERENT workspace than the global scope -- the old code took
      // this as workspaceId, which is exactly the defect finding 46bd9526 reported.
      return jsonResponse({ topics: [{ topic: 'workspace/other-ws/human', totalMessages: 1, lastTimestamp: '2026-09-01T00:00:00.000Z' }] })
    }
    if (url.startsWith('/api/workspaces/agents')) return jsonResponse({ agents: [] })
    if (url.startsWith('/api/channels/history')) {
      return jsonResponse({
        items: [
          { topic: 'workspace/scoped-ws/human', sender: 'lead', message: 'Scoped operator note', timestamp: '2026-09-01T00:00:02.000Z' },
          { topic: 'workspace/other-ws/human', sender: 'lead', message: 'Other operator note', timestamp: '2026-09-01T00:00:01.000Z' }
        ]
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  }

  const { container, root, restore } = await setupDom('http://localhost/app?workspaceId=scoped-ws#channels', fetchImpl)
  try {
    await act(async () => {
      root.render(React.createElement(ChannelsTab, { namespace: 'work', config }))
      await Promise.resolve()
      await Promise.resolve()
    })
    // The inbox is where the scope is observable: a workspace's human topic counts only for the
    // globally selected workspace, never for the unrelated first topic.
    await waitFor(() => (container.textContent || '').includes('Scoped operator note'), 'scoped inbox message renders')
    assert.doesNotMatch(container.textContent || '', /Other operator note/, 'the first-topic workspace must not become the scope')
    assert.equal(container.querySelector('.workspace-scope-chip'), null)
  } finally {
    await restore()
  }
})


test('Messages identifies duplicate agent names and preserves exact target through refresh and removal', async () => {
  const config = { channel: { socketPath: '/tmp/x.sock', historyDir: '/tmp/hist', presenceTtlMs: 60000 } } as unknown as ConfigResponse
  const first = { id: 'agent-one', displayName: 'Same name', workspaceId: 'alpha', workspaceTitle: 'Alpha', status: 'active', roles: ['dev'] }
  const second = { id: 'agent-two', displayName: 'Same name', workspaceId: 'beta', workspaceTitle: 'Beta', status: 'idle', roles: ['dev'] }
  let agents = [first, second]
  const posts: Array<Record<string, unknown>> = []
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url.startsWith('/api/channels/status')) return jsonResponse({})
    if (url.startsWith('/api/channels/topics')) return jsonResponse({ topics: [{ topic: 'workspace/alpha/team', totalMessages: 0, lastTimestamp: '' }] })
    if (url.startsWith('/api/workspaces/agents')) return jsonResponse({ agents })
    if (url.startsWith('/api/channels/history')) return jsonResponse({ items: [] })
    if (url === '/api/channels/post') { posts.push(JSON.parse(String(init?.body))); return jsonResponse({ ok: true }) }
    throw new Error(`Unexpected request: ${url}`)
  }
  const { dom, container, root, restore } = await setupDom('http://localhost/app?workspaceId=alpha#messages', fetchImpl)
  const click = async (element: Element) => act(async () => { element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  const change = async (select: HTMLSelectElement, value: string) => act(async () => {
    select.value = value
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  try {
    await act(async () => { root.render(React.createElement(ChannelsTab, { namespace: 'work', config })); await new Promise(resolve => setTimeout(resolve, 20)) })
    await click([...container.querySelectorAll('button')].find(button => button.textContent === 'Agents')!)
    const rows = [...container.querySelectorAll<HTMLElement>('.channel-list-pane [role=button]')]
    assert.equal(rows.length, 2)
    assert.match(rows[0].textContent || '', /ID agent-one.*workspace Alpha \(alpha\).*registry active/)
    assert.match(rows[1].textContent || '', /ID agent-two.*workspace Beta \(beta\).*registry idle/)
    await click(rows[1])
    assert.match(container.querySelector('.channel-thread-pane')?.textContent || '', /ID agent-two.*workspace Beta/)
    agents = [second, first]
    await click(container.querySelector('button[title="Refresh"]')!)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    assert.match(container.querySelector('.channel-thread-pane')?.textContent || '', /ID agent-two/)
    agents = [first]
    await click(container.querySelector('button[title="Refresh"]')!)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    assert.match(container.querySelector('.channel-thread-pane')?.textContent || '', /Unavailable agent ID agent-two/)
    assert.ok(container.querySelector<HTMLButtonElement>('.channel-compose button')?.disabled)

    agents = [first, second]
    await click(container.querySelector('button[title="Refresh"]')!)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    await click([...container.querySelectorAll('button')].find(button => button.textContent === 'Transport config')!)
    const selects = container.querySelectorAll<HTMLSelectElement>('select')
    await change(selects[0], 'workspace/alpha/team')
    await change(selects[1], 'agent')
    const target = container.querySelectorAll<HTMLSelectElement>('select')[2]
    assert.match(target.options[1].textContent || '', /agent-one.*Alpha/)
    assert.match(target.options[2].textContent || '', /agent-two.*Beta/)
    await change(target, 'agent-two')
    assert.match(container.textContent || '', /Selected recipient: Same name.*agent-two.*Beta/)
    agents = [second, first]
    await click(container.querySelector('button[title="Refresh"]')!)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    assert.equal(container.querySelectorAll<HTMLSelectElement>('select')[2].value, 'agent-two')
    const textarea = container.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'fixture message')
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    const send = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Send')!
    await waitFor(() => !send.disabled, 'controlled message enables Send')
    await click(send)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    await waitFor(() => posts.length === 1, 'exactly one message POST')
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].audience, [{ type: 'agent', agentId: 'agent-two' }])
    assert.equal(posts[0].topic, 'workspace/alpha/team')
    agents = [first]
    await click(container.querySelector('button[title="Refresh"]')!)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    assert.match(container.textContent || '', /Selected agent ID agent-two is unavailable/)
    assert.equal(container.querySelectorAll<HTMLSelectElement>('select')[2].value, 'agent-two')
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'another fixture message')
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.ok(send.disabled)
    assert.equal(posts.length, 1)
  } finally { await restore() }
})
