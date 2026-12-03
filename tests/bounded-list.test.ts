import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { BoundedItems, BoundedListFooter, useBoundedList } from '../web/src/shared/boundedList.js'
import { ReleaseHierarchyList, RELEASE_CHILD_PAGE_SIZE, RELEASE_ROOT_PAGE_SIZE, RELEASE_ROW_BUDGET } from '../web/src/tasks/ReleaseHierarchyList.js'
import { LeadTransitionHistory, LEAD_TRANSITION_PAGE_SIZE } from '../web/src/workspaces/LeadTransitionHistory.js'
import { WorkspaceMatrix, WORKSPACE_MATRIX_PAGE_SIZE } from '../web/src/cockpit/WorkspaceMatrix.js'
import { OperatorActionInbox, INBOX_FOCUS_PAGE_SIZE } from '../web/src/cockpit/OperatorActionInbox.js'
import { ToastProvider } from '../web/src/useToast.js'
import type { HierarchyTask } from '../web/src/tasks/releaseHelpers.js'
import type { LeadTransition, WorkspaceSummary } from '../web/src/types.js'
import type { AttentionSignal } from '../web/src/cockpit/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

// Task fdf8f1c2: one bounded-list pattern for the long operator lists. Each list renders its first
// page, states how many of the total are shown, reveals the rest without losing any item, and moves
// keyboard focus to the first newly revealed item.

type Mounted = { doc: Document; root: ReturnType<typeof createRoot>; dom: JSDOM; settle: () => Promise<void>; close: () => Promise<void> }

async function mount(element: React.ReactElement, fetchPayload: (url: string) => unknown = () => ({})): Promise<Mounted> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  class EventSourceStub { addEventListener() {} removeEventListener() {} close() {} onmessage = null; onerror = null }
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'EventSource', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    navigator: { configurable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    EventSource: { configurable: true, writable: true, value: EventSourceStub },
    fetch: {
      configurable: true,
      writable: true,
      value: async (url: string) => {
        const body = fetchPayload(String(url))
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
      }
    },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => root.render(React.createElement(ToastProvider, null, element)))
  const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
  await settle()
  return {
    doc: dom.window.document,
    root,
    dom,
    settle,
    close: async () => {
      await act(async () => root.unmount())
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    }
  }
}

const buttonByText = (doc: Document, text: RegExp) =>
  [...doc.querySelectorAll<HTMLButtonElement>('button')].find((button) => text.test(button.textContent || ''))

function Probe({ identity = 'probe', total, pageSize, mustInclude }: { identity?: string; total: number; pageSize: number; mustInclude?: number }) {
  const list = useBoundedList(identity, total, pageSize, { mustInclude })
  return React.createElement(React.Fragment, null,
    React.createElement('ul', { ref: list.containerRef as React.RefObject<HTMLUListElement> },
      Array.from({ length: list.visible }, (_, index) =>
        React.createElement('li', { key: index, ...list.itemProps(index) }, React.createElement('button', null, `Item ${index}`)))),
    React.createElement(BoundedListFooter, { list, noun: 'items' }))
}

test('the bounded list shows a truthful count, reveals pages, focuses the first new item and can show everything', async () => {
  const m = await mount(React.createElement(Probe, { total: 23, pageSize: 10 }))
  try {
    assert.equal(m.doc.querySelectorAll('li').length, 10)
    assert.match(m.doc.querySelector('[role="status"]')!.textContent!, /^Showing 10 of 23 items · 13 more$/)
    await act(async () => buttonByText(m.doc, /^Show 10 more$/)!.click())
    assert.equal(m.doc.querySelectorAll('li').length, 20)
    assert.equal(m.doc.activeElement?.textContent, 'Item 10', 'focus moves to the first newly revealed item')
    assert.equal(buttonByText(m.doc, /^Show all/), undefined, 'Show all is offered only while more than a page remains')
    await act(async () => buttonByText(m.doc, /^Show 3 more$/)!.click())
    assert.equal(m.doc.querySelectorAll('li').length, 23)
    assert.match(m.doc.querySelector('[role="status"]')!.textContent!, /^Showing 23 of 23 items$/)
    assert.equal(buttonByText(m.doc, /more$/), undefined)
  } finally {
    await m.close()
  }

  const all = await mount(React.createElement(Probe, { total: 40, pageSize: 10 }))
  try {
    await act(async () => buttonByText(all.doc, /^Show all 40$/)!.click())
    assert.equal(all.doc.querySelectorAll('li').length, 40)
    assert.equal(all.doc.activeElement?.textContent, 'Item 10')
  } finally {
    await all.close()
  }
})

test('an item the route points at is always inside the visible range', () => {
  const html = renderToStaticMarkup(React.createElement(Probe, { total: 50, pageSize: 10, mustInclude: 33 }))
  assert.equal((html.match(/<li /g) || []).length, 34)
  assert.match(html, /Showing 34 of 50 items · 16 more/)
  const small = renderToStaticMarkup(React.createElement(Probe, { total: 4, pageSize: 10 }))
  assert.doesNotMatch(small, /Showing/, 'a list that fits one page has no footer')
})

const releaseTask = (id: string, extra: Partial<HierarchyTask> = {}): HierarchyTask => ({
  id, title: `Title ${id}`, status: 'ready', priority: 2, releaseId: 'r1', ...extra
} as HierarchyTask)
const releaseTasks: HierarchyTask[] = Array.from({ length: 30 }, (_, index) => [
  releaseTask(`root-${index}`),
  releaseTask(`child-${index}`, { parentTaskId: `root-${index}`, metadata: { parentTaskId: `root-${index}` } } as Partial<HierarchyTask>)
]).flat()
const hierarchy = (selectedTaskId?: string) => renderToStaticMarkup(React.createElement(ReleaseHierarchyList, {
  tasks: releaseTasks, releases: [], selectedRootIds: [], onToggleRoot: () => {}, collapsedRootIds: [], onToggleCollapsed: () => {}, listIdentity: 'r1',
  selectedTaskId, onSelectTask: () => {}
}))

test('the Releases tree spends one row budget on its first screen, keeps children with their summary and reveals a deep-linked task', () => {
  // Each summary here has one child, so the budget covers RELEASE_ROW_BUDGET / 2 whole groups.
  const groups = RELEASE_ROW_BUDGET / 2
  const first = hierarchy()
  assert.equal((first.match(/data-root-id=/g) || []).length, RELEASE_ROW_BUDGET, 'each visible summary keeps its child')
  assert.match(first, new RegExp(`data-task-id="child-${groups - 1}"`))
  assert.doesNotMatch(first, new RegExp(`data-task-id="root-${groups}"`))
  assert.match(first, new RegExp(`Showing ${groups} of 30 top-level tasks · ${30 - groups} more`))

  const linked = hierarchy('child-28')
  assert.match(linked, /data-task-id="child-28"/, 'a deep-linked child stays visible')
  assert.match(linked, /Showing 29 of 30 top-level tasks · 1 more/)
})

test('a summary with many children pages its subtasks inside the group and reveals a deep-linked child', () => {
  const wide: HierarchyTask[] = [
    releaseTask('big'),
    ...Array.from({ length: 30 }, (_, index) => releaseTask(`sub-${index}`, { parentTaskId: 'big', metadata: { parentTaskId: 'big' } } as Partial<HierarchyTask>))
  ]
  const render = (selectedTaskId?: string) => renderToStaticMarkup(React.createElement(ReleaseHierarchyList, {
    tasks: wide, releases: [], selectedRootIds: [], onToggleRoot: () => {}, collapsedRootIds: [], onToggleCollapsed: () => {}, listIdentity: 'r1',
    selectedTaskId, onSelectTask: () => {}
  }))
  const html = render()
  assert.ok(RELEASE_ROW_BUDGET > RELEASE_CHILD_PAGE_SIZE, 'one summary alone gets a full page of its children')
  assert.equal((html.match(/data-root-id="big"/g) || []).length, 1 + RELEASE_CHILD_PAGE_SIZE)
  assert.match(html, /30 children/, 'the root still states every child')
  assert.match(html, new RegExp(`Showing ${RELEASE_CHILD_PAGE_SIZE} of 30 subtasks · ${30 - RELEASE_CHILD_PAGE_SIZE} more`))
  const controls = /aria-controls="([^"]*)"/.exec(html)![1].split(' ')
  assert.equal(controls.length, RELEASE_CHILD_PAGE_SIZE, 'aria-controls names only rendered rows')
  for (const id of controls) assert.match(html, new RegExp(`id="${id}"`))
  const linked = render('sub-27')
  assert.match(linked, /data-task-id="sub-27"/)
  assert.match(linked, /Showing 28 of 30 subtasks · 2 more/)
})

test('Show more under a summary moves focus to its first revealed subtask, not to another group', async () => {
  const tasks: HierarchyTask[] = ['a', 'b'].flatMap((root) => [
    releaseTask(root),
    ...Array.from({ length: RELEASE_CHILD_PAGE_SIZE + 2 }, (_, index) => releaseTask(`${root}-${index}`, { parentTaskId: root, metadata: { parentTaskId: root } } as Partial<HierarchyTask>))
  ])
  const m = await mount(React.createElement(ReleaseHierarchyList, {
    tasks, releases: [], selectedRootIds: [], onToggleRoot: () => {}, collapsedRootIds: [], onToggleCollapsed: () => {}, listIdentity: 'r1', onSelectTask: () => {}
  }))
  try {
    const rows = (root: string) => m.doc.querySelectorAll(`[data-root-id="${root}"]`).length
    const more = (root: string) => [...m.doc.querySelectorAll('.release-hierarchy-more')]
      .find((li) => li.previousElementSibling?.getAttribute('data-root-id') === root)
    assert.ok(rows('a') + rows('b') <= RELEASE_ROW_BUDGET, 'the first render stays inside the page-wide row budget')
    assert.ok(more('a') && more('b'), 'each summary with hidden subtasks has its own Show more')
    const aBefore = rows('a'), bBefore = rows('b')
    await act(async () => more('b')!.querySelector<HTMLButtonElement>('button')!.click())
    assert.ok(rows('b') > bBefore)
    assert.equal(rows('a'), aBefore, 'the other group is unchanged')
    assert.equal(m.doc.activeElement?.closest('li')?.getAttribute('data-task-id'), `b-${bBefore - 1}`, 'focus lands on the first revealed subtask')
  } finally {
    await m.close()
  }
})

test('coming back from a task revealed by Show more shows that row again and focuses it', async () => {
  const target = `child-${RELEASE_ROOT_PAGE_SIZE + 3}`
  const m = await mount(React.createElement(ReleaseHierarchyList, {
    tasks: releaseTasks, releases: [], selectedRootIds: [], onToggleRoot: () => {}, collapsedRootIds: [], onToggleCollapsed: () => {}, listIdentity: 'r1',
    returnTaskId: target, onSelectTask: () => {}
  }))
  try {
    const row = m.doc.querySelector(`[data-task-id="${target}"]`)
    assert.ok(row, 'the row past the first page is rendered')
    assert.equal(row!.getAttribute('aria-current'), null, 'returning does not mark the row as selected')
    assert.equal(m.doc.activeElement?.closest('li')?.getAttribute('data-task-id'), target)
  } finally {
    await m.close()
  }
})

test('the roster lead history shows its first page and says when the source itself was cut', () => {
  const transitions: LeadTransition[] = Array.from({ length: 20 }, (_, index) => ({
    id: `t-${index}`, workspaceId: 'ws', trigger: 'lease_expired', createdAt: '2026-10-10T10:00:00.000Z',
    prevLeadAgentId: 'a', newLeadAgentId: 'b', actorAgentId: 'system', reason: `Reason ${index}`
  }) as unknown as LeadTransition)
  const html = renderToStaticMarkup(React.createElement(LeadTransitionHistory, { workspaceId: 'ws', transitions, loadLimit: 20 }))
  assert.equal((html.match(/<article /g) || []).length, LEAD_TRANSITION_PAGE_SIZE)
  assert.match(html, new RegExp(`Showing ${LEAD_TRANSITION_PAGE_SIZE} of 20 lead transitions · ${20 - LEAD_TRANSITION_PAGE_SIZE} more · latest 20 loaded`))
  const few = renderToStaticMarkup(React.createElement(LeadTransitionHistory, { workspaceId: 'ws', transitions: transitions.slice(0, 3), loadLimit: 20 }))
  assert.doesNotMatch(few, /Showing|loaded/)
})

const summary = (index: number, metrics: Partial<NonNullable<WorkspaceSummary['metrics']>>): WorkspaceSummary => ({
  workspace: { id: `ws-${index}`, title: `Workspace ${index}`, status: 'paused', leadState: 'vacant' },
  agentCount: 0,
  metrics: { executing: 0, stalled: 0, awaitingEvidence: 0, unobserved: 0, asOf: `2026-10-10T10:${String(10 + index).padStart(2, '0')}:00.000Z`, lastEvidenceAt: `2026-10-0${1 + (index % 9)}T00:00:00.000Z`, ...metrics }
} as unknown as WorkspaceSummary)

test('the Cockpit workspace matrix pages its rows, keeps idle rows to one line and states As of once', async () => {
  const summaries = Array.from({ length: 30 }, (_, index) => summary(index, index === 0 ? { executing: 2, stalled: 1, awaitingEvidence: 3, lastEvidenceAt: '2026-10-10T11:00:00.000Z' } : {}))
  const m = await mount(
    React.createElement(WorkspaceMatrix, { namespace: 'work', attention: undefined, onOpenWorkspace: () => {} }),
    () => ({ ok: true, namespace: 'work', summaries })
  )
  try {
    const rows = m.doc.querySelectorAll('.cockpit-matrix-row')
    assert.equal(rows.length, WORKSPACE_MATRIX_PAGE_SIZE)
    const busy = [...rows].find((row) => row.querySelector('td')!.textContent === 'Workspace 0')!
    assert.match(busy.textContent!, /2 executing · 1 stalled/)
    assert.match(busy.textContent!, /3 awaiting evidence · 0 unobserved/, 'degraded state stays visible')
    const idle = [...rows].filter((row) => row.querySelectorAll('td')[4].textContent === 'Idle')
    assert.equal(idle.length, WORKSPACE_MATRIX_PAGE_SIZE - 1, 'idle rows are a single word, not three lines of zeros')
    assert.equal(m.doc.querySelectorAll('tbody .task-metric-detail').length, 1)
    assert.doesNotMatch(m.doc.querySelector('tbody')!.textContent!, /As of/)
    assert.equal((m.doc.querySelector('.cockpit-pane-head')!.textContent!.match(/As of/g) || []).length, 1)
    assert.match(m.doc.querySelector('[role="status"]')!.textContent!, /Showing 25 of 30 workspaces · 5 more/)
    await act(async () => buttonByText(m.doc, /^Show 5 more$/)!.click())
    assert.equal(m.doc.querySelectorAll('.cockpit-matrix-row').length, 30)
    assert.ok(m.doc.activeElement === m.doc.querySelectorAll('.cockpit-matrix-row')[25], 'focus lands on the first revealed row')
  } finally {
    await m.close()
  }
})

test('the full Needs you view starts with the most urgent decisions and never implies there is nothing more', async () => {
  const signals = Array.from({ length: 23 }, (_, index) => ({
    id: `s-${index}`, workspaceId: 'ws-a', category: 'blocked_task', severity: index === 22 ? 'critical' : 'medium',
    subject: { kind: 'task', id: `task-${index}`, label: `Task ${index}` }, reason: 'reason',
    detectedAt: '2026-10-10T10:00:00.000Z', taskId: `task-${index}`, requiresOperator: true, leadActionable: false,
    requestedAction: `Decide ${index}`
  }) as unknown as AttentionSignal)
  const scope = new Set(signals.map((signal) => signal.taskId!))
  const m = await mount(
    React.createElement(OperatorActionInbox, {
      namespace: 'work', scopeWorkspaceId: 'ws-a', onSelect: () => {}, onOpenTask: () => {}, onNavigate: () => {},
      focus: { kind: 'operator', scopeTaskIds: scope }
    }),
    (url) => url.includes('/api/attention') ? { signals } : {}
  )
  try {
    const items = m.doc.querySelectorAll('.operator-inbox-item')
    assert.equal(items.length, INBOX_FOCUS_PAGE_SIZE)
    assert.match(items[0].textContent!, /Decide 22/, 'the critical decision is on the first page')
    assert.match(m.doc.querySelector('h4')!.textContent!, /Needs you \(23\)/, 'the heading keeps the true total')
    assert.match(m.doc.querySelector('[role="status"]')!.textContent!, /Showing 10 of 23 decisions · 13 more/)
    await act(async () => buttonByText(m.doc, /^Show all 23$/)!.click())
    assert.equal(m.doc.querySelectorAll('.operator-inbox-item').length, 23)
    assert.ok(m.doc.querySelectorAll('.operator-inbox-item')[10].contains(m.doc.activeElement), 'focus moves into the first revealed decision')
  } finally {
    await m.close()
  }
})

test('a different Needs you list starts at the first page; a refresh of the same list keeps what was revealed', async () => {
  // Review finding 09f2cac5: the expanded limit carried over when the view or release scope changed.
  const signal = (id: string, lead: boolean) => ({
    id: `s-${id}`, workspaceId: 'ws-a', category: 'blocked_task', severity: 'medium',
    subject: { kind: 'task', id, label: `Task ${id}` }, reason: 'reason', detectedAt: '2026-10-10T10:00:00.000Z',
    taskId: id, requiresOperator: !lead, leadActionable: lead, requestedAction: `Decide ${id}`
  }) as unknown as AttentionSignal
  const ids = (prefix: string) => Array.from({ length: 23 }, (_, index) => `${prefix}-${index}`)
  const signals = [...ids('a').map((id) => signal(id, false)), ...ids('b').map((id) => signal(id, false)), ...ids('a').map((id) => signal(`${id}-lead`, true))]
  const scopeA = new Set([...ids('a'), ...ids('a').map((id) => `${id}-lead`)])
  const inbox = (kind: 'operator' | 'lead', scopeTaskIds: ReadonlySet<string>) => React.createElement(ToastProvider, null,
    React.createElement(OperatorActionInbox, {
      namespace: 'work', scopeWorkspaceId: 'ws-a', onSelect: () => {}, onOpenTask: () => {}, onNavigate: () => {},
      focus: { kind, scopeTaskIds }
    }))
  const m = await mount((inbox('operator', scopeA).props as { children: React.ReactElement }).children, (url) => url.includes('/api/attention') ? { signals } : {})
  const shown = () => m.doc.querySelectorAll('.operator-inbox-item').length
  try {
    await act(async () => buttonByText(m.doc, /^Show all 23$/)!.click())
    assert.equal(shown(), 23)

    await act(async () => m.root.render(inbox('operator', new Set(scopeA))))
    assert.equal(shown(), 23, 'the same list refreshed with an equal scope keeps its expansion')

    await act(async () => m.root.render(inbox('lead', scopeA)))
    assert.equal(shown(), INBOX_FOCUS_PAGE_SIZE, 'switching to Lead is handling starts at the first page')

    await act(async () => m.root.render(inbox('operator', new Set(ids('b')))))
    assert.equal(shown(), INBOX_FOCUS_PAGE_SIZE, 'a different release scope starts at the first page')
    assert.match(m.doc.querySelector('[role="status"]')!.textContent!, /Showing 10 of 23 decisions/)
  } finally {
    await m.close()
  }
})

test('the Releases tree starts at the first page when its result set changes', async () => {
  const props = (listIdentity: string) => ({
    tasks: releaseTasks, releases: [], selectedRootIds: [], onToggleRoot: () => {}, collapsedRootIds: [], onToggleCollapsed: () => {},
    listIdentity, onSelectTask: () => {}
  })
  const m = await mount(React.createElement(ReleaseHierarchyList, props('r1')))
  const roots = () => m.doc.querySelectorAll('.release-hierarchy-row.depth-0').length
  try {
    await act(async () => buttonByText(m.doc, /^Show all 30$/)!.click())
    assert.equal(roots(), 30)
    await act(async () => m.root.render(React.createElement(ToastProvider, null, React.createElement(ReleaseHierarchyList, props('r1')))))
    assert.equal(roots(), 30, 'a refresh of the same filter keeps the expansion')
    await act(async () => m.root.render(React.createElement(ToastProvider, null, React.createElement(ReleaseHierarchyList, props('backlog')))))
    assert.equal(roots(), RELEASE_ROW_BUDGET / 2)
  } finally {
    await m.close()
  }
})

test('a list can start collapsed to a summary and reveal its items with focus on the first one', async () => {
  // The roster's terminal sessions start at zero items with their status counts (task fdf8f1c2).
  const items = ['active', 'stale', 'dead']
  const m = await mount(React.createElement(BoundedItems<string>, {
    identity: 'sessions:ws', items, pageSize: 3, initial: 0, noun: 'terminal sessions', note: '1 active · 1 stale · 1 dead',
    render: (item) => React.createElement('article', null, React.createElement('button', null, item))
  }))
  try {
    assert.equal(m.doc.querySelectorAll('article').length, 0)
    assert.match(m.doc.querySelector('[role="status"]')!.textContent!, /^Showing 0 of 3 terminal sessions · 3 more · 1 active · 1 stale · 1 dead$/)
    await act(async () => buttonByText(m.doc, /^Show 3 more$/)!.click())
    assert.equal(m.doc.querySelectorAll('article').length, 3)
    assert.equal(m.doc.activeElement?.textContent, 'active')
  } finally {
    await m.close()
  }
})
