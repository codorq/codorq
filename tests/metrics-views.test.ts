import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { MetricsCompletion, MetricsViews } from '../web/src/workspaces/MetricsViews.js'
import { metricsTaskParams, metricsViewParams, readMetricsView, REMAINING_STATUSES } from '../web/src/workspaces/metrics-view.js'
import { resolveDestinationLocation } from '../web/src/shared/navigation.js'
import { FLOW_STAGES, executableLeaves, projectFlowKpis } from '../src/core/task-metrics.js'
import { buildTaskQueryContext, filterAndSortTasks, taskTriageStateFromUrl } from '../web/src/tasks/taskQuery.js'
import { projectReleaseReport } from '../web/src/cockpit/release-report-model.js'
import { ReleaseReport, ReleaseReportNotices } from '../web/src/cockpit/release-status-report.js'
import type { TaskNode } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React
const task = (id: string, status: TaskNode['status'], extra: Partial<TaskNode> = {}): TaskNode => ({
  id, status, listId: 'work::workspace-owned', title: id, priority: 2, complexity: 1,
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', dependsOn: [], blockedBy: [], isReady: true, ...extra
})
const search = '?workspaceId=owned&group=group-a&release=r1&activeWithin=24h&metricsView=flow&taskQuery=hidden&taskStatus=blocked&taskExcludeTags=demo&taskTimeRange=1h&taskAgent=other&taskId=stale'
const destination = () => ({ href: '#tasks', go() {} })

test('completion and remaining drilldowns reproduce the full-graph leaf cohort with inherited filters cleared', () => {
  const tasks = [task('parent', 'done'), task('outside', 'ready', { metadata: { parentTaskId: 'parent' } }),
    task('done', 'done', { tags: ['demo'] }), task('local', 'done', { metadata: { completionPolicy: 'non_git' } }),
    task('tested', 'tested'), task('draft', 'draft'), task('blocked', 'blocked'), task('cancelled', 'cancelled')]
  const ids = new Set(['parent', 'done', 'local', 'tested', 'draft', 'blocked', 'cancelled'])
  const flow = projectFlowKpis(tasks, ids)
  assert.deepEqual([flow.done, flow.leafTotal, flow.donePercent], [2, 5, 40])
  const context = buildTaskQueryContext({ tasks, dependencies: [] })
  for (const [statuses, expected] of [[FLOW_STAGES.done, 2], [REMAINING_STATUSES, 3], [FLOW_STAGES.tested, 1]] as const) {
    const params = metricsTaskParams(search, 'owned', 'r1', statuses)
    const current = new URL(`http://localhost/app${search}#home/metrics`)
    const navigated = resolveDestinationLocation(current, 'tasks', { params }).url
    const state = taskTriageStateFromUrl(navigated)
    assert.equal(state.query, '')
    assert.equal(state.timeRange, 'all')
    assert.deepEqual(state.agents, [])
    const rows = filterAndSortTasks(tasks, context, state).filter(row => ids.has(row.id))
    assert.equal(rows.length, expected)
    assert.equal(params.get('activeWithin'), '24h')
    assert.equal(params.get('group'), 'group-a')
    assert.equal(params.get('release'), 'r1')
    assert.equal(params.get('taskExcludeTags'), 'all')
    assert.equal(params.get('taskId'), null)
  }
  assert.equal(executableLeaves(tasks).some(row => row.id === 'parent'), false)
  const markup = renderToStaticMarkup(React.createElement(MetricsCompletion, { flow, destination }))
  assert.match(markup, /2 \/ 5 complete.*40%.*3 remaining/s)
  assert.match(markup, /1 tested, awaiting delivery/)
  assert.match(markup, /Blocked; finish estimate unavailable/)
})

test('empty, missing, complete, and stale task data cannot invent a percentage or finish date', () => {
  const render = (tasks: TaskNode[] | undefined, stale = false) => renderToStaticMarkup(React.createElement(MetricsCompletion, {
    flow: tasks ? projectFlowKpis(tasks) : undefined, destination, stale
  }))
  const empty = render([])
  assert.match(empty, /No tasks in this scope/)
  assert.doesNotMatch(empty, /0%|<progress/)
  assert.match(render(undefined), /Completion data unavailable/)
  assert.doesNotMatch(render(undefined), /0 remaining|0%/)
  assert.match(render([task('done', 'done')]), /All tasks recorded complete. Delivery verification remains separate/)
  assert.match(render([task('done', 'done')], true), /Unavailable: task data is stale/)
})

test('URL tab state preserves scope and time and unknown view falls back to Overview', () => {
  const params = metricsViewParams(search, 'delivery')
  assert.equal(readMetricsView(params.toString()), 'delivery')
  for (const key of ['workspaceId', 'group', 'release', 'activeWithin']) assert.equal(params.get(key), new URLSearchParams(search).get(key))
  assert.equal(readMetricsView('?metricsView=unknown'), 'overview')
})

test('delivery keeps non-Git completion and missing Git evidence distinct from tested remaining work', () => {
  const model = projectReleaseReport([task('local', 'done', { metadata: { completionPolicy: 'non_git' } }),
    task('legacy', 'done'), task('tested', 'tested')], { namespace: 'work' })
  const markup = renderToStaticMarkup(React.createElement(ReleaseReport, { model, state: 'ready', full: true,
    scopeLabel: 'Owned', onRetry() {}, taskLink: id => ({ href: `#tasks/${id}`, onClick() {} }) }))
  assert.match(markup, /1 tested, awaiting delivery/)
  assert.match(markup, /2 recorded complete \(1 local\/non-repository\)/)
  assert.match(markup, /1 historical completion records without complete delivery proof/)
  assert.match(markup, /Current main and live version need fresh verification/)
})

test('tab keys, URL restoration, reload, global hold notices and explicit task refresh work without polling', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: `http://localhost/app${search}#home/metrics` })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[key as 'window'] })
  const root = createRoot(dom.window.document.getElementById('root')!)
  const model = projectReleaseReport([], { namespace: 'work' })
  model.holds.push({ id: 'owned', title: 'Owned workspace', status: 'paused', next: 'Operator to resume' })
  let refreshes = 0
  const props = {
    notices: React.createElement(ReleaseReportNotices, { model, state: 'stale' as const, error: 'Delivery fetch failed', onRetry() {} }),
    overview: 'completion-content', delivery: 'delivery-content', flow: 'flow-content',
    asOf: '2020-01-01T00:00:00Z', refreshing: false, onRefresh() { refreshes += 1 }
  }
  const doc = dom.window.document
  const selected = () => doc.querySelector('[role="tab"][aria-selected="true"]') as HTMLButtonElement
  try {
    await act(async () => root.render(React.createElement(MetricsViews, props)))
    assert.equal(selected().textContent, 'Flow & quality')
    assert.equal(doc.querySelectorAll('[role="tab"]').length, 3)
    assert.equal(doc.querySelectorAll('[role="tabpanel"]:not([hidden])').length, 1)
    await act(async () => selected().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true })))
    assert.equal(selected().textContent, 'Overview')
    assert.equal(doc.activeElement, selected())
    assert.match(doc.querySelector('.metrics-report-notices')!.textContent!, /Owned workspace: paused/)
    assert.match(doc.body.textContent!, /Task data is stale/)
    const historyBefore = dom.window.history.length
    const deliveryTab = doc.querySelector<HTMLButtonElement>('#metrics-tab-delivery')!
    await act(async () => {
      selected().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      // JSDOM does not synthesize Enter's native button click. Activate the same button
      // before React commits, then again below, just as Enter/click can reselect it.
      deliveryTab.click()
    })
    assert.equal(selected().textContent, 'Delivery')
    assert.equal(dom.window.history.length, historyBefore + 1, 'automatic selection plus activation adds one entry')
    await act(async () => deliveryTab.click())
    assert.equal(dom.window.history.length, historyBefore + 1, 'reselecting the current tab adds no entry')
    assert.equal(new URL(dom.window.location.href).searchParams.get('activeWithin'), '24h')
    assert.match(doc.querySelector('.metrics-report-notices')!.textContent!, /Delivery fetch failed/)
    assert.equal(readMetricsView(dom.window.location.search), 'delivery')
    await act(async () => root.render(React.createElement(MetricsViews, { ...props, key: 'reload' })))
    assert.equal(selected().textContent, 'Delivery', 'a remount restores the URL view')
    const restored = metricsViewParams(dom.window.location.search, 'flow')
    dom.window.history.replaceState(null, '', `/app?${restored}#home/metrics`)
    await act(async () => dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate')))
    assert.equal(selected().textContent, 'Flow & quality', 'history entries restore the selected tab')
    await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === 'Refresh task data')!.click())
    assert.equal(refreshes, 1)
    assert.match(doc.querySelector('.metrics-report-notices')!.textContent!, /Owned workspace: paused/)
  } finally {
    await act(async () => root.unmount())
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
})
