import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPresenceRemediationForDispatchDiagnostic,
  evaluateLeadIdentityCollisionGate,
  evaluateStaleSelfIdentityGate,
  type IdentityGateDeps
} from '../src/core/identity-diagnostics.js'
import type {
  AgentInstanceRecord,
  TerminalBindingRecord,
  WorkspaceIdleReportDiagnostic,
  WorkspaceRecord
} from '../src/core/service.js'

function makeAgent(overrides: Partial<AgentInstanceRecord> = {}): AgentInstanceRecord {
  return {
    id: 'agent-1',
    agentInstanceId: 'agent-1',
    workspaceId: 'ws1',
    family: 'claude',
    displayName: 'cl-1',
    logicalName: 'claude-1',
    operatorLabel: 'claude-1',
    roles: ['dev'],
    isLead: false,
    isLive: true,
    status: 'active',
    registeredAt: '2026-07-16T00:00:00.000Z',
    ...overrides
  }
}

function makeWorkspace(overrides: Partial<WorkspaceRecord> = {}): WorkspaceRecord {
  return {
    id: 'ws1',
    title: 'WS1',
    namespace: 'work',
    paths: ['/'],
    status: 'active',
    leadState: 'missing',
    createdAt: '2026-07-16T00:00:00.000Z',
    updatedAt: '2026-07-16T00:00:00.000Z',
    ...overrides
  }
}

function makeBinding(overrides: Partial<TerminalBindingRecord> = {}): TerminalBindingRecord {
  return {
    id: 'binding-1',
    workspaceId: 'ws1',
    agentId: 'agent-1',
    status: 'live',
    createdAt: '2026-07-16T00:00:00.000Z',
    updatedAt: '2026-07-16T00:00:00.000Z',
    ...overrides
  }
}

function makeDeps(overrides: Partial<IdentityGateDeps> = {}): IdentityGateDeps {
  return {
    listTerminalBindings: async () => [],
    getActiveChannelStateFiles: () => [],
    getAgentInstanceByIdAsync: async () => null,
    ...overrides
  }
}

function makeDiagnostic(overrides: Partial<WorkspaceIdleReportDiagnostic> = {}): WorkspaceIdleReportDiagnostic {
  return {
    agentId: 'agent-1',
    displayName: 'cl-1',
    family: 'claude',
    roles: ['dev'],
    reason: 'missing_binding',
    ...overrides
  }
}

test('buildPresenceRemediationForDispatchDiagnostic', async (t) => {
  await t.test('non-duplicate reasons keep the generic session_start remediation', () => {
    const agent = makeAgent()
    const remediation = buildPresenceRemediationForDispatchDiagnostic(agent, [agent], makeDiagnostic({ reason: 'no_current_channel_state', details: 'no channel-state file' }))
    assert.equal(remediation.status, 'needs_rebind')
    assert.equal(remediation.reason, 'no_current_channel_state')
    assert.equal(remediation.details, 'no channel-state file')
    assert.equal(remediation.message, 'Agent cl-1 is live but not dispatchable: no_current_channel_state.')
    assert.match(remediation.requiredAction, /TOP-LEVEL agent_register arguments/)
    assert.match(remediation.requiredAction, /binds the pane at register time, no separate session_start needed/)
    assert.match(remediation.requiredAction, /inside metadata are ignored for binding/)
    assert.match(remediation.requiredAction, /original authenticated transport.*run session_start/)
  })

  await t.test('duplicate_identity names the colliding active agents in the required action', () => {
    const agent = makeAgent()
    const duplicate = makeAgent({ id: 'agent-2', agentInstanceId: 'agent-2', displayName: 'cl-2' })
    const inactiveDuplicate = makeAgent({ id: 'agent-3', agentInstanceId: 'agent-3', displayName: 'cl-3', status: 'expired' })
    const remediation = buildPresenceRemediationForDispatchDiagnostic(agent, [agent, duplicate, inactiveDuplicate], makeDiagnostic({ reason: 'duplicate_identity' }))
    assert.equal(remediation.reason, 'duplicate_identity')
    assert.match(remediation.requiredAction, /Resolve duplicate_identity before retrying workspace_my_work/)
    assert.match(remediation.requiredAction, /cl-2 \(agent-2\)/)
    assert.doesNotMatch(remediation.requiredAction, /agent-3/)
  })

  await t.test('duplicate_identity without a resolvable duplicate falls back to diagnostic details', () => {
    const agent = makeAgent()
    const unrelated = makeAgent({ id: 'agent-2', agentInstanceId: 'agent-2', displayName: 'cx-9', logicalName: 'codex-9', operatorLabel: 'codex-9' })
    const remediation = buildPresenceRemediationForDispatchDiagnostic(agent, [agent, unrelated], makeDiagnostic({ reason: 'duplicate_identity', details: 'stale channel-state claim' }))
    assert.match(remediation.requiredAction, /stale channel-state claim/)
  })
})

test('evaluateStaleSelfIdentityGate', async (t) => {
  await t.test('returns stale_self_identity with suggested replacement when the newest binding is replaced', async () => {
    const me = makeAgent()
    const replacement = makeAgent({ id: 'agent-9', agentInstanceId: 'agent-9', displayName: 'cl-9' })
    const deps = makeDeps({
      listTerminalBindings: async () => [
        makeBinding({ id: 'old', status: 'replaced', replacedByAgentId: 'agent-9', updatedAt: '2026-07-16T02:00:00.000Z' }),
        makeBinding({ id: 'older', status: 'stale', updatedAt: '2026-07-16T01:00:00.000Z' })
      ]
    })
    const result = await evaluateStaleSelfIdentityGate(deps, { workspaceId: 'ws1', agentId: 'agent-1', me, agents: [me, replacement] })
    assert.ok(result)
    assert.equal(result.ok, false)
    assert.equal(result.errorCode, 'stale_self_identity')
    assert.equal(result.reconnectRequired, true)
    assert.equal(result.suggestedAgentId, 'agent-9')
    assert.match(result.message, /replaced on its terminal pane by cl-9 \(agent-9\)/)
  })

  await t.test('prefers a live binding over a newer replaced binding', async () => {
    const me = makeAgent()
    const deps = makeDeps({
      listTerminalBindings: async () => [
        makeBinding({ id: 'replaced', status: 'replaced', replacedByAgentId: 'agent-9', updatedAt: '2026-07-16T03:00:00.000Z' }),
        makeBinding({ id: 'live', status: 'live', updatedAt: '2026-07-16T01:00:00.000Z' })
      ]
    })
    const result = await evaluateStaleSelfIdentityGate(deps, { workspaceId: 'ws1', agentId: 'agent-1', me, agents: [me] })
    assert.equal(result, null)
  })

  await t.test('current self channel-state presence suppresses the historical replaced binding', async () => {
    const me = makeAgent({ sessionId: 'session-1' })
    const replacement = makeAgent({ id: 'agent-9', agentInstanceId: 'agent-9' })
    const deps = makeDeps({
      listTerminalBindings: async () => [
        makeBinding({ status: 'replaced', replacedByAgentId: 'agent-9' })
      ],
      getActiveChannelStateFiles: () => [{ agentId: 'agent-1', sessionId: 'session-1' }]
    })
    const result = await evaluateStaleSelfIdentityGate(deps, { workspaceId: 'ws1', agentId: 'agent-1', me, agents: [me, replacement] })
    assert.equal(result, null)
  })

  await t.test('inactive or cross-workspace replacements do not trigger the gate', async () => {
    const me = makeAgent()
    const expiredReplacement = makeAgent({ id: 'agent-9', agentInstanceId: 'agent-9', status: 'expired' })
    const deps = makeDeps({
      listTerminalBindings: async () => [
        makeBinding({ status: 'replaced', replacedByAgentId: 'agent-9' })
      ]
    })
    assert.equal(await evaluateStaleSelfIdentityGate(deps, { workspaceId: 'ws1', agentId: 'agent-1', me, agents: [me, expiredReplacement] }), null)

    const foreignReplacement = makeAgent({ id: 'agent-9', agentInstanceId: 'agent-9', workspaceId: 'ws2' })
    assert.equal(await evaluateStaleSelfIdentityGate(deps, { workspaceId: 'ws1', agentId: 'agent-1', me, agents: [me, foreignReplacement] }), null)
  })

  await t.test('resolves the replacement via lookup when it is not in the roster', async () => {
    const me = makeAgent()
    const replacement = makeAgent({ id: 'agent-9', agentInstanceId: 'agent-9', displayName: 'cl-9' })
    const deps = makeDeps({
      listTerminalBindings: async () => [
        makeBinding({ status: 'replaced', replacedByAgentId: 'agent-9' })
      ],
      getAgentInstanceByIdAsync: async (agentId) => (agentId === 'agent-9' ? replacement : null)
    })
    const result = await evaluateStaleSelfIdentityGate(deps, { workspaceId: 'ws1', agentId: 'agent-1', me, agents: [me] })
    assert.ok(result)
    assert.equal(result.errorCode, 'stale_self_identity')
    assert.equal(result.suggestedAgentId, 'agent-9')
  })
})

test('evaluateLeadIdentityCollisionGate', async (t) => {
  await t.test('returns identity_conflict when a non-lead shares an identity value with the locked lead', () => {
    const me = makeAgent()
    const lead = makeAgent({ id: 'lead-1', agentInstanceId: 'lead-1', displayName: 'claude-1', isLead: true })
    const workspace = makeWorkspace({ leadState: 'locked', leadAgentId: 'lead-1' })
    const result = evaluateLeadIdentityCollisionGate({ workspaceId: 'ws1', workspace, me, agents: [me, lead] })
    assert.ok(result)
    assert.equal(result.ok, false)
    assert.equal(result.errorCode, 'identity_conflict')
    assert.equal(result.agentId, 'agent-1')
    assert.match(result.message, /shares identity 'claude-1' with the active lead \(lead-1\)/)
  })

  await t.test('no collision, unlocked lead, or being the lead yourself passes the gate', () => {
    const me = makeAgent()
    const lead = makeAgent({ id: 'lead-1', agentInstanceId: 'lead-1', displayName: 'cx-lead', logicalName: 'codex-1', operatorLabel: 'codex-1', isLead: true })
    assert.equal(
      evaluateLeadIdentityCollisionGate({ workspaceId: 'ws1', workspace: makeWorkspace({ leadState: 'locked', leadAgentId: 'lead-1' }), me, agents: [me, lead] }),
      null
    )
    const collidingLead = makeAgent({ id: 'lead-1', agentInstanceId: 'lead-1', displayName: 'claude-1', isLead: true })
    assert.equal(
      evaluateLeadIdentityCollisionGate({ workspaceId: 'ws1', workspace: makeWorkspace({ leadState: 'provisional', leadAgentId: 'lead-1' }), me, agents: [me, collidingLead] }),
      null
    )
    const meAsLead = makeAgent({ isLead: true })
    assert.equal(
      evaluateLeadIdentityCollisionGate({ workspaceId: 'ws1', workspace: makeWorkspace({ leadState: 'locked', leadAgentId: 'agent-1' }), me: meAsLead, agents: [meAsLead, collidingLead] }),
      null
    )
  })
})
