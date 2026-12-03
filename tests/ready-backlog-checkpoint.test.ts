import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decideReadyBacklogCheckpoint,
  READY_BACKLOG_CHECKPOINT_DEBOUNCE_MS,
  type ReadyBacklogCheckpointTaskView
} from '../src/core/ready-backlog-checkpoint.js'

const NOW = Date.parse('2026-07-20T06:00:00.000Z')
const draft = (): ReadyBacklogCheckpointTaskView => ({ status: 'draft', metadata: { kind: 'work' } })
const inflight = (status: ReadyBacklogCheckpointTaskView['status']): ReadyBacklogCheckpointTaskView => ({
  status,
  metadata: { kind: 'work' }
})
const checkpoint = (
  status: ReadyBacklogCheckpointTaskView['status'],
  updatedAt?: string
): ReadyBacklogCheckpointTaskView => ({
  status,
  updatedAt,
  metadata: { kind: 'ready_backlog_checkpoint' }
})

test('suppresses the checkpoint when actionable work is in flight downstream', () => {
  for (const status of ['in_progress', 'review_in_progress', 'ready_for_review', 'ready_for_qa', 'qa_in_progress'] as const) {
    const decision = decideReadyBacklogCheckpoint({ tasks: [draft(), inflight(status)], now: NOW })
    assert.deepEqual(decision, { action: 'suppress', reason: 'pipeline_in_flight' }, `status ${status} should suppress`)
  }
})

test('creates exactly one checkpoint when the pipeline is genuinely starved', () => {
  // Only draft/blocked backlog exists — nothing in flight anywhere.
  const decision = decideReadyBacklogCheckpoint({
    tasks: [draft(), { status: 'blocked', metadata: { kind: 'work' } }],
    now: NOW
  })
  assert.deepEqual(decision, { action: 'create' })
})

test('debounces a fresh checkpoint right after one was cancelled', () => {
  const justCancelled = checkpoint('cancelled', new Date(NOW - 60_000).toISOString())
  const decision = decideReadyBacklogCheckpoint({ tasks: [draft(), justCancelled], now: NOW })
  assert.deepEqual(decision, { action: 'suppress', reason: 'recently_cancelled_debounce' })
})

test('creates again once the debounce window has elapsed since cancellation', () => {
  const staleCancelled = checkpoint('cancelled', new Date(NOW - (READY_BACKLOG_CHECKPOINT_DEBOUNCE_MS + 60_000)).toISOString())
  const decision = decideReadyBacklogCheckpoint({ tasks: [draft(), staleCancelled], now: NOW })
  assert.deepEqual(decision, { action: 'create' })
})

test('pipeline_in_flight takes precedence over the cancellation debounce', () => {
  const justCancelled = checkpoint('cancelled', new Date(NOW - 60_000).toISOString())
  const decision = decideReadyBacklogCheckpoint({ tasks: [inflight('qa_in_progress'), justCancelled], now: NOW })
  assert.deepEqual(decision, { action: 'suppress', reason: 'pipeline_in_flight' })
})

test('a cancelled checkpoint is not itself counted as in-flight work', () => {
  const decision = decideReadyBacklogCheckpoint({
    tasks: [draft(), checkpoint('cancelled', new Date(NOW - (READY_BACKLOG_CHECKPOINT_DEBOUNCE_MS + 1).valueOf()).toISOString())],
    now: NOW
  })
  assert.equal(decision.action, 'create')
})
