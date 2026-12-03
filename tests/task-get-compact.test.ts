import test from 'node:test'
import assert from 'node:assert/strict'
import { compactTaskDetailForMcp } from '../src/mcp/server.js'

test('compact task detail retains pending finding restoration', () => {
  const pending = { reason: 'task_changed_since_finding_route', at: '2026-10-30T13:00:00.000Z' }
  const compact = compactTaskDetailForMcp({ id: 't', metadata: { openFindingRestorationPending: pending } }) as any
  assert.deepEqual(compact.metadata.openFindingRestorationPending, pending)
})

test('compact task detail exposes exhausted terminal alert pending deliveries', () => {
  const compact = compactTaskDetailForMcp({ id: 't', metadata: { openFindingTerminalAlert: {
    deliveries: { f: { state: 'pending', attempts: 3, generation: '9' }, done: { state: 'delivered' } }
  } } }) as any
  assert.deepEqual(compact.metadata.openFindingTerminalAlert, { pendingDeliveries: [{ findingId: 'f', attempts: 3, generation: '9' }], pendingTotal: 1 })
})

// P1.6: task_get detail:"compact" keeps the semantic fields an agent acts on and
// drops the runtime scheduler bookkeeping that bloats every full task_get.
test('compactTaskDetailForMcp keeps semantics and drops scheduler bookkeeping', () => {
  const task = {
    id: 't-1',
    listId: 'work::workspace-ws',
    title: 'Do the thing',
    description: 'A real description agents need',
    status: 'ready',
    priority: 1,
    complexity: 3,
    ownerAgent: 'claude',
    tags: ['x'],
    dependsOn: [],
    blockedBy: [],
    isReady: true,
    createdAt: 'c',
    updatedAt: 'u',
    workflow: { phase: 'execution', workflow: 'delivery', executionReady: true },
    metadata: {
      // semantic — must survive
      workspaceId: 'ws',
      requiredRoles: ['dev'],
      assignedAgentId: 'claude-2',
      parentTaskId: 'p-1',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      blockedReason: 'waiting on repro',
      // review-lane semantics — must survive (finding 2e1cc046)
      implementerAgentId: 'claude-author',
      reviewBranch: 'perf/x',
      reviewCommits: ['abc123'],
      reviewInstructions: 'check the guard chain',
      handoff: { by: 'claude-author', commit: 'abc123', changes: ['did the thing'] },
      relatedTasks: ['rel-1'],
      taskKind: 'bugfix',
      // runtime scheduler bookkeeping — must be dropped
      dispatchDecision: { at: 'x', outcome: 'held', notes: 'noise'.repeat(50) },
      backlogDecision: { at: 'x', outcome: 'held' },
      assignedClaim: { agentId: 'claude-2', state: 'tracking' },
      assignedNotClaimed: { retries: 3 },
      assignmentRecoveredFrom: 'claude-9',
      leadDecompositionAction: { reasonCode: 'x' },
      routing: { assignedAgentId: 'claude-2', assignedReason: 'churn' },
      execution: { watchdogAlertAt: 'x' }
    }
  }

  const compact = compactTaskDetailForMcp(task) as any

  // semantic top-level + metadata retained
  assert.equal(compact.id, 't-1')
  assert.equal(compact.title, 'Do the thing')
  assert.equal(compact.description, 'A real description agents need')
  assert.equal(compact.status, 'ready')
  assert.deepEqual(compact.metadata.acceptanceCriteria, ['AC1'])
  assert.deepEqual(compact.metadata.testPlan, ['TP1'])
  assert.equal(compact.metadata.assignedAgentId, 'claude-2')
  assert.equal(compact.metadata.parentTaskId, 'p-1')
  assert.equal(compact.metadata.blockedReason, 'waiting on repro')
  assert.deepEqual(compact.workflow, { phase: 'execution', workflow: 'delivery', executionReady: true })

  // review-lane semantics survive (finding 2e1cc046): a reviewer's compact task_get
  // must still carry SoD attribution + what/where to review.
  assert.equal(compact.metadata.implementerAgentId, 'claude-author')
  assert.equal(compact.metadata.reviewBranch, 'perf/x')
  assert.deepEqual(compact.metadata.reviewCommits, ['abc123'])
  assert.equal(compact.metadata.reviewInstructions, 'check the guard chain')
  assert.equal(compact.metadata.handoff?.commit, 'abc123')
  assert.deepEqual(compact.metadata.relatedTasks, ['rel-1'])
  assert.equal(compact.metadata.taskKind, 'bugfix')

  // bookkeeping dropped
  for (const dropped of ['dispatchDecision', 'backlogDecision', 'assignedClaim', 'assignedNotClaimed', 'assignmentRecoveredFrom', 'leadDecompositionAction', 'routing', 'execution']) {
    assert.equal(compact.metadata[dropped], undefined, `${dropped} must be dropped from compact task_get`)
  }

  // materially smaller than the raw record
  assert.ok(JSON.stringify(compact).length < JSON.stringify(task).length)
})
