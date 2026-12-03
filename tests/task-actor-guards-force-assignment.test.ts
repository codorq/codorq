process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  validateTaskAssignment,
  validateTaskAssignmentAsync,
  type TaskActorGuardsDeps
} from '../src/core/task-actor-guards.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'

const WORKSPACE_ID = 'ws-1'

function makeAgent(overrides: Partial<AgentInstanceRecord> = {}): AgentInstanceRecord {
  return {
    id: 'agent-expired',
    workspaceId: WORKSPACE_ID,
    family: 'claude',
    roles: ['dev'],
    status: 'expired',
    metadata: {},
    ...overrides
  } as AgentInstanceRecord
}

function makeDeps(agent: AgentInstanceRecord | null): TaskActorGuardsDeps {
  return {
    db: {},
    options: {},
    getAdapter: () => ({ engine: 'sqlite' }) as any,
    postChannelMessage: async () => {},
    getWorkspaceById: () => ({ id: WORKSPACE_ID, metadata: {} }) as any,
    getWorkspaceByIdAsync: async () => ({ id: WORKSPACE_ID, metadata: {} }) as any,
    upsertSession: () => {},
    upsertSessionAsync: async () => {},
    addMessage: () => {},
    addMessageAsync: async () => {},
    getAgentInstanceById: (id: string) => (agent && agent.id === id ? agent : null),
    getAgentInstanceByIdAsync: async (id: string) => (agent && agent.id === id ? agent : null),
    listActiveAgentInstances: () => [],
    listActiveAgentInstancesAsync: async () => [],
    isReviewOrQaActorStatus: () => false,
    agentCoversStatusRole: () => true,
    currentMcpRuntimeSessionId: () => undefined,
    formatMcpActorIdentityConflict: () => '',
    getRuntimeSessionById: () => null,
    getRuntimeSessionByIdAsync: async () => null,
    getSessionById: () => null,
    getSessionByIdAsync: async () => null
  }
}

test('validateTaskAssignment rejects a status-expired agent without forceAssignment', () => {
  const deps = makeDeps(makeAgent())
  assert.throws(
    () => validateTaskAssignment(deps, { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-expired' }, 'ready'),
    /not active\/idle/
  )
})

test('validateTaskAssignment accepts a status-expired agent when forceAssignment is set', () => {
  const deps = makeDeps(makeAgent())
  assert.doesNotThrow(() =>
    validateTaskAssignment(
      deps,
      { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-expired', forceAssignment: true },
      'ready'
    )
  )
})

test('validateTaskAssignment still rejects a missing agent even with forceAssignment', () => {
  const deps = makeDeps(null)
  assert.throws(
    () =>
      validateTaskAssignment(
        deps,
        { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-missing', forceAssignment: true },
        'ready'
      ),
    /not active\/idle/
  )
})

test('validateTaskAssignment still enforces the role check under forceAssignment for a status-expired agent', () => {
  const deps = makeDeps(makeAgent({ roles: ['qa'] }))
  assert.throws(
    () =>
      validateTaskAssignment(
        deps,
        {
          workspaceId: WORKSPACE_ID,
          assignedAgentId: 'agent-expired',
          forceAssignment: true,
          requiredRoles: ['dev']
        },
        'ready'
      ),
    /does not satisfy requiredRoles/
  )
})

// forceAssignment is the sanctioned escape hatch for a paused agent too (tests/agent-pause.test.ts
// pins this on main independently of status), and that holds for a status-expired-but-forced
// agent exactly the same way: forceAssignment waives status-reachability AND paused/family-pause
// together, not reachability alone. (An earlier version of this test asserted the opposite,
// following a since-rejected review finding, ac4c77b1; see 96edd1e3 for the correction.)
test('validateTaskAssignment accepts a paused status-expired agent under forceAssignment', () => {
  const deps = makeDeps(makeAgent({ metadata: { paused: true } }))
  assert.doesNotThrow(() =>
    validateTaskAssignment(
      deps,
      { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-expired', forceAssignment: true },
      'ready'
    )
  )
})

test('validateTaskAssignment accepts a status-expired agent from a paused family under forceAssignment', () => {
  const deps = makeDeps(makeAgent())
  deps.getWorkspaceById = () => ({ id: WORKSPACE_ID, metadata: { familyPauses: { claude: true } } }) as any
  assert.doesNotThrow(() =>
    validateTaskAssignment(
      deps,
      { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-expired', forceAssignment: true },
      'ready'
    )
  )
})

test('validateTaskAssignmentAsync (postgres path) accepts a status-expired agent when forceAssignment is set', async () => {
  const deps = { ...makeDeps(makeAgent()), getAdapter: () => ({ engine: 'postgres' }) as any }
  await assert.doesNotReject(() =>
    validateTaskAssignmentAsync(
      deps,
      { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-expired', forceAssignment: true },
      'ready'
    )
  )
})

test('validateTaskAssignmentAsync (postgres path) rejects a status-expired agent without forceAssignment', async () => {
  const deps = { ...makeDeps(makeAgent()), getAdapter: () => ({ engine: 'postgres' }) as any }
  await assert.rejects(
    () =>
      validateTaskAssignmentAsync(
        deps,
        { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-expired' },
        'ready'
      ),
    /not active\/idle/
  )
})

test('validateTaskAssignmentAsync (postgres path) accepts a paused status-expired agent under forceAssignment', async () => {
  const deps = {
    ...makeDeps(makeAgent({ metadata: { paused: true } })),
    getAdapter: () => ({ engine: 'postgres' }) as any
  }
  await assert.doesNotReject(() =>
    validateTaskAssignmentAsync(
      deps,
      { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-expired', forceAssignment: true },
      'ready'
    )
  )
})

test('validateTaskAssignmentAsync (postgres path) accepts a status-expired agent from a paused family under forceAssignment', async () => {
  const deps = {
    ...makeDeps(makeAgent()),
    getAdapter: () => ({ engine: 'postgres' }) as any,
    getWorkspaceByIdAsync: async () => ({ id: WORKSPACE_ID, metadata: { familyPauses: { claude: true } } }) as any
  }
  await assert.doesNotReject(() =>
    validateTaskAssignmentAsync(
      deps,
      { workspaceId: WORKSPACE_ID, assignedAgentId: 'agent-expired', forceAssignment: true },
      'ready'
    )
  )
})
