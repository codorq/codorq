import { providerPane } from './support/provider-pane.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function withService<T>(fn: (service: MemoryService) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    ...providerPane('%900003', 'claude', 'tns-codorq', 1, 4)
  })
  try {
    return await fn(service)
  } finally {
    await db.close()
  }
}

test('session_heartbeat recovers to the agent canonical session when given a stale/transport id', async () => {
  await withService(async (service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'runtime-session-1'
    })
    service.startRuntimeSession({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'runtime-session-1'
    })

    // Caller passes a Codex transport/thread id (or any id that is not a runtime session row).
    // Pre-fix this threw "Runtime session not found"; now it recovers via agentId.
    const recovered = service.heartbeatRuntimeSession({
      sessionId: 'codex-transport-thread-id',
      agentId: agent.id
    })

    assert.equal(recovered.sessionId, 'runtime-session-1', 'heartbeat must resolve to the canonical runtime session id')
    assert.equal(recovered.agentId, agent.id)
    assert.ok(recovered.lastHeartbeatAt, 'canonical session heartbeat timestamp must be set')
  })
})

test('session_heartbeat after a manual resume rebind keeps heartbeating the latest canonical session', async () => {
  await withService(async (service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'old-session'
    })
    service.startRuntimeSession({ workspaceId: 'ws1', agentId: agent.id, sessionId: 'old-session' })

    // Manual resume: an operator-approved rotation binds a new canonical session id. It runs only
    // on the async path and only with an approval the operator granted, because session_start
    // metadata is caller-controlled and a takeover stops another agent's session (task b629f49a).
    const approval = await service.createApprovalRequestAsync({
      workspaceId: 'ws1',
      sessionId: 'old-session',
      agentId: agent.id,
      requestType: 'identity_takeover',
      description: 'manual resume',
      metadata: { takeover: { workspaceId: 'ws1', agentId: agent.id, incumbentSessionId: 'old-session', targetSessionId: 'new-session' } }
    })
    await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'new-session',
      metadata: { operatorApprovedRotation: true, takeoverApprovalId: approval.id }
    }, { route: 'operator_ui' })

    // The old runtime session row still exists and belongs to the same agent. Heartbeating it must
    // NOT re-activate the stale session — it must prefer the latest canonical session (new-session).
    const recovered = service.heartbeatRuntimeSession({ sessionId: 'old-session', agentId: agent.id })
    assert.equal(recovered.sessionId, 'new-session', 'heartbeat must prefer canonical session over a still-existing old same-agent session')
  })
})

test('session_heartbeat returns an actionable session_start hint when no canonical session is bound', async () => {
  await withService(async (service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev']
    })

    assert.throws(
      () => service.heartbeatRuntimeSession({ sessionId: 'unknown-id', agentId: agent.id }),
      /call session_start to \(re\)bind/
    )
  })
})

test('session_heartbeat still rejects a real session id owned by a different agent', async () => {
  await withService(async (service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const owner = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'owner-session'
    })
    service.startRuntimeSession({ workspaceId: 'ws1', agentId: owner.id, sessionId: 'owner-session' })

    const other = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'other-session'
    })
    service.startRuntimeSession({ workspaceId: 'ws1', agentId: other.id, sessionId: 'other-session' })

    assert.throws(
      () => service.heartbeatRuntimeSession({ sessionId: 'owner-session', agentId: other.id }),
      /agent mismatch/
    )
  })
})

test('session_heartbeat revives canonical terminal binding when heartbeat helper is the only liveness source', async () => {
  await withService(async (service) => {
    const workspaceId = 'ws-heartbeat-binding'
    service.upsertWorkspace({ id: workspaceId, title: 'Heartbeat Binding', paths: ['/tmp/ws-heartbeat-binding'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'claude-session'
    })
    service.startRuntimeSession({
      workspaceId,
      agentId: agent.id,
      sessionId: 'claude-session',
      primaryPaneId: '%900003',
      tmuxSessionName: 'tns-codorq'
    })
    await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      sessionId: 'claude-session',
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 4
    })

    const db = (service as any).db
    db.prepare(`
      UPDATE terminal_bindings
      SET status = 'stale', last_heartbeat_at = NULL
      WHERE agent_id = ?
    `).run(agent.id)
    db.prepare(`
      UPDATE sessions
      SET status = 'detached', agent_id = NULL, last_heartbeat_at = datetime('now', '-1 hour')
      WHERE id = ?
    `).run('claude-session')

    const recovered = service.heartbeatRuntimeSession({
      sessionId: 'stale-mcp-transport-id',
      agentId: agent.id
    })
    assert.equal(recovered.status, 'active')
    assert.equal(recovered.agentId, agent.id)

    const binding = await service.getTerminalBinding(agent.id, workspaceId)
    assert.equal(binding?.status, 'live')
    assert.equal(binding?.sessionId, 'claude-session')
    assert.ok(binding?.lastHeartbeatAt, 'heartbeat must refresh terminal binding liveness')
  })
})
