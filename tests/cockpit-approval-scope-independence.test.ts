import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { clearAllResources } from '../web/src/lib/resource-cache.js'
import { ToastProvider } from '../web/src/useToast.js'
import { CockpitTab } from '../web/src/CockpitTab.js'
import { ApprovalHistoryPanel } from '../web/src/cockpit/ApprovalHistoryPanel.js'

// Task 143f9a3e: a scoped linked approval must not wait for, or be hidden by, the workspace task
// graph and metrics that the release-scoped Needs you list depends on.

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

const approval = {
  id: 'approval-1',
  workspaceId: 'workspace-a',
  workspaceTitle: 'Alpha workspace',
  agentId: 'agent-1',
  agentDisplayName: 'Requester One',
  requestType: 'push',
  description: 'Push the login fix',
  status: 'pending' as const,
  createdAt: new Date().toISOString()
}

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response> | 'pending'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function historyRoute(linked: typeof approval | null, options: { failLinked?: boolean } = {}): Route {
  return (url) => {
    if (url.searchParams.get('id')) {
      if (options.failLinked) return json({ error: 'approval store unavailable' }, 500)
      const items = linked && linked.id === url.searchParams.get('id') ? [linked] : []
      return json({ items, total: items.length, hasMore: false })
    }
    const items = url.searchParams.get('status') === 'pending' && linked ? [linked] : []
    return json({ items, total: items.length, hasMore: false })
  }
}

async function render(element: ReactElement, url: string, routes: Record<string, Route>, run: (context: { container: HTMLElement; requests: URL[]; rerender: (next: ReactElement) => Promise<void> }) => Promise<void>) {
  clearAllResources()
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url, pretendToBeVisual: true })
  const requests: URL[] = []
  const releases = new Set<(error: Error) => void>()
  const names = ['React', 'window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'EventSource', 'ResizeObserver', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  define('React', React)
  define('window', dom.window)
  define('document', dom.window.document)
  define('navigator', dom.window.navigator)
  define('HTMLElement', dom.window.HTMLElement)
  define('Event', dom.window.Event)
  define('MouseEvent', dom.window.MouseEvent)
  define('EventSource', TestEventSource)
  define('ResizeObserver', TestResizeObserver)
  define('IS_REACT_ACT_ENVIRONMENT', true)
  define('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const requestUrl = new URL(String(input), 'http://localhost')
    requests.push(requestUrl)
    const result = routes[requestUrl.pathname]?.(requestUrl, init) ?? 'pending'
    if (result !== 'pending') return Promise.resolve(result)
    // Everything not under test stays in flight, like a slow runtime.
    return new Promise<Response>((_resolve, reject) => {
      const release = (error: Error) => { releases.delete(release); reject(error) }
      releases.add(release)
      init?.signal?.addEventListener('abort', () => release(new Error('aborted')), { once: true })
    })
  })
  const container = dom.window.document.getElementById('root')!
  let root: Root
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(element)
    })
    await run({ container, requests, rerender: async (next) => act(async () => root.render(next)) })
  } finally {
    await act(async () => root.unmount())
    await act(async () => { for (const release of [...releases]) release(new Error('test request released')) })
    clearAllResources()
    for (const name of names) {
      const descriptor = previous[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete (globalThis as Record<string, unknown>)[name]
    }
    dom.window.close()
  }
}

async function waitFor(container: HTMLElement, predicate: () => boolean, description: string) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > 2000) throw new Error(`Timed out waiting for ${description}; DOM: ${container.textContent}`)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)))
  }
}

const linkedRow = (container: HTMLElement) => container.querySelector('[data-testid="linked-approval"] #approval-row-approval-1')
const listRequests = (requests: URL[]) => requests.filter((url) => url.pathname === '/api/approvals/history' && !url.searchParams.get('id'))
const linkUrl = (workspaceId: string, extra = '') => `http://localhost/app?namespace=work&workspaceId=${workspaceId}&approvalId=approval-1${extra}#home/needs-you`
const cockpit = (workspaceId: string) => React.createElement(ToastProvider, null,
  React.createElement(CockpitTab, { namespace: 'work', workspaceId, route: 'needs-you', onNavigate: () => undefined }))

test('linkedOnly shows just the linked approval, marked workspace-wide, without loading the pending or decision lists', async () => {
  await render(React.createElement(ApprovalHistoryPanel, { namespace: 'work', scopeWorkspaceId: 'workspace-a', linkedOnly: true }),
    linkUrl('workspace-a'), { '/api/approvals/history': historyRoute(approval) }, async ({ container, requests }) => {
      await waitFor(container, () => Boolean(linkedRow(container)), 'linked approval row')
      assert.match(container.textContent || '', /Workspace-wide approval: not filtered by release/)
      assert.doesNotMatch(container.textContent || '', /Pending approvals|Recent decisions/)
      assert.equal(listRequests(requests).length, 0, 'no pending or history list request')
    })
  await render(React.createElement(ApprovalHistoryPanel, { namespace: 'work', scopeWorkspaceId: 'workspace-a', linkedOnly: true }),
    'http://localhost/app?namespace=work&workspaceId=workspace-a#home/needs-you', { '/api/approvals/history': historyRoute(approval) }, async ({ container, requests }) => {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 30)))
      assert.equal(container.textContent, '', 'without a linked approval there is nothing to show')
      assert.equal(requests.length, 0)
    })
})

test('a failing task graph diagnoses the failed dependency and still shows the scoped linked approval', async () => {
  await render(cockpit('workspace-a'), linkUrl('workspace-a'), {
    '/api/approvals/history': historyRoute(approval),
    '/api/tasks/graph': () => json({ error: 'graph exploded' }, 500)
  }, async ({ container, requests }) => {
    await waitFor(container, () => /Scope unavailable: Task graph: graph exploded/.test(container.textContent || ''), 'labelled scope error')
    await waitFor(container, () => Boolean(linkedRow(container)), 'linked approval row')
    assert.equal(listRequests(requests).length, 0, 'release scope is unresolved, so the unscoped pending list is not shown')
    assert.doesNotMatch(container.textContent || '', /Pending approvals/)
  })
})

test('a slow task graph keeps loading while the linked approval is already actionable', async () => {
  await render(cockpit('workspace-a'), linkUrl('workspace-a'), { '/api/approvals/history': historyRoute(approval) }, async ({ container }) => {
    await waitFor(container, () => Boolean(linkedRow(container)), 'linked approval row')
    assert.match(container.textContent || '', /Loading this scope/)
    assert.ok([...container.querySelectorAll('button')].some((button) => button.textContent === 'Approve'))
  })
})

test('an explicit All releases scope keeps the workspace pending list while the graph is unavailable', async () => {
  await render(cockpit('workspace-a'), linkUrl('workspace-a', '&release=all'), {
    '/api/approvals/history': historyRoute(approval),
    '/api/tasks/graph': () => json({ error: 'graph exploded' }, 500)
  }, async ({ container, requests }) => {
    await waitFor(container, () => /Pending approvals/.test(container.textContent || ''), 'pending list')
    assert.ok(listRequests(requests).length > 0, 'the pending and decision lists load')
    assert.ok(listRequests(requests).every((url) => url.searchParams.get('workspaceId') === 'workspace-a'), 'list requests stay workspace scoped')
    // Approval state is independent; the graph reports its terminal error only after retry.
    await waitFor(container, () => /Scope unavailable: Task graph: graph exploded/.test(container.textContent || ''), 'terminal labelled graph error after retry')
    assert.match(container.textContent || '', /Scope unavailable: Task graph/)
  })
})

test('a linked approval from another workspace is reported, never shown under the selected scope', async () => {
  await render(cockpit('workspace-b'), linkUrl('workspace-b'), {
    '/api/approvals/history': historyRoute(approval),
    '/api/tasks/graph': () => json({ error: 'graph exploded' }, 500)
  }, async ({ container }) => {
    await waitFor(container, () => /belongs to workspace Alpha workspace, not the selected workspace/.test(container.textContent || ''), 'out-of-scope notice')
    assert.equal(linkedRow(container), null)
  })
})

test('an approval lookup failure is reported on its own, apart from the scope failure', async () => {
  await render(cockpit('workspace-a'), linkUrl('workspace-a'), {
    '/api/approvals/history': historyRoute(approval, { failLinked: true }),
    '/api/tasks/graph': () => json({ error: 'graph exploded' }, 500)
  }, async ({ container }) => {
    await waitFor(container, () => /approval store unavailable/.test(container.querySelector('[data-testid="linked-approval"]')?.textContent || ''), 'linked lookup error')
    await waitFor(container, () => /Scope unavailable: Task graph: graph exploded/.test(container.textContent || ''), 'independent terminal graph error after retry')
    assert.match(container.textContent || '', /Scope unavailable: Task graph: graph exploded/)
    assert.equal(linkedRow(container), null)
  })
})

test('a labelled scope error keeps the runtime timeout name, so the resource cache still does not retry it', async () => {
  const { fetchScopeData } = await import('../web/src/cockpit/report-scope-data.js')
  const { RuntimeTimeoutError } = await import('../web/src/utils.js')
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: string | URL | Request) => {
      if (String(input).startsWith('/api/tasks/graph')) throw new RuntimeTimeoutError(12_000)
      return json({})
    }
  })
  try {
    await assert.rejects(fetchScopeData('work', 'workspace-a'), (error: Error) => {
      assert.equal(error.name, 'RuntimeTimeoutError')
      assert.equal(error.message, 'Task graph: Runtime not responding: request timed out after 12 seconds.')
      return true
    })
  } finally {
    if (previous) Object.defineProperty(globalThis, 'fetch', previous)
    else delete (globalThis as Record<string, unknown>).fetch
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const approveButton = (container: HTMLElement) => [...container.querySelectorAll<HTMLButtonElement>('[data-testid="linked-approval"] button')].find((button) => button.textContent === 'Approve')

test('an invalid link that resolves to no approval is reported while the graph is unavailable', async () => {
  await render(cockpit('workspace-a'), linkUrl('workspace-a'), {
    '/api/approvals/history': historyRoute(null),
    '/api/tasks/graph': () => json({ error: 'graph exploded' }, 500)
  }, async ({ container }) => {
    await waitFor(container, () => /Approval approval-1 was not found/.test(container.textContent || ''), 'not found notice')
    assert.equal(linkedRow(container), null)
    // Approval state is independent; the graph reports its terminal error only after retry.
    await waitFor(container, () => /Scope unavailable: Task graph: graph exploded/.test(container.textContent || ''), 'terminal labelled graph error after retry')
    assert.match(container.textContent || '', /Scope unavailable: Task graph/)
  })
})

test('switching workspace while the linked lookup is in flight never shows the earlier scope row or actions', async () => {
  const lookup = deferred<Response>()
  await render(cockpit('workspace-a'), linkUrl('workspace-a'), {
    '/api/approvals/history': (url) => url.searchParams.get('id') ? lookup.promise : historyRoute(approval)(url),
    '/api/tasks/graph': () => json({ error: 'graph exploded' }, 500)
  }, async ({ container, rerender }) => {
    await waitFor(container, () => /Loading the linked approval/.test(container.textContent || ''), 'linked lookup in flight')
    await rerender(cockpit('workspace-b'))
    lookup.resolve(json({ items: [approval], total: 1, hasMore: false }))
    await waitFor(container, () => /belongs to workspace Alpha workspace, not the selected workspace/.test(container.textContent || ''), 'out-of-scope notice after the switch')
    assert.equal(linkedRow(container), null)
    assert.equal(approveButton(container), undefined)
  })
})

test('switching workspace while a decision is in flight drops its feedback from the new scope', async () => {
  const decision = deferred<Response>()
  let resolveCalls = 0
  await render(cockpit('workspace-a'), linkUrl('workspace-a'), {
    '/api/approvals/history': historyRoute(approval),
    '/api/tasks/graph': () => json({ error: 'graph exploded' }, 500),
    '/api/operator-actions/resolve': (_url, init) => {
      if (init?.method !== 'POST') return 'pending'
      resolveCalls += 1
      return decision.promise
    }
  }, async ({ container, rerender }) => {
    await waitFor(container, () => Boolean(approveButton(container)), 'linked approval actions')
    await act(async () => { approveButton(container)!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    await waitFor(container, () => resolveCalls === 1, 'decision request sent')
    await rerender(cockpit('workspace-b'))
    decision.resolve(json({ ok: true, approval: { ...approval, status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'operator-action-inbox-ui' } }))
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)))
    assert.equal(linkedRow(container), null, 'no approval row under the new scope')
    assert.doesNotMatch(container.querySelector('[data-testid="linked-approval"]')?.textContent || '', /Approved/)
    assert.equal(approveButton(container), undefined)
  })
})

for (const [action, source] of [['Approve', 'linked'], ['Deny', 'linked'], ['Deny', 'inbox']] as const) {
  test(`${action} via the ${source} row removes only the resolved approval from Needs you during a stale refresh`, async (context) => {
    const staleRefresh = deferred<void>()
    const task = { id: 'release-task', releaseId: 'release-a', title: 'Release task', status: 'blocked', dependsOn: [], blockedBy: [] }
    const signals = [[approval.id, approval.description], ['approval-2', 'Keep the other approval']].map(([id, reason]) => ({
      id: `agent_waiting_for_human:approval:${id}`, workspaceId: approval.workspaceId, taskId: task.id,
      category: 'agent_waiting_for_human', severity: 'high', requiresOperator: true, leadActionable: false,
      subject: { kind: 'agent', id, label: id }, reason, detectedAt: approval.createdAt, approval: { id }
    }))
    const staleAttention = { ok: true, signals, counts: { bySeverity: {}, byCategory: {}, operatorActionRequired: 2 } }
    const finalStatus = action === 'Approve' ? 'approved' : 'denied'
    let resolved = false
    let refreshRequested = false
    let attempts = 0
    const toastTimers: ReturnType<typeof setTimeout>[] = []
    if (source === 'inbox') {
      const startTimer = globalThis.setTimeout
      context.mock.method(globalThis, 'setTimeout', (...args: Parameters<typeof setTimeout>) => {
        const timer = startTimer(...args)
        if (args[1] === 5000) toastTimers.push(timer)
        return timer
      })
    }
    const actionButton = (row: Element | null) => [...(row?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
      .find(button => button.textContent === action)

    await render(cockpit(approval.workspaceId), linkUrl(approval.workspaceId, '&release=release-a'), {
      '/api/workspaces/bootstrap': () => json({ bootstrap: { workspace: { id: approval.workspaceId }, agents: [] } }),
      '/api/tasks/graph': () => json({ graph: { tasks: [task], releases: [{ id: 'release-a', name: 'Release A', state: 'active', rank: 0 }] } }),
      '/api/admin/agent-family-availability': () => json({ workspaceId: approval.workspaceId, families: [] }),
      '/api/attention': () => {
        if (!resolved) return json(staleAttention)
        refreshRequested = true
        return staleRefresh.promise.then(() => json(staleAttention))
      },
      '/api/approvals/history': historyRoute(approval),
      '/api/operator-actions/resolve': (_url, init) => {
        assert.deepEqual(JSON.parse(String(init?.body)), {
          approvalId: approval.id, status: finalStatus, decidedBy: 'operator-action-inbox-ui'
        })
        attempts += 1
        if (action === 'Approve' && attempts === 1) return json({ error: 'Try again' }, 409)
        resolved = true
        return json({ ok: true, approval: { ...approval, status: finalStatus, decidedAt: approval.createdAt } })
      }
    }, async ({ container }) => {
      const inbox = () => container.querySelector('[data-testid="inbox-focus-operator"]')
      const inboxRow = () => [...(inbox()?.querySelectorAll('.operator-inbox-item') ?? [])]
        .find(row => row.textContent?.includes(approval.description)) ?? null
      const button = () => actionButton(source === 'linked' ? linkedRow(container) : inboxRow())
      try {
        await waitFor(container, () => Boolean(inboxRow() && linkedRow(container) && button()), 'both release-scoped surfaces')
        assert.equal(inbox()?.querySelector('h4')?.textContent, 'Needs you (2)')
        await act(async () => button()!.click())
        if (action === 'Approve') {
          await waitFor(container, () => Boolean(button() && !button()!.disabled && linkedRow(container)?.textContent?.includes('Try again')), 'failed decision can be retried')
          assert.equal(inbox()?.querySelector('h4')?.textContent, 'Needs you (2)')
          await act(async () => button()!.click())
        }
        await waitFor(container, () => !inboxRow() && Boolean(linkedRow(container)?.querySelector('.approval-history-decision')), 'resolved list and linked decision')
        await waitFor(container, () => refreshRequested, 'attention refresh is in flight')
        const assertResolved = () => {
          assert.equal(inbox()?.querySelector('h4')?.textContent, 'Needs you (1)')
          assert.equal(inboxRow(), null)
          assert.match(inbox()?.textContent || '', /Keep the other approval/)
          assert.equal(linkedRow(container)?.querySelector('.approval-history-decision strong')?.textContent, action === 'Approve' ? 'Approved' : 'Denied')
          assert.equal(linkedRow(container)?.querySelector('button'), null)
        }
        assertResolved()
        await act(async () => staleRefresh.resolve())
        assertResolved()
      } finally {
        // The inbox emits a success toast whose timer would outlive the jsdom window.
        for (const timer of toastTimers) clearTimeout(timer)
        await act(async () => staleRefresh.resolve())
      }
    })
  })
}
