import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { ApprovalHistoryPanel } from '../web/src/cockpit/ApprovalHistoryPanel.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const pendingApproval = {
  id: 'approval-1',
  workspaceId: 'workspace-a',
  workspaceTitle: 'Alpha workspace',
  agentId: 'agent-1',
  agentDisplayName: 'Requester One',
  requestType: 'push',
  description: 'Push the login fix',
  status: 'pending' as const,
  metadata: { scope: ['fix/login'], note: 'Release after review' },
  createdAt: new Date().toISOString()
}
type ApprovalRow = Omit<typeof pendingApproval, 'status'> & {
  status: 'pending' | 'approved'
  decidedAt?: string
  decidedBy?: string
  decidedByKind?: string
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > 2000) throw new Error(`Timed out waiting for ${description}; DOM: ${globalThis.document?.body.textContent}`)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)))
  }
}

async function mounted(run: (context: { dom: JSDOM; container: HTMLElement; root: ReturnType<typeof createRoot> }) => Promise<void>, url = 'http://localhost/') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url,
    pretendToBeVisual: true
  })
  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)
  const globalNames = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globalNames.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  try {
    await run({ dom, container, root })
  } finally {
    await act(async () => root.unmount())
    for (const key of globalNames) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

test('approval panel confirms only after durable success, preserves focus, and deduplicates recent history', async () => {
  let isPending = true
  let resolved: ApprovalRow | null = null
  const historyRequests: URL[] = []
  await mounted(async ({ dom, container, root }) => {
    let transitionTimer: (() => void) | undefined
    const originalSetTimeout = dom.window.setTimeout.bind(dom.window)
    dom.window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 4000) {
        transitionTimer = typeof handler === 'function' ? () => handler(...args) : undefined
        return 42
      }
      return originalSetTimeout(handler, timeout, ...args)
    }) as typeof dom.window.setTimeout
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/approvals/history') {
          historyRequests.push(url)
          if (url.searchParams.get('status') === 'pending') {
            const items = isPending ? [pendingApproval] : []
            return response({ items, total: items.length, hasMore: false, limit: 100, offset: 0 })
          }
          const items = resolved ? [resolved] : []
          return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
        }
        if (url.pathname === '/api/operator-actions/resolve' && init?.method === 'POST') {
          isPending = false
          resolved = {
            ...pendingApproval,
            status: 'approved',
            decidedAt: new Date().toISOString(),
            decidedBy: 'operator-action-inbox-ui',
            decidedByKind: 'operator_ui'
          }
          return response({ ok: true, approval: resolved })
        }
        throw new Error(`Unexpected request ${url}`)
      }
    })
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work-success' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-history-row"]'), 'pending approval row')
    assert.match(container.textContent || '', /Requester One/)

    const approve = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Approve')!
    approve.focus()
    await act(async () => {
      approve.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-confirmation-row"]'), 'confirmed decision row')
    await waitFor(() => container.querySelector('[data-testid="approval-confirmation-row"]')?.getAttribute('tabindex') === '-1', 'focusable confirmation')
    await waitFor(() => container.textContent?.includes('Approved') === true, 'approved status')
    await waitFor(() => container.textContent?.includes('Requester One') === true, 'requester display name')
    assert.equal(container.querySelectorAll('[data-testid="approval-history-row"]').length, 0, 'resolved approval is removed from pending immediately')
    assert.equal(container.querySelectorAll('[data-testid="approval-confirmation-row"]').length, 1)
    assert.equal(dom.window.document.activeElement?.id, 'approval-row-approval-1', 'focus moves to the persistent decision row')
    assert.ok(historyRequests.length > 0 && historyRequests.every((url) => url.searchParams.get('namespace') === 'work-success'), 'pending and recent requests carry the selected namespace')

    container.querySelector<HTMLElement>('[data-testid="approval-confirmation-row"] summary')!.focus()
    assert.equal(dom.window.document.activeElement?.tagName, 'SUMMARY')
    await act(async () => transitionTimer?.())
    assert.equal(dom.window.document.activeElement?.id, 'approval-row-approval-1', 'focus follows the row from Pending into Recent after the feedback delay')

    const searchArchive = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Search archive')!
    await act(async () => searchArchive.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    await waitFor(() => historyRequests.some((url) => url.searchParams.get('status') === 'approved,denied,expired'), 'archive history request')
    assert.ok(historyRequests.every((url) => url.searchParams.get('namespace') === 'work-success'), 'archive requests carry the selected namespace')
  })
})

test('approval feedback remains visible through delayed and failed recent history, then moves when data arrives', async () => {
  let isPending = true
  let resolved: ApprovalRow | null = null
  let holdHistory = false
  const releaseHistory: Array<(response: Response) => void> = []
  await mounted(async ({ dom, container, root }) => {
    let transitionTimer: (() => void) | undefined
    const originalSetTimeout = dom.window.setTimeout.bind(dom.window)
    dom.window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 4000) {
        transitionTimer = typeof handler === 'function' ? () => handler(...args) : undefined
        return 43
      }
      return originalSetTimeout(handler, timeout, ...args)
    }) as typeof dom.window.setTimeout
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/approvals/history') {
          if (url.searchParams.get('status') === 'pending') {
            const items = isPending ? [pendingApproval] : []
            return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
          }
          if (holdHistory) return new Promise<Response>((resolve) => { releaseHistory.push(resolve) })
          const items = resolved ? [resolved] : []
          return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
        }
        if (url.pathname === '/api/operator-actions/resolve' && init?.method === 'POST') {
          isPending = false
          resolved = { ...pendingApproval, status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'operator', decidedByKind: 'operator_ui' }
          return response({ ok: true, approval: resolved })
        }
        throw new Error(`Unexpected request ${url}`)
      }
    })
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work-slow-history' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-history-row"]'), 'pending approval row')
    const approve = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Approve')!
    approve.focus()
    holdHistory = true
    await act(async () => {
      approve.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-confirmation-row"]'), 'confirmed decision row')
    await act(async () => transitionTimer?.())
    assert.equal(container.querySelectorAll('[data-testid="approval-confirmation-row"]').length, 1, 'feedback remains visible while recent history is delayed')
    await waitFor(() => releaseHistory.length > 0, 'delayed recent history request')
    await act(async () => {
      for (const release of releaseHistory.splice(0)) release(response({ error: 'History temporarily unavailable' }, 503))
    })
    await waitFor(() => releaseHistory.length > 0, 'history retry request')
    await act(async () => {
      for (const release of releaseHistory.splice(0)) release(response({ error: 'History temporarily unavailable' }, 503))
    })
    await waitFor(() => container.textContent?.includes('History temporarily unavailable') === true, 'history request error')
    assert.equal(container.querySelectorAll('[data-testid="approval-confirmation-row"]').length, 1, 'history failure does not discard the durable decision feedback')

    holdHistory = false
    const refresh = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Refresh')!
    await act(async () => refresh.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    await waitFor(() => container.querySelectorAll('[data-testid="approval-confirmation-row"]').length === 0, 'feedback moves after recent history becomes available')
    assert.equal(dom.window.document.activeElement?.id, 'approval-row-approval-1', 'focus follows feedback when the delayed destination arrives')
  })
})

test('approval transition does not steal focus after the operator leaves the feedback row', async () => {
  let isPending = true
  let resolved: ApprovalRow | null = null
  let resolveDecision: ((response: Response) => void) | undefined
  await mounted(async ({ dom, container, root }) => {
    let transitionTimer: (() => void) | undefined
    const originalSetTimeout = dom.window.setTimeout.bind(dom.window)
    dom.window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 4000) {
        transitionTimer = typeof handler === 'function' ? () => handler(...args) : undefined
        return 44
      }
      return originalSetTimeout(handler, timeout, ...args)
    }) as typeof dom.window.setTimeout
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/approvals/history') {
          if (url.searchParams.get('status') === 'pending') {
            const items = isPending ? [pendingApproval] : []
            return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
          }
          const items = resolved ? [resolved] : []
          return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
        }
        if (url.pathname === '/api/operator-actions/resolve' && init?.method === 'POST') {
          isPending = false
          resolved = { ...pendingApproval, status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'operator', decidedByKind: 'operator_ui' }
          return new Promise<Response>((resolve) => { resolveDecision = resolve })
        }
        throw new Error(`Unexpected request ${url}`)
      }
    })
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work-focus-outside' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-history-row"]'), 'pending approval row')
    const approve = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Approve')!
    approve.focus()
    await act(async () => {
      approve.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    const outside = dom.window.document.createElement('button')
    outside.textContent = 'Continue elsewhere'
    dom.window.document.body.append(outside)
    outside.focus()
    await act(async () => resolveDecision?.(response({ ok: true, approval: resolved })))
    await waitFor(() => !!container.querySelector('[data-testid="approval-confirmation-row"]'), 'confirmed decision row')
    assert.equal(dom.window.document.activeElement, outside, 'the async success does not steal focus after the operator moved elsewhere')
    await act(async () => transitionTimer?.())
    assert.equal(dom.window.document.activeElement, outside, 'the delayed transition leaves focus where the operator moved it')
  })
})

test('approval success restores focus after the focused button blurs when disabled', async () => {
  let resolved: ApprovalRow | null = null
  let releaseDecision: ((response: Response) => void) | undefined
  await mounted(async ({ dom, container, root }) => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/approvals/history') {
          const items = url.searchParams.get('status') === 'pending' ? [pendingApproval] : resolved ? [resolved] : []
          return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
        }
        if (url.pathname === '/api/operator-actions/resolve' && init?.method === 'POST') {
          resolved = { ...pendingApproval, status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'operator', decidedByKind: 'operator_ui' }
          return new Promise<Response>((resolve) => { releaseDecision = resolve })
        }
        throw new Error(`Unexpected request ${url}`)
      }
    })
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work-focus-disable-blur' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-history-row"]'), 'pending approval row')
    const approve = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Approve')!
    approve.focus()
    await act(async () => {
      approve.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    await waitFor(() => !!releaseDecision, 'held approval decision')
    dom.window.document.body.tabIndex = -1
    dom.window.document.body.focus()
    assert.equal(dom.window.document.activeElement?.tagName, 'BODY', 'simulate the browser blurring a disabled focused control')
    await act(async () => releaseDecision!(response({ ok: true, approval: resolved })))
    await waitFor(() => !!container.querySelector('[data-testid="approval-confirmation-row"]'), 'confirmed decision row')
    assert.equal(dom.window.document.activeElement?.id, 'approval-row-approval-1', 'captured focus ownership restores focus despite the disabled-control blur')
  })
})

test('approval feedback is cleared when the panel workspace scope changes', async () => {
  await mounted(async ({ dom, container, root }) => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/approvals/history') {
          const items = url.searchParams.get('status') === 'pending' && url.searchParams.get('workspaceId') === 'workspace-a'
            ? [pendingApproval]
            : []
          return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
        }
        if (url.pathname === '/api/operator-actions/resolve' && init?.method === 'POST') {
          return response({ ok: true, approval: { ...pendingApproval, status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'operator', decidedByKind: 'operator_ui' } })
        }
        throw new Error(`Unexpected request ${url}`)
      }
    })
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work-scope', scopeWorkspaceId: 'workspace-a' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-history-row"]'), 'workspace A pending row')
    const approve = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Approve')!
    await act(async () => {
      approve.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-confirmation-row"]'), 'workspace A confirmation')
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work-scope', scopeWorkspaceId: 'workspace-b' }))
      await Promise.resolve()
    })
    assert.equal(container.querySelectorAll('[data-testid="approval-confirmation-row"]').length, 0, 'workspace A feedback is not shown in workspace B')
  })
})

test('approval refusal leaves the approval pending and displays an actionable error', async () => {
  await mounted(async ({ dom, container, root }) => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/approvals/history') {
          const items = url.searchParams.get('status') === 'pending' ? [pendingApproval] : []
          return response({ items, total: items.length, hasMore: false, limit: 100, offset: 0 })
        }
        if (url.pathname === '/api/operator-actions/resolve' && init?.method === 'POST') {
          return response({ error: 'The approval could not be saved. Retry after reconnecting.' }, 503)
        }
        throw new Error(`Unexpected request ${url}`)
      }
    })
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work-failure' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-history-row"]'), 'pending approval row')
    const approve = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Approve')!
    await act(async () => {
      approve.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    await waitFor(() => !!container.querySelector('[role="alert"]'), 'resolution failure message')
    assert.match(container.textContent || '', /could not be saved/)
    assert.equal(container.querySelectorAll('[data-testid="approval-history-row"]').length, 1, 'failed decision remains pending')
    assert.equal(container.querySelectorAll('[data-testid="approval-confirmation-row"]').length, 0, 'failure never renders an approved or denied state')
  })
})

test('approval panel confirms a denied decision after the server response', async () => {
  let isPending = true
  let resolved: ApprovalRow | null = null
  await mounted(async ({ dom, container, root }) => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/approvals/history') {
          const isPendingQuery = url.searchParams.get('status') === 'pending'
          const items = isPendingQuery ? (isPending ? [pendingApproval] : []) : (resolved ? [resolved] : [])
          return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
        }
        if (url.pathname === '/api/operator-actions/resolve' && init?.method === 'POST') {
          isPending = false
          resolved = {
            ...pendingApproval,
            status: 'denied',
            decidedAt: new Date().toISOString(),
            decidedBy: 'operator-action-inbox-ui',
            decidedByKind: 'operator_ui'
          }
          return response({ ok: true, approval: resolved })
        }
        throw new Error(`Unexpected request ${url}`)
      }
    })
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work-denied' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-history-row"]'), 'pending approval row')
    const deny = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Deny')!
    await act(async () => {
      deny.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    await waitFor(() => !!container.querySelector('[data-testid="approval-confirmation-row"]'), 'denied confirmation row')
    assert.match(container.querySelector('[data-testid="approval-confirmation-row"]')?.textContent || '', /Denied/)
    assert.equal(container.querySelectorAll('[data-testid="approval-confirmation-row"]').length, 1)
    assert.match(container.querySelector('[data-testid="approval-confirmation-row"]')?.textContent || '', /Requester One/)
  })
})

// Task 3f6ec8e2: an agent's approval link opens /app?workspaceId=<ws>&approvalId=<id>#home/needs-you.
async function openLinked(linked: ApprovalRow | null, scopeWorkspaceId: string | undefined, run: (context: { dom: JSDOM; container: HTMLElement; requests: URL[] }) => Promise<void>) {
  const requests: URL[] = []
  await mounted(async ({ dom, container, root }) => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/approvals/history') {
          requests.push(url)
          if (url.searchParams.get('id')) {
            const items = linked && linked.id.startsWith(url.searchParams.get('id')!) ? [linked] : []
            return response({ items, total: items.length, hasMore: false, limit: 1, offset: 0 })
          }
          const items = url.searchParams.get('status') === 'pending' && linked?.status === 'pending' ? [linked] : []
          return response({ items, total: items.length, hasMore: false, limit: 20, offset: 0 })
        }
        if (url.pathname === '/api/operator-actions/resolve' && init?.method === 'POST' && linked) {
          linked = { ...linked, status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'operator-action-inbox-ui', decidedByKind: 'operator_ui' }
          return response({ ok: true, approval: linked })
        }
        throw new Error(`Unexpected request ${url}`)
      }
    })
    await act(async () => {
      root.render(React.createElement(ApprovalHistoryPanel, { namespace: 'work', scopeWorkspaceId }))
      await Promise.resolve()
    })
    await run({ dom, container, requests })
  }, `http://localhost/app?workspaceId=${scopeWorkspaceId ?? ''}&approvalId=approval-1#home/needs-you`)
}

const linkedSection = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-testid="linked-approval"]')

test('a linked pending approval opens focused, once, with its own decision buttons', async () => {
  await openLinked({ ...pendingApproval }, 'workspace-a', async ({ dom, container, requests }) => {
    await waitFor(() => !!linkedSection(container)?.querySelector('#approval-row-approval-1'), 'linked approval row')
    assert.equal(dom.window.document.activeElement?.id, 'approval-row-approval-1', 'the linked approval takes focus')
    assert.equal(container.querySelectorAll('#approval-row-approval-1').length, 1, 'the linked approval is not repeated in the pending list')
    const lookup = requests.find((url) => url.searchParams.get('id'))!
    assert.equal(lookup.searchParams.get('status'), 'all', 'the lookup includes decided approvals')
    const approve = Array.from(linkedSection(container)!.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Approve')!
    await act(async () => {
      approve.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    await waitFor(() => linkedSection(container)?.textContent?.includes('Approved') === true, 'linked decision')
    assert.equal(container.querySelectorAll('#approval-row-approval-1').length, 1, 'the decision stays in the linked section only')
  })
})

test('a linked approval that was already decided shows its decision instead of buttons', async () => {
  const decided: ApprovalRow = { ...pendingApproval, status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'operator-cli', decidedByKind: 'operator_cli' }
  await openLinked(decided, 'workspace-a', async ({ container }) => {
    await waitFor(() => linkedSection(container)?.textContent?.includes('Approved') === true, 'decided linked approval')
    assert.match(linkedSection(container)!.textContent || '', /operator cli · operator-cli/)
    assert.equal(Array.from(linkedSection(container)!.querySelectorAll('button')).filter((button) => button.textContent === 'Approve').length, 0)
  })
})

test('a linked approval from another workspace or an unknown id is reported, not shown as this scope', async () => {
  await openLinked({ ...pendingApproval }, 'workspace-b', async ({ container }) => {
    await waitFor(() => /belongs to workspace Alpha workspace, not the selected workspace/.test(linkedSection(container)?.textContent || ''), 'wrong workspace notice')
    assert.equal(linkedSection(container)!.querySelector('#approval-row-approval-1'), null)
  })
  await openLinked(null, 'workspace-a', async ({ container }) => {
    await waitFor(() => /Approval approval-1 was not found/.test(linkedSection(container)?.textContent || ''), 'not found notice')
  })
})
