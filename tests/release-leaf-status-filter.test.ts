import test from 'node:test'
import assert from 'node:assert/strict'
import { applyReleaseTriage, buildHierarchyRows, type HierarchyTask } from '../web/src/tasks/releaseHelpers.js'

// Task 6fc6d62c (D3): a status drilldown into a release shows the matching leaves, with the
// ancestors they need for orientation marked as context, never every descendant of a group that
// happens to contain one match.

const ROOT: HierarchyTask = { id: 'root', title: 'Release summary', status: 'in_progress', isSummaryTask: true }
const MID: HierarchyTask = { id: 'mid', title: 'Nested summary', status: 'ready', isSummaryTask: true, summaryTaskId: 'root' }
const BLOCKED_LEAF: HierarchyTask = { id: 'leaf-blocked', title: 'Blocked leaf', status: 'blocked', summaryTaskId: 'mid' }
const DONE_LEAF: HierarchyTask = { id: 'leaf-done', title: 'Done leaf', status: 'done', summaryTaskId: 'mid' }
const READY_LEAF: HierarchyTask = { id: 'leaf-ready', title: 'Ready leaf', status: 'ready', summaryTaskId: 'root' }
const OTHER_ROOT: HierarchyTask = { id: 'other', title: 'Unrelated summary', status: 'ready', isSummaryTask: true }
const OTHER_LEAF: HierarchyTask = { id: 'other-leaf', title: 'Unrelated ready leaf', status: 'ready', summaryTaskId: 'other' }
const ALL = [ROOT, MID, BLOCKED_LEAF, DONE_LEAF, READY_LEAF, OTHER_ROOT, OTHER_LEAF]

test('a blocked drilldown keeps only the blocked leaf and its ancestors as context, ancestors first', () => {
  const result = applyReleaseTriage(ALL, ['leaf-blocked'], { leafOnly: true })
  assert.deepEqual(
    result.map((task) => `${task.id}${task.contextOnly ? ':context' : ''}`),
    ['root:context', 'mid:context', 'leaf-blocked'],
    'a context ancestor renders before the leaf it explains, never after it'
  )
  assert.equal(result.some((task) => task.id === 'leaf-done'), false, 'a sibling that misses the filter is not dragged in')
  assert.equal(result.some((task) => task.id === 'other'), false, 'a group with no match disappears')
})

test('a matching ancestor is a match, not context, and its non-matching descendants stay out', () => {
  const result = applyReleaseTriage(ALL, ['root', 'leaf-ready'], { leafOnly: true })
  const byId = new Map(result.map((task) => [task.id, task]))
  assert.equal(byId.get('root')?.contextOnly, undefined, 'the root matched on its own')
  assert.equal(byId.get('leaf-ready')?.contextOnly, undefined)
  assert.equal(byId.has('leaf-blocked'), false)
  assert.equal(byId.has('mid'), false, 'an intermediate summary with no matching descendant is not shown')
})

test('hierarchy rows count only matching children and keep the root first', () => {
  const result = applyReleaseTriage(ALL, ['leaf-blocked', 'leaf-done'], { leafOnly: true })
  const rows = buildHierarchyRows(result)
  assert.equal(rows[0]?.task.id, 'root')
  assert.equal(rows[0]?.task.contextOnly, true)
  const matching = rows.filter((row) => !row.isRoot && !row.task.contextOnly).map((row) => row.task.id).sort()
  assert.deepEqual(matching, ['leaf-blocked', 'leaf-done'])
  assert.equal(rows.find((row) => row.task.id === 'mid')?.task.contextOnly, true)
})

test('without an explicit status filter the default triage keeps a matching group whole, completed history included', () => {
  const result = applyReleaseTriage(ALL, ['leaf-ready', 'root'])
  assert.deepEqual(
    result.map((task) => task.id),
    ['root', 'leaf-ready', 'mid', 'leaf-blocked', 'leaf-done'],
    'the root leads, matches follow in triage order, then the rest of the group as history'
  )
  assert.equal(result.some((task) => task.contextOnly), false, 'nothing is context in default mode')
  assert.equal(result.some((task) => task.id === 'other'), false, 'a group with no match still disappears')
})
