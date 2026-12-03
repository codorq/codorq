import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot()
  } as any)
  return { db, service }
}

test('reaper clears sessions.agent_id and session_start rebinds to fresh agent', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'claude' })

    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agentA.id,
      sessionId: 'sess1'
    })

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldDate, 'sess1')

    await service.expireAllStaleAgents()

    const expiredAgent = db.raw()
      .prepare('SELECT status FROM agent_instances WHERE id = ?')
      .get(agentA.id) as { status: string }
    assert.equal(expiredAgent.status, 'expired')

    const sessionAfterReap = db.raw()
      .prepare('SELECT agent_id as agentId, status FROM sessions WHERE id = ?')
      .get('sess1') as { agentId: string | null; status: string }
    assert.equal(sessionAfterReap.agentId, null, 'reaper should null sessions.agent_id')
    assert.equal(sessionAfterReap.status, 'detached')

    const agentB = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    const bound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agentB.id,
      sessionId: 'sess1'
    })
    assert.equal(bound.agentId, agentB.id)

    const sessionAfterRebind = db.raw()
      .prepare('SELECT agent_id as agentId, status FROM sessions WHERE id = ?')
      .get('sess1') as { agentId: string; status: string }
    assert.equal(sessionAfterRebind.agentId, agentB.id)
    assert.equal(sessionAfterRebind.status, 'active')
  } finally {
    await db.close()
  }
})

test('session_start tolerates orphaned binding where bound agent no longer exists', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'claude' })

    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agentA.id,
      sessionId: 'sess1'
    })

    db.raw().prepare('DELETE FROM agent_instances WHERE id = ?').run(agentA.id)

    const orphan = db.raw()
      .prepare('SELECT agent_id as agentId FROM sessions WHERE id = ?')
      .get('sess1') as { agentId: string }
    assert.equal(orphan.agentId, agentA.id, 'orphan precondition: agentId stale-points at deleted agent')

    const agentB = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    const bound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agentB.id,
      sessionId: 'sess1'
    })
    assert.equal(bound.agentId, agentB.id)
  } finally {
    await db.close()
  }
})

test('session_start rejects rebind when bound agent is still active', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'claude' })

    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agentA.id,
      sessionId: 'sess1'
    })

    const agentB = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agentB.id,
        sessionId: 'sess1'
      }),
      /Session already bound to another agent/
    )
  } finally {
    await db.close()
  }
})

test('markAgentTransportDeadAsync clears sessions.agent_id', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'claude' })

    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agentA.id,
      sessionId: 'sess1'
    })

    await service.markAgentTransportDeadAsync('sess1')

    const row = db.raw()
      .prepare('SELECT agent_id as agentId, status FROM sessions WHERE id = ?')
      .get('sess1') as { agentId: string | null; status: string }
    assert.equal(row.agentId, null)
    assert.equal(row.status, 'detached')
  } finally {
    await db.close()
  }
})
