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

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  return { db, service }
}

async function lockLead(service: MemoryService, workspaceId: string, family: string) {
  const lead = await service.registerAgentInstance({
    workspaceId,
    family,
    roles: ['lead'],
    claimLeadIfMissing: true
  })
  await service.setWorkspaceLeadAsync({
    workspaceId,
    agentId: lead.id,
    actorAgentId: lead.id
  })
  await service.startRuntimeSessionAsync({
    agentId: lead.id,
    workspaceId,
    sessionId: `${lead.id}-session`
  })
  return lead
}

test('agent_register strips operatorLabel hint that would collide with the active lead', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-identity-strip'
    service.upsertWorkspace({ id: wsId, title: 'Identity strip', paths: ['/tmp/ws-identity-strip'] })

    const lead = await lockLead(service, wsId, 'codex')
    const leadLabel = lead.operatorLabel

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: {
        operatorLabel: leadLabel,
        operatorCallsign: leadLabel,
        displayName: leadLabel
      }
    })

    assert.notEqual(dev.id, lead.id)
    assert.equal(dev.isLead, false)
    assert.notEqual(dev.operatorLabel, leadLabel,
      `non-lead agent operatorLabel '${dev.operatorLabel}' must not equal lead '${leadLabel}'`)
    assert.notEqual(dev.displayName, leadLabel)
    assert.notEqual(dev.logicalName, leadLabel)
  } finally {
    await db.close()
  }
})

test('agent_register refuses to warm-start from the active lead while it is live', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-warmstart-lead'
    service.upsertWorkspace({ id: wsId, title: 'Warm start lead reuse', paths: ['/tmp/ws-warmstart-lead'] })

    const lead = await lockLead(service, wsId, 'codex')

    const before = db.raw()
      .prepare('SELECT is_lead as isLead, display_name as displayName, session_id as sessionId FROM agent_instances WHERE id = ?')
      .get(lead.id) as { isLead: number; displayName: string | null; sessionId: string | null }

    // This used to fall through and mint a sibling, and the assertions here guarded against that
    // sibling inheriting the lead's label or lead flag. A live identity is no longer resumable by a
    // second transport at all, so the leak this guarded cannot be reached through a live target -
    // the registration is refused before any row is written (task b629f49a, AC1). The label
    // collision guard itself is still covered by the operatorLabel test above, which does not
    // depend on warm-start fall-through.
    await assert.rejects(
      () => service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['dev'],
        metadata: {
          warmStartFrom: lead.id
        }
      }),
      /already live on session/,
      'must not reclaim the lead slot for a non-lead registration'
    )

    const after = db.raw()
      .prepare('SELECT is_lead as isLead, display_name as displayName, session_id as sessionId FROM agent_instances WHERE id = ?')
      .get(lead.id) as { isLead: number; displayName: string | null; sessionId: string | null }
    assert.deepEqual(after, before, 'the refused attempt leaves the lead row exactly as it was')
  } finally {
    await db.close()
  }
})

test('workspace_my_work returns identity_conflict when non-lead caller shares the active lead label', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-identity-conflict'
    service.upsertWorkspace({ id: wsId, title: 'Identity conflict', paths: ['/tmp/ws-identity-conflict'] })

    const lead = await lockLead(service, wsId, 'codex')

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: dev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    const adapter = (service as unknown as { getAdapter: () => { engine: string; requireSqlite: () => import('better-sqlite3').Database } }).getAdapter()
    if (adapter.engine === 'sqlite') {
      const rawDb = adapter.requireSqlite()
      const row = rawDb.prepare('SELECT metadata_json as metadataJson FROM agent_instances WHERE id = ?').get(dev.id) as { metadataJson: string | null }
      const metadata = row?.metadataJson ? JSON.parse(row.metadataJson) : {}
      metadata.operatorLabel = lead.operatorLabel
      metadata.operatorCallsign = lead.operatorLabel
      rawDb.prepare('UPDATE agent_instances SET display_name = ?, metadata_json = ? WHERE id = ?')
        .run(lead.displayName, JSON.stringify(metadata), dev.id)
    } else {
      assert.fail('test currently exercises sqlite adapter only')
    }

    const result = await service.workspaceMyWork(wsId, dev.id) as { ok: boolean; errorCode?: string; reconnectRequired?: boolean; message?: string }
    assert.equal(result.ok, false)
    assert.equal(result.errorCode, 'identity_conflict')
    assert.equal(result.reconnectRequired, true)
    assert.ok(result.message, 'expected an error message')
    assert.match(result.message!, new RegExp(lead.operatorLabel))
  } finally {
    await db.close()
  }
})

test('workspace_my_work succeeds when caller is the lead (identity_conflict guard does not self-trip)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-identity-self'
    service.upsertWorkspace({ id: wsId, title: 'Identity self', paths: ['/tmp/ws-identity-self'] })

    const lead = await lockLead(service, wsId, 'codex')

    const result = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(result.ok, true)
  } finally {
    await db.close()
  }
})
