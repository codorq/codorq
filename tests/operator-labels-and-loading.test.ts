import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'

;(globalThis as unknown as { React: typeof React }).React = React
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { WorkspaceReleaseReport } from '../web/src/cockpit/workspace-release-report.js'
import { scopeDataKey, workspaceGraphDataKey } from '../web/src/cockpit/report-scope-data.js'
import { clearAllResources, fetchResource, getResourceSnapshot } from '../web/src/lib/resource-cache.js'
import { agentNameLookup } from '../web/src/shared/agentNames.js'
import { TASK_STATUSES, formatTaskStatus } from '../web/src/shared/status.js'
import { ReleaseHierarchyList } from '../web/src/tasks/ReleaseHierarchyList.js'
import { TaskInspectorPanel } from '../web/src/tasks/TaskInspectorPanel.js'
import { TaskRow } from '../web/src/tasks/TaskRow.js'
import { TaskTriageToolbar } from '../web/src/tasks/TaskTriageToolbar.js'
import { createDefaultTaskTriageState } from '../web/src/tasks/taskQuery.js'
import { TasksTab } from '../web/src/TasksTab.js'
import type { TaskNode, WorkspaceBootstrap } from '../web/src/types.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function makeTask(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    listId: 'work::workspace-alpha',
    title: 'Sample task',
    status: 'in_progress',
    priority: 1,
    complexity: 2,
    createdAt: '2026-11-23T10:00:00Z',
    updatedAt: '2026-11-23T10:00:00Z',
    dependsOn: [],
    blockedBy: [],
    isReady: false,
    metadata: {},
    ...overrides
  }
}

function setupDom(url = 'http://localhost/app?workspaceId=alpha#tasks') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    URLSearchParams: globalThis.URLSearchParams,
    ResizeObserver: globalThis.ResizeObserver,
    fetch: globalThis.fetch
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    URLSearchParams: dom.window.URLSearchParams,
    ResizeObserver: FakeResizeObserver
  })
  return {
    container: dom.window.document.getElementById('root')!,
    dom,
    restore: async (root?: ReturnType<typeof createRoot>) => {
      if (root) {
        await act(async () => {
          root.unmount()
        })
      }
      clearAllResources()
      Object.assign(globalThis, saved)
      dom.window.close()
    }
  }
}

test('formatTaskStatus formats all workflow statuses for operators cleanly', () => {
  for (const status of TASK_STATUSES) {
    const label = formatTaskStatus(status)
    assert.ok(label.length > 0)
    assert.equal(label.includes('_'), false, `${status} label should not contain raw underscores`)
  }
  assert.equal(formatTaskStatus('in_progress'), 'In progress')
  assert.equal(formatTaskStatus('ready_for_review'), 'Ready for review')
  assert.equal(formatTaskStatus('review_in_progress'), 'In review')
  assert.equal(formatTaskStatus('changes_required'), 'Changes required')
  assert.equal(formatTaskStatus('ready_for_qa'), 'Ready for QA')
  assert.equal(formatTaskStatus('qa_in_progress'), 'In QA')
  assert.equal(formatTaskStatus('qa_failed'), 'QA failed')
})

test('TaskRow, ReleaseHierarchyList, and TaskInspectorPanel show humanized statuses and agent callsigns while preserving status-* classes', () => {
  const agentLabel = agentNameLookup([
    { id: 'antigravity-codorq-runtime-188', displayName: 'ag-codorq-zeta' },
    { id: 'codex-codorq-runtime-381', displayName: 'cx-codorq-eta' }
  ])
  const related = makeTask({
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Upstream work',
    status: 'ready_for_review'
  })
  const task = makeTask({
    status: 'qa_in_progress',
    assignedAgentId: 'antigravity-codorq-runtime-188',
    dependsOn: [related.id],
    metadata: {
      assignedAgentId: 'antigravity-codorq-runtime-188',
      completionPolicy: 'git',
      integrationOwnerAgentId: 'codex-codorq-runtime-381',
      deliveryReceipt: {
        cleanup: {
          state: 'retained',
          worktreePath: '/tmp/wt',
          reason: 'qa_check',
          ownerAgentId: 'codex-codorq-runtime-381',
          nextAction: 'remove after merge'
        }
      }
    }
  })

  const rowHtml = renderToStaticMarkup(
    React.createElement(TaskRow, { task, selected: false, onSelect: () => undefined, agentLabel })
  )
  assert.match(rowHtml, /class="status-badge status-qa_in_progress">In QA</)
  assert.match(rowHtml, /title="antigravity-codorq-runtime-188">ag-codorq-zeta</)

  const hierarchyHtml = renderToStaticMarkup(
    React.createElement(ReleaseHierarchyList, {
      listIdentity: 'l1',
      tasks: [task],
      releases: [],
      selectedRootIds: [],
      onToggleRoot: () => undefined,
      collapsedRootIds: [],
      onToggleCollapsed: () => undefined,
      emptyMessage: 'Empty'
    })
  )
  assert.match(hierarchyHtml, /class="status-badge status-qa_in_progress">In QA</)

  const inspectorHtml = renderToStaticMarkup(
    React.createElement(TaskInspectorPanel, {
      task,
      tasks: [related, task],
      workspaceId: 'alpha',
      namespace: 'work',
      listId: task.listId,
      agentLabel,
      onSelectTask: () => undefined
    })
  )
  assert.match(inspectorHtml, /class="status-badge status-qa_in_progress">In QA</)
  assert.match(inspectorHtml, /class="status-badge status-ready_for_review">Ready for review</)
  assert.match(inspectorHtml, /<dt>Integration owner<\/dt><dd><span title="codex-codorq-runtime-381">cx-codorq-eta<\/span><\/dd>/)
  assert.match(inspectorHtml, /Owner: <span title="codex-codorq-runtime-381">cx-codorq-eta<\/span>/)
  assert.doesNotMatch(inspectorHtml, /Loading task workflow…/, 'preloaded list tasks eliminate the duplicate workflow loading banner')
})

test('TaskTriageToolbar renders readable status labels while keeping exact enum filter values', async () => {
  const { container, dom, restore } = setupDom()
  const changes: string[][] = []
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(
        React.createElement(TaskTriageToolbar, {
          state: { ...createDefaultTaskTriageState(), statuses: ['ready_for_review'] },
          onChange: (next) => { changes.push([...next.statuses]) },
          tasks: [],
          agents: [],
          visibleCount: 0
        })
      )
    })
    const summaryText = container.querySelector('.task-triage-filter summary')?.textContent || ''
    assert.match(summaryText, /Ready for review/, 'single selected status shows human label in summary')
    const optionTexts = [...container.querySelectorAll('.task-triage-options-status label span')].map((el) => el.textContent)
    assert.ok(optionTexts.includes('In progress'))
    assert.ok(optionTexts.includes('Ready for QA'))
    assert.ok(!optionTexts.includes('in_progress'))

    const inProgressCheckbox = container.querySelectorAll<HTMLInputElement>('.task-triage-options-status input[type="checkbox"]')[2]
    await act(async () => {
      inProgressCheckbox.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    assert.deepEqual(changes[0], ['ready_for_review', 'in_progress'], 'stored filter state keeps exact snake_case enum values')
  } finally {
    await restore(root)
  }
})

test('AdminTab Jira sync copy uses In Progress instead of raw in_progress', () => {
  const adminTab = readFileSync(join(repoRoot, 'web/src/AdminTab.tsx'), 'utf-8')
  const section = adminTab.slice(adminTab.indexOf('jira-in-progress-sync'))
  assert.match(section, /moves to In Progress/)
  assert.doesNotMatch(section.slice(0, 700), /moves to in_progress/)
})

test('TasksTab prioritizes active workspace callsigns, cancels fetches on unmount without error noise, and keeps real load errors', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#tasks')
  const consoleErrors: unknown[][] = []
  const originalConsoleError = console.error
  console.error = (...args: unknown[]) => { consoleErrors.push(args) }

  let resolveBeta!: (res: Response) => void
  const abortedSignals: boolean[] = []
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (init?.signal) {
      init.signal.addEventListener('abort', () => abortedSignals.push(true), { once: true })
    }
    if (url.startsWith('/api/tasks/lists')) {
      return Promise.resolve(new Response(JSON.stringify({ items: [{ id: 'work::workspace-alpha', title: 'Alpha' }] }), { status: 200 }))
    }
    if (url.startsWith('/api/tasks/graph')) {
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        graph: {
          tasks: [makeTask({ assignedAgentId: 'antigravity-alpha-1', metadata: { assignedAgentId: 'antigravity-alpha-1' } })],
          dependencies: [],
          releases: []
        },
        events: []
      }), { status: 200 }))
    }
    if (url.startsWith('/api/releases')) {
      return Promise.resolve(new Response(JSON.stringify({ releases: [] }), { status: 200 }))
    }
    if (url.startsWith('/api/workspaces?')) {
      return Promise.resolve(new Response(JSON.stringify({
        workspaces: [
          { id: 'beta', title: 'Beta', status: 'active' },
          { id: 'alpha', title: 'Alpha', status: 'active' }
        ]
      }), { status: 200 }))
    }
    if (url.includes('workspaceId=alpha')) {
      return Promise.resolve(new Response(JSON.stringify({
        bootstrap: {
          workspace: { id: 'alpha', title: 'Alpha', status: 'active' },
          agents: [{ id: 'antigravity-alpha-1', displayName: 'ag-alpha', roles: ['dev'] }],
          lead: null
        }
      }), { status: 200 }))
    }
    if (url.includes('workspaceId=beta')) {
      return new Promise<Response>((resolve, reject) => {
        resolveBeta = resolve
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        }, { once: true })
      })
    }
    return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }))
  }) as typeof fetch

  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(TasksTab, { namespace: 'work' }))
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })
    assert.match(container.textContent || '', /ag-alpha/, 'active workspace callsign appears immediately even while other workspaces remain pending')
    assert.match(container.textContent || '', /In progress/)

    await act(async () => {
      root.unmount()
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
    assert.ok(abortedSignals.length > 0, 'pending bootstrap fetch is aborted on navigation unmount')
    assert.equal(consoleErrors.length, 0, 'aborting on navigation must not emit console errors')
  } finally {
    void resolveBeta
    console.error = originalConsoleError
    await restore()
  }
})

test('WorkspaceReleaseReport uses prefetched workspace state instead of repeating heavy graph loading', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#home/metrics')
  const requestedUrls: string[] = []
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input)
    requestedUrls.push(url)
    if (url.includes('/api/admin/agent-family-availability')) {
      return Promise.resolve(new Response(JSON.stringify({
        workspaceId: 'alpha',
        families: []
      }), { status: 200 }))
    }
    return Promise.reject(new Error(`Unexpected redundant request: ${url}`))
  }) as typeof fetch

  const bootstrap = {
    workspace: { id: 'alpha', title: 'Alpha', status: 'active' },
    agents: [{ id: 'codex-1', displayName: 'cx-alpha', roles: ['dev'] }],
    lead: null
  } as unknown as WorkspaceBootstrap
  const graph = {
    tasks: [makeTask({
      status: 'done',
      metadata: {
        retainedSource: { worktreePath: '/tmp/wt', reason: 'cleanup_pending', ownerAgentId: 'codex-1', nextAction: 'prune' }
      }
    })],
    dependencies: [],
    releases: []
  }

  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(
        React.createElement(WorkspaceReleaseReport, {
          namespace: 'work',
          workspaceId: 'alpha',
          releaseScope: { kind: 'all' },
          scopeReady: true,
          prefetched: { bootstrap, graph, asOf: '2026-11-23T12:00:00Z' },
          taskLink: (id) => ({ href: `#tasks/${id}`, onClick: () => undefined })
        })
      )
    })
    const deadline = Date.now() + 1000
    while ((container.textContent || '').includes('Loading release status') && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
    }
    const text = container.textContent || ''
    assert.doesNotMatch(text, /Loading delivery and hold information/)
    assert.doesNotMatch(text, /Loading release status/)
    assert.ok(requestedUrls.some((url) => url.includes('/api/admin/agent-family-availability')))
    assert.ok(!requestedUrls.some((url) => url.includes('/api/tasks/graph')), 'must reuse prefetched graph without redundant fetch')
  } finally {
    await restore(root)
  }
})

test('WorkspaceReleaseReport refreshes graph between 30s ticks, keeps family timestamps separate, flags stale on graph failure, and retries the graph', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#workspaces')
  const RealDate = globalThis.Date
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  let nowMs = RealDate.parse('2026-11-23T18:00:00.000Z')
  class FakeDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) super(nowMs)
      else super(...(args as [any]))
    }
    static now() {
      return nowMs
    }
  }
  globalThis.Date = FakeDate as DateConstructor
  const T0 = new Date().toISOString()

  const intervalHandlers: Array<() => void> = []
  let nextTimerId = 1
  const activeTimers = new Map<number, () => void>()
  globalThis.setInterval = ((fn: TimerHandler, ms?: number) => {
    if (ms === 30_000 && typeof fn === 'function') {
      const id = nextTimerId++
      const cb = fn as () => void
      intervalHandlers.push(cb)
      activeTimers.set(id, cb)
      return id as unknown as ReturnType<typeof setInterval>
    }
    return originalSetInterval(fn, ms)
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    if (activeTimers.has(id as unknown as number)) {
      activeTimers.delete(id as unknown as number)
      return
    }
    originalClearInterval(id)
  }) as typeof clearInterval

  let serverDoneCount = 1
  let failGraph = false
  let familyFetchCount = 0
  let graphFetchCount = 0
  let bootstrapFetchCount = 0
  let latestAsOf = ''
  let latestState = ''

  const bootstrap = {
    workspace: { id: 'alpha', title: 'Alpha', status: 'active' },
    agents: [{ id: 'codex-1', displayName: 'cx-alpha', roles: ['dev'] }],
    lead: null
  } as unknown as WorkspaceBootstrap
  const makeGraph = (doneCount: number) => ({
    tasks: Array.from({ length: doneCount }, (_, i) => makeTask({ id: `11111111-1111-4111-8111-11111111111${i + 1}`, status: 'done' })),
    dependencies: [],
    releases: []
  })

  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('/api/admin/agent-family-availability')) {
      familyFetchCount += 1
      return Promise.resolve(new Response(JSON.stringify({ workspaceId: 'alpha', families: [] }), { status: 200 }))
    }
    if (url.includes('/api/workspaces/bootstrap')) {
      bootstrapFetchCount += 1
      return Promise.resolve(new Response(JSON.stringify({ bootstrap }), { status: 200 }))
    }
    if (url.includes('/api/tasks/graph')) {
      graphFetchCount += 1
      if (failGraph) {
        return Promise.resolve(new Response('backend unavailable', { status: 503, statusText: 'Service Unavailable' }))
      }
      return Promise.resolve(new Response(JSON.stringify({ graph: makeGraph(serverDoneCount), metricAsOf: new Date().toISOString() }), { status: 200 }))
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`))
  }) as typeof fetch

  const root = createRoot(container)
  const flushUntil = async (predicate: () => boolean, label: string) => {
    const deadline = RealDate.now() + 2000
    while (!predicate() && RealDate.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
    }
    assert.ok(predicate(), label)
  }

  try {
    await act(async () => {
      root.render(
        React.createElement(WorkspaceReleaseReport, {
          namespace: 'work',
          workspaceId: 'alpha',
          releaseScope: { kind: 'all' },
          scopeReady: true,
          prefetched: { bootstrap, graph: makeGraph(1), asOf: T0 },
          taskLink: (id) => ({ href: `#tasks/${id}`, onClick: () => undefined }),
          render: (props) => {
            latestAsOf = props.asOf || ''
            latestState = props.state
            return React.createElement('div', null,
              React.createElement('span', { 'data-testid': 'done-count' }, `${props.model?.done ?? 0} complete`),
              props.state === 'stale' && React.createElement('div', { role: 'alert' },
                `Last successful delivery and hold data shown. ${props.error || ''}`,
                React.createElement('button', { type: 'button', onClick: props.onRetry }, 'Retry')
              )
            )
          }
        })
      )
    })

    await flushUntil(() => familyFetchCount === 1 && latestState === 'ready', 'initial mount fetches only family availability')
    assert.equal(graphFetchCount, 0)
    assert.equal(bootstrapFetchCount, 0)
    assert.equal(latestAsOf, T0)
    assert.match(container.textContent || '', /1 complete/)
    assert.equal(intervalHandlers.length, 2, 'registers both graph and family 30s intervals')

    // Independent family availability poll must not advance delivery graph timestamp.
    nowMs += 10_000
    await act(async () => {
      intervalHandlers[1]()
    })
    await flushUntil(() => familyFetchCount === 2, 'independent family poll completed')
    assert.equal(graphFetchCount, 0)
    assert.equal(latestAsOf, T0, 'family poll never overwrites rendered graph timestamp')

    // External task completion + 30s graph poll updates counts and timestamp.
    serverDoneCount = 2
    nowMs += 20_000
    const T2 = new Date(nowMs).toISOString()
    await act(async () => {
      intervalHandlers[0]()
      intervalHandlers[1]()
    })
    await flushUntil(() => graphFetchCount === 1 && (container.textContent || '').includes('2 complete'), '30s graph tick refreshed delivery counts')
    assert.equal(bootstrapFetchCount, 1)
    assert.equal(latestState, 'ready')
    assert.equal(latestAsOf, T2)

    // Subsequent tick: family availability succeeds while graph fails -> retains 2 complete at T2 and marks stale.
    failGraph = true
    nowMs += 30_000
    await act(async () => {
      intervalHandlers[0]()
      intervalHandlers[1]()
    })
    await flushUntil(() => latestState === 'stale' && (container.textContent || '').includes('Last successful delivery and hold data shown'), 'failed graph refresh retains last graph and flags stale')
    assert.match(container.textContent || '', /2 complete/)
    assert.match(container.textContent || '', /Task graph:/)
    assert.equal(latestAsOf, T2, 'failed graph refresh keeps T2 instead of advancing to T3 family success time')

    // Retry targets the failed graph dependency without re-polling already-healthy families.
    failGraph = false
    serverDoneCount = 3
    nowMs += 5_000
    const T4 = new Date(nowMs).toISOString()
    const familyCountBeforeRetry = familyFetchCount
    const retryBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry')
    assert.ok(retryBtn, 'stale notice exposes Retry button')
    await act(async () => {
      retryBtn!.click()
    })
    await flushUntil(() => latestState === 'ready' && (container.textContent || '').includes('3 complete'), 'Retry refreshes graph dependency and restores ready state')
    assert.equal(familyFetchCount, familyCountBeforeRetry, 'Retry targets the failed graph resource rather than healthy families')
    assert.equal(latestAsOf, T4)
  } finally {
    globalThis.Date = RealDate
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    clearAllResources()
    await restore(root)
  }
})

test('WorkspaceReleaseReport ignores stale shared scope cache and forwards retained WorkspacesTab refresh errors', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#workspaces')
  const bootstrap = {
    workspace: { id: 'alpha', title: 'Alpha', status: 'active' },
    agents: [{ id: 'codex-1', displayName: 'cx-alpha', roles: ['dev'] }],
    lead: null
  } as unknown as WorkspaceBootstrap

  // Pre-populate stale shared scope cache as if CockpitTab visited earlier with 0 tasks.
  await fetchResource(scopeDataKey('work', 'alpha'), async () => ({
    namespace: 'work',
    bootstrap,
    graph: { graph: { tasks: [], dependencies: [], releases: [] } },
    families: { workspaceId: 'alpha', families: [] },
    attention: null,
    attentionError: null
  }), { retry: 0 })

  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('/api/admin/agent-family-availability')) {
      return Promise.resolve(new Response(JSON.stringify({ workspaceId: 'alpha', families: [] }), { status: 200 }))
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`))
  }) as typeof fetch

  let retried = 0
  const root = createRoot(container)
  let renderedState = ''
  try {
    await act(async () => {
      root.render(
        React.createElement(WorkspaceReleaseReport, {
          namespace: 'work',
          workspaceId: 'alpha',
          releaseScope: { kind: 'all' },
          scopeReady: true,
          prefetched: {
            bootstrap,
            graph: {
              tasks: [makeTask({ status: 'done' })],
              dependencies: [],
              releases: []
            },
            error: 'Workspace refresh failed. 502',
            errorAt: new Date().toISOString(),
            asOf: new Date().toISOString(),
            onRetry: () => { retried += 1 }
          },
          taskLink: (id) => ({ href: `#tasks/${id}`, onClick: () => undefined }),
          render: (props) => {
            renderedState = props.state
            return React.createElement('div', null,
              React.createElement('span', null, `${props.model?.done ?? 0} complete`),
              props.error && React.createElement('span', null, props.error),
              React.createElement('button', { type: 'button', onClick: props.onRetry }, 'Retry')
            )
          }
        })
      )
    })
    const deadline = Date.now() + 1000
    while (!(container.textContent || '').includes('1 complete') && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
    }
    assert.match(container.textContent || '', /1 complete/, 'fresh prefetched graph wins over stale shared scope cache')
    assert.equal(renderedState, 'stale', 'retained prefetched graph with failed workspace refresh is marked stale')
    assert.match(container.textContent || '', /Workspace refresh failed\. 502/)

    const retryBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!
    await act(async () => { retryBtn.click() })
    assert.equal(retried, 1, 'Retry invokes WorkspacesTab prefetched onRetry when WorkspacesTab refresh failed')
  } finally {
    clearAllResources()
    await restore(root)
  }
})

test('WorkspaceReleaseReport orders Metrics graphs by server metricAsOf so a delayed poll bootstrap cannot overwrite a newer prefetched snapshot', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#workspaces')
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const intervalHandlers: Array<() => void> = []
  let nextTimerId = 1
  const activeTimers = new Map<number, () => void>()
  globalThis.setInterval = ((fn: TimerHandler, ms?: number) => {
    if (ms === 30_000 && typeof fn === 'function') {
      const id = nextTimerId++
      const cb = fn as () => void
      intervalHandlers.push(cb)
      activeTimers.set(id, cb)
      return id as unknown as ReturnType<typeof setInterval>
    }
    return originalSetInterval(fn, ms)
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    if (activeTimers.has(id as unknown as number)) {
      activeTimers.delete(id as unknown as number)
      return
    }
    originalClearInterval(id)
  }) as typeof clearInterval

  const T_INIT = '2026-11-23T17:59:30.000Z'
  const T_POLL = '2026-11-23T18:00:00.000Z'
  const T_PREFETCH = '2026-11-23T18:00:05.000Z'
  const bootstrap = {
    workspace: { id: 'alpha', title: 'Alpha', status: 'active' },
    agents: [{ id: 'codex-1', displayName: 'cx-alpha', roles: ['dev'] }],
    lead: null
  } as unknown as WorkspaceBootstrap
  const makeGraph = (doneCount: number) => ({
    tasks: Array.from({ length: doneCount }, (_, i) => makeTask({ id: `22222222-2222-4222-8222-22222222222${i + 1}`, status: 'done' })),
    dependencies: [],
    releases: []
  })

  let pollGraphFetched = false
  let pollMetricAsOf: string | undefined = T_POLL
  let resolvePollBootstrap: ((res: Response) => void) | null = null
  let latestAsOf = ''

  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('/api/admin/agent-family-availability')) {
      return Promise.resolve(new Response(JSON.stringify({ workspaceId: 'alpha', families: [] }), { status: 200 }))
    }
    if (url.includes('/api/tasks/graph')) {
      pollGraphFetched = true
      return Promise.resolve(new Response(JSON.stringify({
        graph: makeGraph(1),
        ...(pollMetricAsOf ? { metricAsOf: pollMetricAsOf } : {})
      }), { status: 200 }))
    }
    if (url.includes('/api/workspaces/bootstrap')) {
      return new Promise<Response>((resolve) => {
        resolvePollBootstrap = resolve
      })
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`))
  }) as typeof fetch

  const root = createRoot(container)
  const renderReport = (doneCount: number, asOf: string) =>
    React.createElement(WorkspaceReleaseReport, {
      namespace: 'work',
      workspaceId: 'alpha',
      releaseScope: { kind: 'all' },
      scopeReady: true,
      prefetched: { bootstrap, graph: makeGraph(doneCount), asOf },
      taskLink: (id) => ({ href: `#tasks/${id}`, onClick: () => undefined }),
      render: (props) => {
        latestAsOf = props.asOf || ''
        return React.createElement('div', null, React.createElement('span', null, `${props.model?.done ?? 0} complete`))
      }
    })

  try {
    await act(async () => {
      root.render(renderReport(1, T_INIT))
    })
    const deadline = Date.now() + 1000
    while (!(container.textContent || '').includes('1 complete') && Date.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.equal(latestAsOf, T_INIT)

    // Start 30s graph poll: /api/tasks/graph resolves with older T_POLL while bootstrap remains pending.
    await act(async () => {
      intervalHandlers[0]()
    })
    while ((!pollGraphFetched || !resolvePollBootstrap) && Date.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.ok(pollGraphFetched && resolvePollBootstrap, 'poll fetched older graph and is waiting on bootstrap')

    // Newer parent prefetched snapshot arrives before delayed poll bootstrap finishes.
    await act(async () => {
      root.render(renderReport(2, T_PREFETCH))
    })
    assert.match(container.textContent || '', /2 complete/)
    assert.equal(latestAsOf, T_PREFETCH)

    // Delayed poll bootstrap finishes later -> newer prefetched counts and timestamp must remain.
    await act(async () => {
      resolvePollBootstrap!(new Response(JSON.stringify({ bootstrap }), { status: 200 }))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.match(container.textContent || '', /2 complete/, 'delayed older poll must not overwrite newer prefetched counts')
    assert.equal(latestAsOf, T_PREFETCH, 'delayed older poll must not overwrite newer prefetched timestamp')

    // Un-timestamped poll response must also not overwrite timestamped prefetched snapshot.
    pollGraphFetched = false
    pollMetricAsOf = undefined
    resolvePollBootstrap = null
    await act(async () => {
      intervalHandlers[0]()
    })
    while ((!pollGraphFetched || !resolvePollBootstrap) && Date.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    await act(async () => {
      resolvePollBootstrap!(new Response(JSON.stringify({ bootstrap }), { status: 200 }))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.match(container.textContent || '', /2 complete/, 'poll missing metricAsOf must not overwrite timestamped prefetched counts')
    assert.equal(latestAsOf, T_PREFETCH, 'poll missing metricAsOf must not overwrite timestamped prefetched timestamp')
  } finally {
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    clearAllResources()
    await restore(root)
  }
})

test('WorkspaceReleaseReport compares browser clocks for prefetched error recovery despite server clock skew', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#workspaces')
  const RealDate = globalThis.Date
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  // Browser clock is ahead of the server clock (within freshness window, enough to invert > comparisons).
  let nowMs = RealDate.parse('2026-11-23T19:00:00.000Z')
  class FakeDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) super(nowMs)
      else super(...(args as [any]))
    }
    static now() {
      return nowMs
    }
  }
  globalThis.Date = FakeDate as DateConstructor

  const intervalHandlers: Array<() => void> = []
  let nextTimerId = 1
  const activeTimers = new Map<number, () => void>()
  globalThis.setInterval = ((fn: TimerHandler, ms?: number) => {
    if (ms === 30_000 && typeof fn === 'function') {
      const id = nextTimerId++
      const cb = fn as () => void
      intervalHandlers.push(cb)
      activeTimers.set(id, cb)
      return id as unknown as ReturnType<typeof setInterval>
    }
    return originalSetInterval(fn, ms)
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    if (activeTimers.has(id as unknown as number)) {
      activeTimers.delete(id as unknown as number)
      return
    }
    originalClearInterval(id)
  }) as typeof clearInterval

  const SERVER_T0 = '2026-11-23T18:59:50.000Z'
  const SERVER_T1 = '2026-11-23T19:00:05.000Z'
  const BROWSER_ERR_AT = '2026-11-23T19:00:10.000Z'

  const bootstrap = {
    workspace: { id: 'alpha', title: 'Alpha', status: 'active' },
    agents: [{ id: 'codex-1', displayName: 'cx-alpha', roles: ['dev'] }],
    lead: null
  } as unknown as WorkspaceBootstrap
  const makeGraph = (doneCount: number) => ({
    tasks: Array.from({ length: doneCount }, (_, i) => makeTask({ id: `33333333-3333-4333-8333-33333333333${i + 1}`, status: 'done' })),
    dependencies: [],
    releases: []
  })

  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('/api/admin/agent-family-availability')) {
      return Promise.resolve(new Response(JSON.stringify({ workspaceId: 'alpha', families: [] }), { status: 200 }))
    }
    if (url.includes('/api/workspaces/bootstrap')) {
      return Promise.resolve(new Response(JSON.stringify({ bootstrap }), { status: 200 }))
    }
    if (url.includes('/api/tasks/graph')) {
      return Promise.resolve(new Response(JSON.stringify({ graph: makeGraph(2), metricAsOf: SERVER_T1 }), { status: 200 }))
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`))
  }) as typeof fetch

  const root = createRoot(container)
  let renderedState = ''
  let renderedAsOf = ''
  try {
    await act(async () => {
      root.render(
        React.createElement(WorkspaceReleaseReport, {
          namespace: 'work',
          workspaceId: 'alpha',
          releaseScope: { kind: 'all' },
          scopeReady: true,
          prefetched: {
            bootstrap,
            graph: makeGraph(1),
            asOf: SERVER_T0,
            error: 'Workspace refresh failed. 502',
            errorAt: BROWSER_ERR_AT
          },
          taskLink: (id) => ({ href: `#tasks/${id}`, onClick: () => undefined }),
          render: (props) => {
            renderedState = props.state
            renderedAsOf = props.asOf || ''
            return React.createElement('div', null,
              React.createElement('span', null, `${props.model?.done ?? 0} complete`),
              props.error && React.createElement('span', null, props.error)
            )
          }
        })
      )
    })
    const deadline = RealDate.now() + 1000
    while (!(container.textContent || '').includes('1 complete') && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.equal(renderedState, 'stale')
    assert.match(container.textContent || '', /Workspace refresh failed\. 502/)

    // Later poll succeeds on browser at 19:00:30Z (> BROWSER_ERR_AT), even though server metricAsOf is 18:00:30Z (< BROWSER_ERR_AT).
    nowMs = RealDate.parse('2026-11-23T19:00:30.000Z')
    await act(async () => {
      intervalHandlers[0]()
    })
    while (!(container.textContent || '').includes('2 complete') && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.equal(renderedState, 'ready', 'newer poll on browser clock clears earlier prefetched error despite server clock being behind browser clock')
    assert.equal(renderedAsOf, SERVER_T1)
    assert.doesNotMatch(container.textContent || '', /Workspace refresh failed\. 502/)
  } finally {
    globalThis.Date = RealDate
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    clearAllResources()
    await restore(root)
  }
})

test('WorkspaceReleaseReport keeps newer parent failure when an earlier stalled poll finishes later, and clears poll error on newer parent success with clock skew', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#workspaces')
  const RealDate = globalThis.Date
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  // Browser clock is 1 hour ahead of server clock.
  let nowMs = RealDate.parse('2026-11-23T19:00:00.000Z')
  class FakeDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) super(nowMs)
      else super(...(args as [any]))
    }
    static now() {
      return nowMs
    }
  }
  globalThis.Date = FakeDate as DateConstructor

  const intervalHandlers: Array<() => void> = []
  let nextTimerId = 1
  const activeTimers = new Map<number, () => void>()
  globalThis.setInterval = ((fn: TimerHandler, ms?: number) => {
    if (ms === 30_000 && typeof fn === 'function') {
      const id = nextTimerId++
      const cb = fn as () => void
      intervalHandlers.push(cb)
      activeTimers.set(id, cb)
      return id as unknown as ReturnType<typeof setInterval>
    }
    return originalSetInterval(fn, ms)
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    if (activeTimers.has(id as unknown as number)) {
      activeTimers.delete(id as unknown as number)
      return
    }
    originalClearInterval(id)
  }) as typeof clearInterval

  const SERVER_T0 = '2026-11-23T18:00:00.000Z'
  const SERVER_T1 = '2026-11-23T18:00:05.000Z'
  const SERVER_T2 = '2026-11-23T19:00:25.000Z'
  const bootstrap = {
    workspace: { id: 'alpha', title: 'Alpha', status: 'active' },
    agents: [{ id: 'codex-1', displayName: 'cx-alpha', roles: ['dev'] }],
    lead: null
  } as unknown as WorkspaceBootstrap
  const makeGraph = (doneCount: number) => ({
    tasks: Array.from({ length: doneCount }, (_, i) => makeTask({ id: `44444444-4444-4444-8444-44444444444${i + 1}`, status: 'done' })),
    dependencies: [],
    releases: []
  })

  let failPollGraph = false
  let resolvePollBootstrap: ((res: Response) => void) | null = null
  let renderedState = ''

  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('/api/admin/agent-family-availability')) {
      return Promise.resolve(new Response(JSON.stringify({ workspaceId: 'alpha', families: [] }), { status: 200 }))
    }
    if (url.includes('/api/tasks/graph')) {
      if (failPollGraph) {
        return Promise.resolve(new Response('poll unavailable', { status: 503, statusText: 'Service Unavailable' }))
      }
      return Promise.resolve(new Response(JSON.stringify({ graph: makeGraph(2), metricAsOf: SERVER_T1 }), { status: 200 }))
    }
    if (url.includes('/api/workspaces/bootstrap')) {
      return new Promise<Response>((resolve) => {
        resolvePollBootstrap = resolve
      })
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`))
  }) as typeof fetch

  const root = createRoot(container)
  const renderWithPrefetched = (prefetched: Parameters<typeof WorkspaceReleaseReport>[0]['prefetched']) =>
    React.createElement(WorkspaceReleaseReport, {
      namespace: 'work',
      workspaceId: 'alpha',
      releaseScope: { kind: 'all' },
      scopeReady: true,
      prefetched,
      taskLink: (id) => ({ href: `#tasks/${id}`, onClick: () => undefined }),
      render: (props) => {
        renderedState = props.state
        return React.createElement('div', null,
          React.createElement('span', null, `${props.model?.done ?? 0} complete`),
          props.error && React.createElement('span', null, props.error)
        )
      }
    })

  try {
    await act(async () => {
      root.render(renderWithPrefetched({
        bootstrap,
        graph: makeGraph(1),
        asOf: SERVER_T0,
        requestedAt: '2026-11-23T19:00:00.000Z'
      }))
    })
    const deadline = RealDate.now() + 1000
    while (!(container.textContent || '').includes('1 complete') && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }

    // 1. Poll starts at 19:00:10Z (reads newer graph SERVER_T1), bootstrap stalls.
    nowMs = RealDate.parse('2026-11-23T19:00:10.000Z')
    await act(async () => { intervalHandlers[0]() })
    while (!resolvePollBootstrap && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }

    // 2. Later at 19:00:15Z, parent refresh fails with errorAt = 19:00:15Z.
    nowMs = RealDate.parse('2026-11-23T19:00:15.000Z')
    await act(async () => {
      root.render(renderWithPrefetched({
        bootstrap,
        graph: makeGraph(1),
        asOf: SERVER_T0,
        requestedAt: '2026-11-23T19:00:00.000Z',
        error: 'Workspace refresh failed. 502',
        errorAt: '2026-11-23T19:00:15.000Z'
      }))
    })
    assert.equal(renderedState, 'stale')
    assert.match(container.textContent || '', /Workspace refresh failed\. 502/)

    // 3. Stalled poll bootstrap resolves at 19:00:20Z -> newer counts (2) show, but older poll (19:00:10Z) must NOT hide 19:00:15Z parent failure.
    nowMs = RealDate.parse('2026-11-23T19:00:20.000Z')
    await act(async () => {
      resolvePollBootstrap!(new Response(JSON.stringify({ bootstrap }), { status: 200 }))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.match(container.textContent || '', /2 complete/)
    assert.equal(renderedState, 'stale', 'older stalled poll completing after newer parent failure must not hide the parent error')
    assert.match(container.textContent || '', /Workspace refresh failed\. 502/)

    // 4. Reciprocal: poll fails at 19:00:25Z, then newer parent refresh succeeds at browser 19:00:30Z (even if server asOf is skewed).
    failPollGraph = true
    nowMs = RealDate.parse('2026-11-23T19:00:25.000Z')
    await act(async () => { intervalHandlers[0]() })
    while (!(container.textContent || '').includes('Task graph:') && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.equal(renderedState, 'stale')

    nowMs = RealDate.parse('2026-11-23T19:00:30.000Z')
    await act(async () => {
      root.render(renderWithPrefetched({
        bootstrap,
        graph: makeGraph(3),
        asOf: SERVER_T2,
        requestedAt: '2026-11-23T19:00:30.000Z'
      }))
    })
    assert.match(container.textContent || '', /3 complete/)
    assert.equal(renderedState, 'ready', 'newer parent success clears earlier poll failure despite server/browser clock skew')
    assert.doesNotMatch(container.textContent || '', /Task graph:/)
  } finally {
    globalThis.Date = RealDate
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    clearAllResources()
    await restore(root)
  }
})

test('WorkspaceReleaseReport ignores late failure from an earlier request after a newer success on either source', async () => {
  const { container, restore } = setupDom('http://localhost/app?workspaceId=alpha#workspaces')
  const RealDate = globalThis.Date
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  let nowMs = RealDate.parse('2026-11-23T19:00:00.000Z')
  class FakeDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) super(nowMs)
      else super(...(args as [any]))
    }
    static now() {
      return nowMs
    }
  }
  globalThis.Date = FakeDate as DateConstructor

  const intervalHandlers: Array<() => void> = []
  let nextTimerId = 1
  const activeTimers = new Map<number, () => void>()
  globalThis.setInterval = ((fn: TimerHandler, ms?: number) => {
    if (ms === 30_000 && typeof fn === 'function') {
      const id = nextTimerId++
      const cb = fn as () => void
      intervalHandlers.push(cb)
      activeTimers.set(id, cb)
      return id as unknown as ReturnType<typeof setInterval>
    }
    return originalSetInterval(fn, ms)
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    if (activeTimers.has(id as unknown as number)) {
      activeTimers.delete(id as unknown as number)
      return
    }
    originalClearInterval(id)
  }) as typeof clearInterval

  const bootstrap = {
    workspace: { id: 'alpha', title: 'Alpha', status: 'active' },
    agents: [{ id: 'codex-1', displayName: 'cx-alpha', roles: ['dev'] }],
    lead: null
  } as unknown as WorkspaceBootstrap
  const makeGraph = (doneCount: number) => ({
    tasks: Array.from({ length: doneCount }, (_, i) => makeTask({ id: `55555555-5555-4555-8555-55555555555${i + 1}`, status: 'done' })),
    dependencies: [],
    releases: []
  })

  let pollShouldFail = true
  const pendingPollGraphs: Array<(res: Response) => void> = []
  let renderedState = ''

  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('/api/admin/agent-family-availability')) {
      return Promise.resolve(new Response(JSON.stringify({ workspaceId: 'alpha', families: [] }), { status: 200 }))
    }
    if (url.includes('/api/workspaces/bootstrap')) {
      return Promise.resolve(new Response(JSON.stringify({ bootstrap }), { status: 200 }))
    }
    if (url.includes('/api/tasks/graph')) {
      if (pollShouldFail) {
        return new Promise<Response>((resolve) => {
          pendingPollGraphs.push(resolve)
        })
      }
      return Promise.resolve(new Response(JSON.stringify({ graph: makeGraph(3), metricAsOf: '2026-11-23T19:00:25.000Z' }), { status: 200 }))
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`))
  }) as typeof fetch

  const root = createRoot(container)
  const renderWithPrefetched = (prefetched: Parameters<typeof WorkspaceReleaseReport>[0]['prefetched']) =>
    React.createElement(WorkspaceReleaseReport, {
      namespace: 'work',
      workspaceId: 'alpha',
      releaseScope: { kind: 'all' },
      scopeReady: true,
      prefetched,
      taskLink: (id) => ({ href: `#tasks/${id}`, onClick: () => undefined }),
      render: (props) => {
        renderedState = props.state
        return React.createElement('div', null,
          React.createElement('span', null, `${props.model?.done ?? 0} complete`),
          props.error && React.createElement('span', null, props.error)
        )
      }
    })

  try {
    await act(async () => {
      root.render(renderWithPrefetched({
        bootstrap,
        graph: makeGraph(1),
        asOf: '2026-11-23T19:00:00.000Z',
        requestedAt: '2026-11-23T19:00:00.000Z'
      }))
    })
    const deadline = RealDate.now() + 1000
    while (!(container.textContent || '').includes('1 complete') && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }

    // 1. Poll starts at T1 = 19:00:10Z and stalls.
    nowMs = RealDate.parse('2026-11-23T19:00:10.000Z')
    await act(async () => { intervalHandlers[0]() })
    while (pendingPollGraphs.length === 0 && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }

    // 2. Parent starts at T2 = 19:00:15Z and succeeds with newer counts.
    nowMs = RealDate.parse('2026-11-23T19:00:15.000Z')
    await act(async () => {
      root.render(renderWithPrefetched({
        bootstrap,
        graph: makeGraph(2),
        asOf: '2026-11-23T19:00:15.000Z',
        requestedAt: '2026-11-23T19:00:15.000Z'
      }))
    })
    assert.match(container.textContent || '', /2 complete/)
    assert.equal(renderedState, 'ready')

    // 3. Earlier poll (T1) fails both retry attempts at T3 = 19:00:20Z -> cache settles with poll error,
    //    but T1 < T2 so it must NOT mark newer T2 parent graph stale.
    nowMs = RealDate.parse('2026-11-23T19:00:20.000Z')
    const graphKey = workspaceGraphDataKey('work', 'alpha')
    await act(async () => {
      pendingPollGraphs.shift()!(new Response('poll unavailable', { status: 503, statusText: 'Service Unavailable' }))
    })
    while (pendingPollGraphs.length === 0 && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    await act(async () => {
      pendingPollGraphs.shift()!(new Response('poll unavailable', { status: 503, statusText: 'Service Unavailable' }))
    })
    while (!getResourceSnapshot(graphKey).error && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.match(getResourceSnapshot(graphKey).error?.message ?? '', /Task graph:/, 'scoped graph cache settled with the late poll error')
    assert.match(container.textContent || '', /2 complete/)
    assert.equal(renderedState, 'ready', 'late failure from earlier T1 poll must not mark newer T2 parent graph stale')
    assert.doesNotMatch(container.textContent || '', /Task graph:/)

    // 4. Reciprocal: parent started at T1' = 19:00:22Z; poll starts at T2' = 19:00:25Z and succeeds;
    //    earlier parent fails later at T3' = 19:00:30Z with errorAt = T1' -> poll's T2' graph must stay ready.
    pollShouldFail = false
    nowMs = RealDate.parse('2026-11-23T19:00:25.000Z')
    await act(async () => { intervalHandlers[0]() })
    while (!(container.textContent || '').includes('3 complete') && RealDate.now() < deadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.equal(renderedState, 'ready')

    nowMs = RealDate.parse('2026-11-23T19:00:30.000Z')
    await act(async () => {
      root.render(renderWithPrefetched({
        bootstrap,
        graph: makeGraph(2),
        asOf: '2026-11-23T19:00:15.000Z',
        requestedAt: '2026-11-23T19:00:15.000Z',
        error: 'Workspace refresh failed. 502',
        errorAt: '2026-11-23T19:00:22.000Z'
      }))
    })
    assert.match(container.textContent || '', /3 complete/)
    assert.equal(renderedState, 'ready', 'late failure from earlier T1 parent request must not mark newer T2 poll graph stale')
    assert.doesNotMatch(container.textContent || '', /Workspace refresh failed\. 502/)
  } finally {
    globalThis.Date = RealDate
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    clearAllResources()
    await restore(root)
  }
})
