import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReleaseScopeBar, releaseScopeProgress } from '../web/src/tasks/ReleaseScopeBar.js'
import { reorderedIds, type HierarchyTask, type ReleaseSummary } from '../web/src/tasks/releaseHelpers.js'
import { ReleaseManagePanel } from '../web/src/tasks/ReleaseManagePanel.js'

;(globalThis as { React?: unknown }).React = React
const releases: ReleaseSummary[] = [
  { id: 'r2', name: 'Next release', rank: 3, state: 'planned', revision: 3 },
  { id: 'r0', name: 'Cancelled release', rank: 2, state: 'cancelled', revision: 2 },
  { id: 'r1', name: 'Current release', rank: 1, state: 'active', revision: 1, executionMode: 'open' }
]
const tasks: HierarchyTask[] = [
  { id: 'root', title: 'Summary', status: 'ready', releaseId: 'r1' },
  { id: 'complete', title: 'Completed leaf', status: 'done', summaryTaskId: 'root' },
  { id: 'qa', title: 'QA leaf', status: 'tested', summaryTaskId: 'root' },
  { id: 'cancelled', title: 'Cancelled leaf', status: 'cancelled', summaryTaskId: 'root' },
  { id: 'backlog', title: 'Backlog', status: 'ready' }
]
const noop = () => {}
const bar = (overrides: Partial<React.ComponentProps<typeof ReleaseScopeBar>> = {}) => renderToStaticMarkup(React.createElement(ReleaseScopeBar, {
  releases, tasks, filter: { kind: 'release', releaseId: 'r1' }, loading: false, error: '', onRetry: noop, onManage: noop, ...overrides
}))

test('the selected scope counts inherited executable leaves once, preserving tested separately from done', () => {
  const result = releaseScopeProgress(tasks, { kind: 'release', releaseId: 'r1' })
  assert.equal(result.leafTotal, 2)
  assert.equal(result.recordedComplete, 1)
  assert.equal(result.tested, 1)
  assert.equal(result.percentage, 50)
  assert.match(bar(), /1\/2 done · 50% · 1 tested/)
  assert.match(bar(), /Current release progress: 1 of 2 executable leaves/)
  assert.doesNotMatch(bar(), /<select/, 'scope selection remains solely in the shell')
  assert.equal(releaseScopeProgress(tasks, { kind: 'backlog' }).leafTotal, 1)
})

test('loading and unavailable releases never look like zero progress or an empty workspace', () => {
  for (const markup of [bar({ loading: true, releases: [] }), bar({ error: 'network failure', releases: [] })]) {
    assert.doesNotMatch(markup, /role="progressbar"|No releases in this workspace|No executable tasks/)
  }
  assert.match(bar({ error: 'network failure' }), /role="alert"/)
  assert.match(bar({ error: 'network failure' }), />Retry</)
  assert.match(bar({ releases: [], tasks: [], filter: { kind: 'all' } }), /No releases in this workspace yet/)
})

test('reordering uses rank and includes hidden cancelled releases', () => {
  assert.deepEqual(reorderedIds(releases, 'r2', -1), ['r1', 'r2', 'r0'])
  assert.deepEqual(reorderedIds(releases, 'r1', -1), ['r1', 'r0', 'r2'])
})

test('management is a modal action with no competing scope selector and no edits for closed releases', () => {
  const markup = renderToStaticMarkup(React.createElement(ReleaseManagePanel, {
    open: true, onClose: noop, releases, loading: false, error: '', onRetry: noop,
    showCancelled: true, onToggleCancelled: noop, busy: false, onReorder: noop, onUpdateExecutionMode: noop
  }))
  assert.match(markup, /role="dialog" aria-modal="true" aria-label="Manage releases"/)
  assert.match(markup, /Execution mode for Current release/)
  assert.doesNotMatch(markup, /Execution mode for Cancelled release/)
  assert.doesNotMatch(markup, /role="tablist"|aria-selected=/)
})
