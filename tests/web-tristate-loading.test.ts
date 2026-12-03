import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { clearAllResources } from '../web/src/lib/resource-cache.js'
import { ToastProvider } from '../web/src/useToast.js'
import { CockpitTab } from '../web/src/CockpitTab.js'
import { AgentsTab } from '../web/src/AgentsTab.js'
import { MemoryTab } from '../web/src/MemoryTab.js'
import { ReviewTab } from '../web/src/ReviewTab.js'
import { AdminTab } from '../web/src/AdminTab.js'
import { ChannelsTab } from '../web/src/ChannelsTab.js'
import type { ConfigResponse } from '../web/src/types.js'
import { TasksTab } from '../web/src/TasksTab.js'
import { AgentInspectorPanel } from '../web/src/cockpit/inspector/AgentInspectorPanel.js'
import { QaResultInspectorPanel } from '../web/src/cockpit/inspector/QaResultInspectorPanel.js'
import { ReviewFindingInspectorPanel } from '../web/src/cockpit/inspector/ReviewFindingInspectorPanel.js'
import { TaskInspectorPanel } from '../web/src/cockpit/inspector/TaskInspectorPanel.js'

class TestEventSource {
  onopen: ((event: Event) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null

  addEventListener() {}
  removeEventListener() {}
  close() {}
}

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const pendingFetchRejects = new Set<(error: Error) => void>()

function pendingFetch(): typeof fetch {
  return ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    // The request must remain pending until the loading snapshot. A short timeout races React's
    // initial render on a busy CI runner and turns this into an error-state test instead.
    const rejectPending = (error: Error) => {
      pendingFetchRejects.delete(rejectPending)
      reject(error)
    }
    if (init?.signal?.aborted) {
      rejectPending(new DOMException('aborted', 'AbortError'))
      return
    }
    pendingFetchRejects.add(rejectPending)
    init?.signal?.addEventListener('abort', () => {
      rejectPending(new DOMException('aborted', 'AbortError'))
    }, { once: true })
  })) as typeof fetch
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
}

async function renderWhileRequestsArePending(
  element: ReactElement,
  fetchImpl: typeof fetch = pendingFetch(),
  settleMs = 0
): Promise<{ text: string; cleanup: () => Promise<void> }> {
  clearAllResources()
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/?namespace=work#home'
  })
  const originals = {
    React: (globalThis as { React?: typeof React }).React,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    fetch: globalThis.fetch,
    EventSource: globalThis.EventSource,
    ResizeObserver: globalThis.ResizeObserver,
    actEnvironment: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  }
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: TestEventSource })
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: TestResizeObserver })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  globalThis.fetch = fetchImpl

  const container = dom.window.document.getElementById('root')!
  let root: Root
  await act(async () => {
    root = createRoot(container)
    root.render(element)
  })
  if (settleMs > 0) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, settleMs)))
  }

  return {
    text: container.textContent || '',
    cleanup: async () => {
      await act(async () => root.unmount())
      await act(async () => {
        for (const rejectPending of [...pendingFetchRejects]) {
          rejectPending(new Error('test request released'))
        }
      })
      clearAllResources()
      dom.window.close()
      Object.defineProperty(globalThis, 'React', { configurable: true, value: originals.React })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: originals.window })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: originals.document })
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originals.navigator })
      Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: originals.EventSource })
      Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: originals.ResizeObserver })
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originals.actEnvironment
      globalThis.fetch = originals.fetch
    }
  }
}

async function assertLoadingCopy(element: ReactElement, expected: RegExp, forbidden: RegExp) {
  const rendered = await renderWhileRequestsArePending(element)
  try {
    assert.match(rendered.text, expected)
    assert.doesNotMatch(rendered.text, forbidden)
  } finally {
    await rendered.cleanup()
  }
}

test('Cockpit does not report empty queues or zero counts before its first responses', async () => {
  await assertLoadingCopy(
    React.createElement(ToastProvider, null, React.createElement(CockpitTab, { namespace: 'work', onNavigate: () => undefined })),
    /Loading operator decisions/,
    /0 operator|No operator actions pending|No agent-routable work waiting|No recent lifecycle movement|No workspaces in this namespace|Needs you \(0\)|Nothing needs your decision|lead queue is empty|Lead is handling \(0\)/
  )
})

test('Agents does not render the empty roster before its first response', async () => {
  await assertLoadingCopy(
    React.createElement(AgentsTab, { namespace: 'work' }),
    /Loading agents/,
    /No agents registered yet/
  )
})

test('Memory does not render zero or empty overview states before its first responses', async () => {
  await assertLoadingCopy(
    React.createElement(MemoryTab, { namespace: 'work' }),
    /Loading lessons/,
    /0 active|No statistics available|No lessons recorded yet|No memory results found/
  )
})

test('Review does not render numeric queue counts or empty queues before its first response', async () => {
  const rendered = await renderWhileRequestsArePending(React.createElement(ReviewTab, { namespace: 'work' }))
  try {
    const badges = [...document.querySelectorAll('.review-qa-summary strong')].map((node) => node.textContent)
    assert.ok(badges.length > 0)
    assert.ok(badges.every((value) => value === '…'))
    assert.match(rendered.text, /Loading queue/)
    assert.doesNotMatch(rendered.text, /No tasks|queue is empty/i)
  } finally {
    await rendered.cleanup()
  }
})

test('Admin does not render workspace or capability empty states before its first responses', async () => {
  await assertLoadingCopy(
    React.createElement(AdminTab, {
      namespace: 'work',
      availableNamespaces: ['work'],
      route: 'workspaces'
    }),
    /Workspaces \(loading…\)/,
    /Workspaces \(0 active|No workspaces found|No capability entries configured/
  )
})

test('Tasks does not render a zero count or empty list before its first response', async () => {
  await assertLoadingCopy(
    React.createElement(TasksTab, { namespace: 'work' }),
    /Loading tasks/,
    /0 of 0 tasks|No tasks match the active filters/
  )
})

test('Agent inspector does not report a missing agent before its first response', async () => {
  const view = await renderWhileRequestsArePending(
    React.createElement(ToastProvider, null, React.createElement(AgentInspectorPanel, {
      agentId: 'agent-loading',
      workspaceId: 'workspace-1'
    }))
  )
  try {
    assert.match(view.text, /Loading/)
    assert.doesNotMatch(view.text, /not currently active|No terminal binding|unbound/)
  } finally {
    await view.cleanup()
  }
})

test('Agent inspector keeps terminal binding state unknown while its nested request is pending', async () => {
  const nestedPending = pendingFetch()
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === '/api/workspaces/agents') {
      return Promise.resolve(jsonResponse({
        agents: [{
          id: 'agent-1',
          workspaceId: 'workspace-1',
          workspaceTitle: 'Workspace 1',
          family: 'codex',
          displayName: 'cx-test',
          roles: ['dev'],
          isLead: false,
          registeredAt: '2026-09-11T00:00:00.000Z',
          model: 'gpt-test'
        }]
      }))
    }
    return nestedPending(input, init)
  }) as typeof fetch
  const view = await renderWhileRequestsArePending(
    React.createElement(ToastProvider, null, React.createElement(AgentInspectorPanel, {
      agentId: 'agent-1',
      workspaceId: 'workspace-1'
    })),
    fetchImpl,
    30
  )
  try {
    assert.match(view.text, /checking/)
    assert.doesNotMatch(view.text, /No terminal binding|unbound/)
  } finally {
    await view.cleanup()
  }
})

test('Review finding and QA result inspectors do not report missing records while loading', async () => {
  const findingView = await renderWhileRequestsArePending(
    React.createElement(ToastProvider, null, React.createElement(ReviewFindingInspectorPanel, {
      findingId: 'finding-loading',
      workspaceId: 'workspace-1'
    }))
  )
  try {
    assert.match(findingView.text, /Loading/)
    assert.doesNotMatch(findingView.text, /not found in workspace/)
  } finally {
    await findingView.cleanup()
  }

  const qaView = await renderWhileRequestsArePending(
    React.createElement(QaResultInspectorPanel, { resultId: 'qa-loading', workspaceId: 'workspace-1' })
  )
  try {
    assert.match(qaView.text, /Loading/)
    assert.doesNotMatch(qaView.text, /not found in workspace/)
  } finally {
    await qaView.cleanup()
  }
})

test('Task inspector does not report a missing task before its first response', async () => {
  const view = await renderWhileRequestsArePending(
    React.createElement(ToastProvider, null, React.createElement(TaskInspectorPanel, {
      namespace: 'work',
      taskId: 'task-loading',
      workspaceId: 'workspace-1'
    }))
  )
  try {
    assert.match(view.text, /Loading/)
    assert.doesNotMatch(view.text, /Task task-loading not found/)
  } finally {
    await view.cleanup()
  }
})

test('Task inspector keeps terminal and evidence lists loading until nested responses arrive', async () => {
  const nestedPending = pendingFetch()
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    if (String(input).startsWith('/api/tasks/get?taskId=task-1')) {
      return Promise.resolve(jsonResponse({
        ok: true,
        task: {
          id: 'task-1',
          listId: 'work::workspace-workspace-1',
          title: 'Loading inspector evidence',
          status: 'in_progress',
          updatedAt: '2026-09-11T00:00:00.000Z',
          metadata: { workspaceId: 'workspace-1', assignedAgentId: 'agent-1', requiredRoles: ['dev'] }
        }
      }))
    }
    return nestedPending(input, init)
  }) as typeof fetch
  const view = await renderWhileRequestsArePending(
    React.createElement(ToastProvider, null, React.createElement(TaskInspectorPanel, {
      namespace: 'work',
      taskId: 'task-1',
      workspaceId: 'workspace-1'
    })),
    fetchImpl,
    30
  )
  try {
    assert.match(view.text, /Loading recent channel messages/)
    assert.match(view.text, /Loading recent task events/)
    assert.match(view.text, /checking/)
    assert.doesNotMatch(view.text, /No recent channel messages|No recent task events|no binding/)
  } finally {
    await view.cleanup()
  }
})

// Task 0f351781: Messages, the Admin workspace panels and the Memory explorer claimed "none" while
// their requests were pending or after they failed. Each surface is checked with both.

function failingFetch(): typeof fetch {
  return (async () => new Response(JSON.stringify({ ok: false, error: 'Injected failure' }), {
    status: 500,
    headers: { 'Content-Type': 'application/json' }
  })) as typeof fetch
}

const channelsConfig = { channel: { socketPath: '', historyDir: '', presenceTtlMs: 0 } } as unknown as ConfigResponse
const channels = () => React.createElement(ChannelsTab, { namespace: 'work', config: channelsConfig })
const admin = () => React.createElement(AdminTab, {
  namespace: 'work',
  availableNamespaces: ['work']
})
const rootText = () => document.getElementById('root')!.textContent || ''

test('Messages says loading while pending and failed with Retry after an error, never "No messages yet"', async () => {
  await assertLoadingCopy(channels(), /Loading messages/, /No messages yet|No agents registered/)
  const failed = await renderWhileRequestsArePending(channels(), failingFetch(), 30)
  try {
    assert.match(failed.text, /Messages could not be loaded/)
    assert.ok([...document.querySelectorAll('button')].some((button) => button.textContent === 'Retry'))
    assert.doesNotMatch(failed.text, /No messages yet/)
  } finally {
    await failed.cleanup()
  }
})

test('Admin workspace panels do not claim "No active workspaces" while loading or after the load failed', async () => {
  await assertLoadingCopy(admin(), /Loading workspaces…/, /No active workspaces/)
  const failed = await renderWhileRequestsArePending(admin(), failingFetch(), 30)
  try {
    assert.match(failed.text, /Workspaces could not be loaded/)
    assert.doesNotMatch(failed.text, /No active workspaces/)
  } finally {
    await failed.cleanup()
  }
})

test('Memory explorer tree and usage log show a failure state instead of an empty one', async () => {
  const failed = await renderWhileRequestsArePending(React.createElement(MemoryTab, { namespace: 'work' }), failingFetch(), 30)
  try {
    const open = async (label: string) => {
      const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent === label)!
      await act(async () => button.click())
      await act(async () => new Promise((resolve) => setTimeout(resolve, 30)))
    }
    await open('Browse')
    assert.match(rootText(), /The memory hierarchy could not be loaded/)
    await open('Usage log')
    assert.match(rootText(), /Memory activity could not be loaded/)
    assert.doesNotMatch(rootText(), /No memory activity in this window/)
  } finally {
    await failed.cleanup()
  }
  const pending = await renderWhileRequestsArePending(React.createElement(MemoryTab, { namespace: 'work' }))
  try {
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent === 'Usage log')!
    await act(async () => button.click())
    assert.match(rootText(), /Loading memory activity/)
    assert.doesNotMatch(rootText(), /No memory activity in this window|could not be loaded/)
  } finally {
    await pending.cleanup()
  }
})
