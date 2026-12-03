import assert from 'node:assert/strict'
import test from 'node:test'
import { projectWorkspaceOperatorActions } from '../web/src/workspaces/operatorActions.js'
import type { AttentionSignal } from '../web/src/cockpit/types.js'

function signal(id: string, overrides: Partial<AttentionSignal> = {}): AttentionSignal {
  return {
    id,
    category: 'blocked_task',
    severity: 'high',
    workspaceId: 'ws-a',
    subject: { kind: 'task', id, label: `Task ${id}` },
    taskId: id,
    reason: 'Blocked',
    detectedAt: '2026-09-26T00:00:00Z',
    requiresOperator: false,
    leadActionable: false,
    ...overrides
  }
}

test('workspace actions separate explicit operator decisions, clarification and team blockers', () => {
  const projection = projectWorkspaceOperatorActions([
    signal('decision', { requiresOperator: true, category: 'human_requested', requestedAction: 'Approve release for Task decision' }),
    signal('approval', { requiresOperator: true, category: 'human_requested', approval: { id: 'approval-1' } }),
    signal('clarify', { requiresOperator: true, category: 'human_requested', requestedAction: 'Details required' }),
    // Task 50646319: a dead transport is lead-owned (operator decision 2026-10-06), so the server
    // sends it with requiresOperator false and leadActionable true; no generic restore action exists.
    signal('dead-agent', { requiresOperator: false, leadActionable: true, category: 'transport_dead', subject: { kind: 'agent', id: 'agent-1', label: 'Agent One' } }),
    signal('lead'),
    signal('other-workspace', { workspaceId: 'ws-b', requiresOperator: true, requestedAction: 'Approve other workspace' })
  ], 'ws-a')

  assert.deepEqual(projection.needsYou.map((item) => item.id), ['decision', 'approval'])
  assert.deepEqual(projection.needsYou.map((item) => item.action), ['Approve release for Task decision', 'Decide approval for Task approval'])
  assert.deepEqual(projection.needsClarification.map((item) => item.id), ['clarify'])
  assert.deepEqual(projection.teamQueue.map((item) => item.id), ['dead-agent', 'lead'])
  assert.ok(projection.needsYou.every((item) => item.requiredActor === 'Operator'))
})

test('workspace actions are empty for a workspace with no attention signals', () => {
  assert.deepEqual(projectWorkspaceOperatorActions([], 'ws-a'), {
    needsYou: [], needsClarification: [], teamQueue: []
  })
})
