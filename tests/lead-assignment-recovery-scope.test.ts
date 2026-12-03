import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isRecoverableAssignmentStatus,
  remapStatusAfterAssignmentRecovery
} from '../src/core/task-stage-routing.js'
import { TASK_GRAPH_ACTIVE_SPRINT_STATUSES } from '../src/core/task-graph-portfolio.js'

// AC4: the statuses a task can actually be stranded in must be recoverable. The old gate allowed
// only the three active ones, which excluded every post-handoff state — the states where an actor
// has stopped working and therefore where stranding happens.
test('AC4: assignmentRecovery accepts the statuses a task can be stranded in', () => {
  for (const status of ['in_progress', 'review_in_progress', 'qa_in_progress', 'blocked', 'qa_failed', 'changes_required'] as const) {
    assert.equal(isRecoverableAssignmentStatus(status), true, `${status} must be recoverable`)
  }
})

test('only terminal states stay outside recovery', () => {
  for (const status of ['draft', 'done', 'cancelled'] as const) {
    assert.equal(isRecoverableAssignmentStatus(status), false, `${status} cannot strand live work`)
  }
})

// The catch-22 in task ffd4c38e: leadView.staleAssignments presents a task to the lead as work to
// clear whenever it holds an assignment on a non-live agent. If recovery refuses any status that
// surface can emit, the lead is shown an action that cannot be performed. This pins the two sets
// together so they cannot drift apart again.
test('ffd4c38e: every status leadView.staleAssignments can surface is recoverable', () => {
  for (const status of TASK_GRAPH_ACTIVE_SPRINT_STATUSES) {
    assert.equal(
      isRecoverableAssignmentStatus(status),
      true,
      `${status} is surfaced as a stale assignment, so a lead must be able to recover it`
    )
  }
})

// A ready task pinned to a dead agent is not self-healing: idle-fill only offers UNASSIGNED ready
// work, so the scheduler skips it and nothing else moves it.
test('ffd4c38e: ready-queue states holding a dead assignment are recoverable', () => {
  for (const status of ['ready', 'ready_for_review', 'ready_for_qa'] as const) {
    assert.equal(isRecoverableAssignmentStatus(status), true, `${status} must be recoverable`)
  }
})

// AC6: recovery must not destroy evidence. The refused workaround was blocked -> in_progress ->
// blocked, which writes a false transition into the audit trail.
test('AC6: recovering a newly-allowed status preserves that status', () => {
  for (const status of ['blocked', 'qa_failed', 'changes_required'] as const) {
    assert.equal(remapStatusAfterAssignmentRecovery(status, true), status, `${status} must survive recovery unchanged`)
  }
})

test('AC6: active statuses still fall back to their queue state, unchanged behaviour', () => {
  assert.equal(remapStatusAfterAssignmentRecovery('in_progress', true), 'ready')
  assert.equal(remapStatusAfterAssignmentRecovery('review_in_progress', true), 'ready_for_review')
  assert.equal(remapStatusAfterAssignmentRecovery('qa_in_progress', true), 'ready_for_qa')
})
