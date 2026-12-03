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

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    ...providerPane('%900001', 'claude', 'tns-codorq-br', 0, 1)
  })
  const wsId = 'ws-binding-refresh'
  service.upsertWorkspace({ id: wsId, title: 'Binding refresh', paths: ['/tmp/ws-binding-refresh'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-1' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-1',
    tmuxSessionName: 'tns-codorq-br',
    primaryWindowIndex: 0,
    primaryPaneId: '%900001'
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-1',
    tmuxSessionName: 'tns-codorq-br',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })
  return { db, service, wsId, agent }
}

test('session heartbeat revives a stale terminal binding to live and bumps its heartbeat', async () => {
  const { db, service, wsId, agent } = await setup()
  try {
    const raw = db.raw()
    const rawStatus = () => (raw.prepare(
      `SELECT status, last_heartbeat_at as lastHeartbeatAt FROM terminal_bindings WHERE agent_id = ? AND workspace_id = ?`
    ).get(agent.id, wsId) as { status: string; lastHeartbeatAt: string } | undefined)
    // Simulate overnight decay: the presence daemon died, the binding went stale.
    raw.prepare(
      `UPDATE terminal_bindings SET status = 'stale', last_heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE agent_id = ? AND workspace_id = ?`
    ).run(agent.id, wsId)
    assert.equal(rawStatus()?.status, 'stale', 'precondition: stored binding is stale')

    service.heartbeatRuntimeSession({ sessionId: 'sess-1', agentId: agent.id })

    const after = rawStatus()
    assert.equal(after?.status, 'live', 'heartbeat must revive a stale binding to live')
    assert.ok(
      after?.lastHeartbeatAt && after.lastHeartbeatAt > '2000-01-01T00:00:00.000Z',
      'heartbeat must bump last_heartbeat_at'
    )
  } finally {
    await db.close()
  }
})

test('session heartbeat does not resurrect a replaced binding', async () => {
  const { db, service, wsId, agent } = await setup()
  try {
    const raw = db.raw()
    // A binding replaced by another agent must stay replaced; the agent re-binds via session_start.
    raw.prepare(
      `UPDATE terminal_bindings SET status = 'replaced' WHERE agent_id = ? AND workspace_id = ?`
    ).run(agent.id, wsId)

    service.heartbeatRuntimeSession({ sessionId: 'sess-1', agentId: agent.id })

    const row = raw.prepare(
      `SELECT status FROM terminal_bindings WHERE agent_id = ? AND workspace_id = ?`
    ).get(agent.id, wsId) as { status: string } | undefined
    assert.equal(row?.status, 'replaced', 'a replaced binding must not be revived by a heartbeat')
  } finally {
    await db.close()
  }
})
