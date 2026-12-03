import test from 'node:test'
import assert from 'node:assert/strict'
import {
  remapStatusForStagePreservingRecovery,
  planAssignmentRecovery
} from '../src/core/dispatcher/recovery.js'
import type { TaskStatus } from '../src/tasks/status.js'

test('stage-preserving recovery map demotes each active stage to its ready-stage', () => {
  assert.equal(remapStatusForStagePreservingRecovery('in_progress'), 'ready')
  assert.equal(remapStatusForStagePreservingRecovery('review_in_progress'), 'ready_for_review')
  assert.equal(remapStatusForStagePreservingRecovery('qa_in_progress'), 'ready_for_qa')
})

test('stage-preserving recovery map leaves non-active and terminal statuses unchanged', () => {
  const unchanged: TaskStatus[] = [
    'draft',
    'ready',
    'blocked',
    'ready_for_review',
    'changes_required',
    'ready_for_qa',
    'qa_failed',
    'done',
    'cancelled'
  ]
  for (const status of unchanged) {
    assert.equal(remapStatusForStagePreservingRecovery(status), status, `${status} must be unchanged`)
  }
})

test('stage-preserving recovery map is idempotent (applying twice equals once)', () => {
  const all: TaskStatus[] = [
    'draft', 'ready', 'in_progress', 'blocked', 'ready_for_review', 'review_in_progress',
    'changes_required', 'ready_for_qa', 'qa_in_progress', 'qa_failed', 'done', 'cancelled'
  ]
  for (const status of all) {
    const once = remapStatusForStagePreservingRecovery(status)
    const twice = remapStatusForStagePreservingRecovery(once)
    assert.equal(twice, once, `${status} -> ${once} must be a fixed point`)
  }
})

test('planAssignmentRecovery is a no-op when the agent still retains its pin', () => {
  const plan = planAssignmentRecovery({
    taskId: 't1',
    status: 'in_progress',
    assignedAgentId: 'claude-1',
    agentRetained: true
  })
  assert.equal(plan.changed, false)
  assert.equal(plan.clearPin, false)
  assert.equal(plan.toStatus, 'in_progress')
  assert.equal(plan.recoveredFromAgentId, undefined)
})

test('planAssignmentRecovery is a no-op when there is no pin to release', () => {
  const plan = planAssignmentRecovery({
    taskId: 't1',
    status: 'in_progress',
    assignedAgentId: undefined,
    agentRetained: false
  })
  assert.equal(plan.changed, false)
  assert.equal(plan.clearPin, false)
})

test('planAssignmentRecovery clears the pin and stage-demotes a lost dev assignment', () => {
  const plan = planAssignmentRecovery({
    taskId: 't1',
    status: 'in_progress',
    assignedAgentId: 'claude-1',
    agentRetained: false
  })
  assert.equal(plan.changed, true)
  assert.equal(plan.clearPin, true)
  assert.equal(plan.fromStatus, 'in_progress')
  assert.equal(plan.toStatus, 'ready')
  assert.equal(plan.recoveredFromAgentId, 'claude-1')
})

test('dead reviewer returns the task to ready_for_review, not ready', () => {
  const plan = planAssignmentRecovery({
    taskId: 't2',
    status: 'review_in_progress',
    assignedAgentId: 'codex-9',
    agentRetained: false
  })
  assert.equal(plan.toStatus, 'ready_for_review')
  assert.equal(plan.clearPin, true)
})

test('dead QA returns the task to ready_for_qa, not ready', () => {
  const plan = planAssignmentRecovery({
    taskId: 't3',
    status: 'qa_in_progress',
    assignedAgentId: 'gemini-2',
    agentRetained: false
  })
  assert.equal(plan.toStatus, 'ready_for_qa')
  assert.equal(plan.clearPin, true)
})

test('recovery never selects a replacement agent (no same-family reassignment)', () => {
  const plan = planAssignmentRecovery({
    taskId: 't4',
    status: 'in_progress',
    assignedAgentId: 'claude-1',
    agentRetained: false
  })
  // The plan exposes only pin-clear + stage demotion; selecting the next agent
  // is the dispatcher's job, gated by eligibility/SoD. Recovery must not carry a
  // replacement or reassignment field.
  assert.deepEqual(Object.keys(plan).sort(), [
    'changed', 'clearPin', 'fromStatus', 'recoveredFromAgentId', 'taskId', 'toStatus'
  ])
  const bag = plan as unknown as Record<string, unknown>
  assert.equal(bag.assignedAgentId, undefined)
  assert.equal(bag.assignmentRecoveredTo, undefined)
})

test('applying a recovery plan then re-running yields a no-op (idempotent, no double-stamp)', () => {
  const first = planAssignmentRecovery({
    taskId: 't5',
    status: 'review_in_progress',
    assignedAgentId: 'codex-9',
    agentRetained: false
  })
  // Caller applies: pin cleared, status -> first.toStatus.
  const second = planAssignmentRecovery({
    taskId: 't5',
    status: first.toStatus,
    assignedAgentId: undefined,
    agentRetained: false
  })
  assert.equal(second.changed, false)
  assert.equal(second.recoveredFromAgentId, undefined)
})
