import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OPERATOR_FEED_ACTIVE_WINDOW_MS,
  collectFeedTaskIds,
  partitionOperatorFeed,
  type OperatorFeedRow
} from '../src/core/operator-feed.js'

const NOW = Date.parse('2026-09-02T20:00:00.000Z')

function row(overrides: Partial<OperatorFeedRow> & { minutesAgo: number }): OperatorFeedRow {
  const { minutesAgo, ...rest } = overrides
  return {
    topic: 'workspace/ws1/instructions',
    sender: 'codorq-integrity-guard',
    message: 'alert',
    timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(),
    ...rest
  }
}

test('stale_in_progress alert is active only while the task is still in_progress', () => {
  const rows = [
    row({ minutesAgo: 5, metadata: { kind: 'stale_in_progress', taskId: 't-live' } }),
    row({ minutesAgo: 5, metadata: { kind: 'stale_in_progress', taskId: 't-moved' } })
  ]
  const states = new Map([
    ['t-live', { status: 'in_progress' }],
    ['t-moved', { status: 'ready_for_review' }]
  ])
  const { active, history } = partitionOperatorFeed(rows, states, { now: NOW })
  assert.deepEqual(active.map((a) => a.metadata?.taskId), ['t-live'])
  assert.equal(active[0].alert.taskStatus, 'in_progress')
  assert.equal(history.length, 2, 'history keeps every row')
})

test('repeated alerts for the same task and cause collapse to one active alert', () => {
  const rows = [
    row({ minutesAgo: 60, metadata: { kind: 'stale_in_progress', taskId: 't1' } }),
    row({ minutesAgo: 30, metadata: { kind: 'stale_in_progress', taskId: 't1' } }),
    row({ minutesAgo: 10, metadata: { kind: 'stale_in_progress', taskId: 't1' } }),
    row({ minutesAgo: 10, metadata: { kind: 'worktree_discipline_warning', taskId: 't1' } })
  ]
  const states = new Map([['t1', { status: 'in_progress' }]])
  const { active } = partitionOperatorFeed(rows, states, { now: NOW })
  assert.equal(active.length, 1, 'worktree warning is not current for an in_progress task')
  assert.equal(active[0].alert.key, 'stale_in_progress:task:t1')
  assert.equal(active[0].alert.supersededCount, 2)
  assert.equal(active[0].timestamp, rows[2].timestamp, 'the newest row wins')
})

test('an older repeat never resurfaces once the newest row for that cause is resolved', () => {
  const rows = [
    row({ minutesAgo: 20, metadata: { kind: 'approval', approval: { id: 'a1' } } }),
    row({ minutesAgo: 5, metadata: { kind: 'approval', approval: { id: 'a1', resolved: true } } })
  ]
  const { active } = partitionOperatorFeed(rows, new Map(), { now: NOW })
  assert.equal(active.length, 0)
})

test('terminal, unknown and expired task alerts are history, not active', () => {
  // Integrity refusals: only those reach the active feed (task 36c01e9f), so the lifecycle rules apply.
  const integrity = { kind: 'workflow_alert', error: 'Agent dev cannot review their own implementation for task t.' }
  const rows = [
    row({ minutesAgo: 5, metadata: { ...integrity, taskId: 't-done' } }),
    row({ minutesAgo: 5, metadata: { ...integrity, taskId: 't-cancelled' } }),
    row({ minutesAgo: 5, metadata: { ...integrity, taskId: 't-unknown' } }),
    row({ minutesAgo: OPERATOR_FEED_ACTIVE_WINDOW_MS / 60_000 + 1, metadata: { ...integrity, taskId: 't-open' } }),
    row({ minutesAgo: 5, metadata: { ...integrity, taskId: 't-current' } })
  ]
  const states = new Map([
    ['t-done', { status: 'done' }],
    ['t-cancelled', { status: 'cancelled' }],
    ['t-open', { status: 'in_progress' }],
    ['t-current', { status: 'in_progress' }]
  ])
  const { active, history } = partitionOperatorFeed(rows, states, { now: NOW })
  assert.deepEqual(active.map((a) => a.metadata?.taskId), ['t-current'])
  assert.equal(history.length, 5)
})

test('worktree discipline warnings clear once the task leaves review, assignments once started', () => {
  const rows = [
    row({ minutesAgo: 5, metadata: { kind: 'worktree_discipline_warning', taskId: 't-review' } }),
    row({ minutesAgo: 5, metadata: { kind: 'worktree_discipline_warning', taskId: 't-qa' } }),
    row({ minutesAgo: 5, sender: 'lead', metadata: { kind: 'assignment', taskId: 't-ready' } }),
    row({ minutesAgo: 5, sender: 'lead', metadata: { kind: 'assignment', taskId: 't-started' } })
  ]
  const states = new Map([
    ['t-review', { status: 'ready_for_review' }],
    ['t-qa', { status: 'ready_for_qa' }],
    ['t-ready', { status: 'ready' }],
    ['t-started', { status: 'in_progress' }]
  ])
  const { active } = partitionOperatorFeed(rows, states, { now: NOW })
  assert.deepEqual(active.map((a) => a.metadata?.taskId).sort(), ['t-ready', 't-review'])
})

test('task-less instructions without an operator destination stay in history', () => {
  const rows = [
    row({ minutesAgo: 3, sender: 'human', message: 'Please focus on release' }),
    row({ minutesAgo: 8, sender: 'human', message: 'Earlier note' }),
    row({ minutesAgo: 3, sender: 'lead', message: 'Routing note' }),
    row({ minutesAgo: 60 * 48, sender: 'human', message: 'Two days old' })
  ]
  const { active, history } = partitionOperatorFeed(rows, new Map(), { now: NOW })
  assert.deepEqual(active, [])
  assert.equal(history.length, 4)
})

test('collectFeedTaskIds returns each referenced task once', () => {
  const rows = [
    row({ minutesAgo: 1, metadata: { taskId: 'a' } }),
    row({ minutesAgo: 2, metadata: { taskId: 'a' } }),
    row({ minutesAgo: 3, metadata: { taskId: 'b' } }),
    row({ minutesAgo: 4 })
  ]
  assert.deepEqual(collectFeedTaskIds(rows).sort(), ['a', 'b'])
})
