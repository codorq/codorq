import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GHOST_WAKE_BLOCK_REASONS,
  buildIdleWakeAssignmentMetadata,
  describeSchedulerAssignmentRoleMismatch,
  formatNotDispatchableDetail,
  isGhostWakeBlocked
} from '../src/core/scheduler-assignment.js'
import type { AgentInstanceRecord, TaskRecord, WorkspaceIdleReportDiagnostic } from '../src/core/service.js'

const baseDiagnostic = {
  agentId: 'agent-1',
  displayName: 'cl-test-1',
  family: 'claude',
  roles: ['dev']
} as Omit<WorkspaceIdleReportDiagnostic, 'reason'>

test('isGhostWakeBlocked blocks evidence/ghost reasons and nothing else', () => {
  for (const reason of GHOST_WAKE_BLOCK_REASONS) {
    assert.equal(isGhostWakeBlocked({ ...baseDiagnostic, reason } as WorkspaceIdleReportDiagnostic), true)
  }
  assert.equal(isGhostWakeBlocked({ ...baseDiagnostic, reason: 'paused' } as WorkspaceIdleReportDiagnostic), false)
  assert.equal(isGhostWakeBlocked({ ...baseDiagnostic, reason: 'duplicate_identity' } as WorkspaceIdleReportDiagnostic), false)
  assert.equal(isGhostWakeBlocked(undefined), false)
})

test('formatNotDispatchableDetail includes details only when present', () => {
  assert.equal(
    formatNotDispatchableDetail({ reason: 'dead_pane', details: 'pane %7 gone' }),
    'not dispatchable: dead_pane (pane %7 gone)'
  )
  assert.equal(
    formatNotDispatchableDetail({ reason: 'stale_identity' }),
    'not dispatchable: stale_identity'
  )
})

test('describeSchedulerAssignmentRoleMismatch rejects incompatible ready roles', () => {
  const devReadyTask = {
    status: 'ready',
    metadata: { requiredRoles: ['dev'] }
  } as unknown as TaskRecord
  const reviewerQaAgent = { roles: ['reviewer', 'qa'] } as AgentInstanceRecord
  const devAgent = { roles: ['dev'] } as AgentInstanceRecord

  assert.match(
    describeSchedulerAssignmentRoleMismatch(devReadyTask, reviewerQaAgent) || '',
    /do not satisfy requiredRoles dev/
  )
  assert.equal(describeSchedulerAssignmentRoleMismatch(devReadyTask, devAgent), null)

  const reviewTask = {
    status: 'ready_for_review',
    metadata: { requiredRoles: ['dev'] }
  } as unknown as TaskRecord
  assert.equal(describeSchedulerAssignmentRoleMismatch(reviewTask, reviewerQaAgent), null)
  assert.match(
    describeSchedulerAssignmentRoleMismatch(reviewTask, devAgent) || '',
    /do not satisfy reviewer for ready_for_review/
  )
})

test('buildIdleWakeAssignmentMetadata pins the agent and preserves existing routing keys', () => {
  const task = {
    id: 'task-1',
    title: 'Review the guard',
    status: 'ready_for_review',
    metadata: {
      workspaceId: 'ws-1',
      routing: { assignmentReason: 'earlier reason', customKey: 'kept' }
    }
  } as unknown as TaskRecord
  const agent = { id: 'agent-1', displayName: 'cl-test-1' } as AgentInstanceRecord

  const metadata = buildIdleWakeAssignmentMetadata({ task, agent, reason: 'idle fill', now: '2026-06-11T00:00:00.000Z' })

  assert.equal(metadata.assignedAgentId, 'agent-1')
  assert.deepEqual(metadata.requiredRoles, ['reviewer'])
  const routing = metadata.routing as Record<string, unknown>
  assert.equal(routing.assignedAgentId, 'agent-1')
  assert.equal(routing.assignedDisplayName, 'cl-test-1')
  assert.equal(routing.claimMode, 'scheduler_idle_wake')
  assert.equal(routing.assignedReason, 'idle fill')
  assert.equal(routing.assignedAt, '2026-06-11T00:00:00.000Z')
  assert.equal(routing.customKey, 'kept')
  const decision = metadata.dispatchDecision as Record<string, unknown>
  assert.equal(decision.outcome, 'assigned')
  assert.equal(decision.taskTitle, 'Review the guard')
  assert.equal(decision.assignedAgentId, 'agent-1')
  assert.equal(decision.notes, 'idle fill')
  assert.equal((task.metadata!.routing as Record<string, unknown>).assignedAgentId, undefined, 'input task routing must not be mutated')
})

test('buildIdleWakeAssignmentMetadata falls back to agent id and omits requiredRoles without implied role', () => {
  const task = {
    id: 'task-2',
    title: 'Plain ready task',
    status: 'ready',
    metadata: {}
  } as unknown as TaskRecord
  const agent = { id: 'agent-2', displayName: '' } as AgentInstanceRecord

  const metadata = buildIdleWakeAssignmentMetadata({ task, agent, reason: 'idle fill', now: '2026-06-11T00:00:00.000Z' })

  assert.equal(metadata.requiredRoles, undefined)
  assert.equal((metadata.routing as Record<string, unknown>).assignedDisplayName, 'agent-2')
  assert.equal((metadata.dispatchDecision as Record<string, unknown>).assignedDisplayName, 'agent-2')
})
