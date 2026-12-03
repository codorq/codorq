import test from 'node:test'
import assert from 'node:assert/strict'
import {
  selectRoleReadyWakeCandidate,
  resolveLanePinnedAgentId
} from '../src/core/scheduler-wake.js'

// Defect af18c7d4: idle / ready-queue-fill dispatch ignored routing.implementationAssignedAgentId
// and fanned a pinned task out to every role-eligible idle agent, double-dispatching it.

const graph = (tasks: any[]) => ({ list: null, tasks, dependencies: [] }) as any

const readyTask = (overrides: Record<string, unknown> = {}) => ({
  id: 'task-1',
  title: 'Pinned task',
  status: 'ready',
  priority: 1,
  complexity: 3,
  metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'] },
  dependsOn: [],
  blockedBy: [],
  isReady: true,
  ...overrides
}) as any

const agent = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  family: 'claude',
  roles: ['dev'],
  status: 'idle',
  displayName: id,
  registeredAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z',
  metadata: {},
  ...overrides
}) as any

const binding = (agentId: string, pane: number) => ({
  id: `binding-${agentId}`,
  workspaceId: 'ws-1',
  agentId,
  sessionId: `sess-${agentId}`,
  status: 'live',
  tmuxSessionName: 'tns-codorq',
  tmuxWindowIndex: 1,
  tmuxPaneIndex: pane,
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z'
}) as any

function withPin(routing: Record<string, unknown>, status = 'ready') {
  return readyTask({ status, metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'], routing } })
}

test('pinned task only wakes the pinned agent, never a higher-scoring bystander (af18c7d4)', () => {
  const task = withPin({ implementationAssignedAgentId: 'agent-pinned' })
  const selected = selectRoleReadyWakeCandidate({
    task,
    graph: graph([task]),
    workspace: null,
    bindings: [binding('agent-pinned', 1), binding('agent-other', 2)],
    agents: [agent('agent-pinned'), agent('agent-other')],
    // agent-other scores higher; the guard must still exclude it.
    agentRoutingScores: new Map([['agent-pinned', 3], ['agent-other', 9]]),
    occupiedAgentIds: new Set()
  })
  assert.equal(selected?.agent.id, 'agent-pinned')
})

test('pinned task with the pinned agent unavailable dispatches to NO ONE (does not fall back)', () => {
  const task = withPin({ implementationAssignedAgentId: 'agent-pinned' })
  const selected = selectRoleReadyWakeCandidate({
    task,
    graph: graph([task]),
    workspace: null,
    bindings: [binding('agent-other', 2)],
    agents: [agent('agent-other')], // pinned agent absent this tick
    agentRoutingScores: new Map([['agent-other', 9]]),
    occupiedAgentIds: new Set()
  })
  assert.equal(selected, null)
})

test('genuinely unassigned ready task keeps role-based fan-out', () => {
  const task = readyTask()
  const selected = selectRoleReadyWakeCandidate({
    task,
    graph: graph([task]),
    workspace: null,
    bindings: [binding('agent-a', 1), binding('agent-b', 2)],
    agents: [agent('agent-a'), agent('agent-b')],
    agentRoutingScores: new Map([['agent-a', 3], ['agent-b', 5]]),
    occupiedAgentIds: new Set()
  })
  assert.ok(selected && ['agent-a', 'agent-b'].includes(selected.agent.id))
})

test('already-claimed task is not re-dispatched while the claim is live', () => {
  const task = withPin({ implementationAssignedAgentId: 'agent-pinned' })
  task.metadata.assignedClaim = {
    agentId: 'agent-pinned',
    state: 'tracking',
    deadlineAt: '2999-01-01T00:00:00.000Z'
  }
  const selected = selectRoleReadyWakeCandidate({
    task,
    graph: graph([task]),
    workspace: null,
    bindings: [binding('agent-pinned', 1)],
    agents: [agent('agent-pinned')],
    agentRoutingScores: new Map([['agent-pinned', 3]]),
    occupiedAgentIds: new Set(),
    cooldownMs: 120_000
  })
  assert.equal(selected, null)
})

test('resolveLanePinnedAgentId reads the pin for the current lane only (no cross-lane SoD leak)', () => {
  assert.equal(
    resolveLanePinnedAgentId(withPin({ implementationAssignedAgentId: 'impl-1' })),
    'impl-1'
  )
  // A review-lane task must NOT resolve to the implementer pin (SoD).
  assert.equal(
    resolveLanePinnedAgentId(withPin({ implementationAssignedAgentId: 'impl-1' }, 'ready_for_review')),
    undefined
  )
  assert.equal(
    resolveLanePinnedAgentId(withPin({ implementationAssignedAgentId: 'impl-1', reviewAssignedAgentId: 'rev-1' }, 'ready_for_review')),
    'rev-1'
  )
  assert.equal(
    resolveLanePinnedAgentId(withPin({ qaAssignedAgentId: 'qa-1' }, 'ready_for_qa')),
    'qa-1'
  )
  // No pin anywhere -> undefined (keeps fan-out).
  assert.equal(resolveLanePinnedAgentId(readyTask()), undefined)
})
