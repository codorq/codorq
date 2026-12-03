import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { seedCapabilityMatrix } from '../src/db/capability.js'
import { testFixturePath, testFixtureRoot } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const logger = createMemoryEventLogger(testFixturePath('events'))
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    eventLogger: logger
  } as any)
  seedCapabilityMatrix(db.raw())
  return { db, service }
}

function openGate(db: any, workspaceId: string, ageMs = 0) {
  const at = new Date(Date.now() - ageMs).toISOString()
  db.raw().prepare('UPDATE workspaces SET lead_gate_opened_at = ?, lead_state = ?, lead_agent_id = NULL WHERE id = ?')
    .run(at, 'missing', workspaceId)
}

test('stale-expiry lead clear opens operator gate', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'claude' })

    const lead = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess1',
      claimLeadIfMissing: true,
      model: 'claude-sonnet-4-6'
    })
    assert.ok(lead.isLead, 'agent registered as lead')

    const old = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(old, 'sess1')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(old, lead.id)

    await service.expireStaleAgents('ws1')

    const row = db.raw().prepare(
      'SELECT lead_gate_opened_at, lead_state FROM workspaces WHERE id = ?'
    ).get('ws1') as { lead_gate_opened_at: string | null; lead_state: string }

    assert.ok(row.lead_gate_opened_at !== null, 'gate opened after stale-expiry')
    assert.equal(row.lead_state, 'missing')
  } finally {
    await db.close()
  }
})

test('claimLeadIfMissing blocked within operator gate timeout', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess2', agent: 'claude' })

    // Gate opened 1 minute ago (well within 5-min timeout)
    openGate(db, 'ws1', 60_000)

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess2',
      claimLeadIfMissing: true,
      model: 'claude-sonnet-4-6'
    })

    assert.equal(agent.isLead, false, 'implicit claim blocked while gate is active')
  } finally {
    await db.close()
  }
})

test('claimLeadIfMissing allowed after gate timeout with sufficient capability tier', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess3', agent: 'claude' })

    // Gate opened 6 minutes ago (past 5-min timeout)
    openGate(db, 'ws1', 6 * 60 * 1000)

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess3',
      claimLeadIfMissing: true,
      model: 'claude-sonnet-4-6'  // tier 3 — meets minimum
    })

    assert.equal(agent.isLead, true, 'fallback claim allowed after gate timeout with tier >= 3')

    const transition = db.raw().prepare(
      `SELECT trigger FROM lead_transitions WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1`
    ).get('ws1') as { trigger: string } | undefined
    assert.equal(transition?.trigger, 'operator-timeout-fallback', 'fallback trigger recorded')

    const row = db.raw().prepare(
      'SELECT lead_gate_opened_at FROM workspaces WHERE id = ?'
    ).get('ws1') as { lead_gate_opened_at: string | null }
    assert.equal(row.lead_gate_opened_at, null, 'gate cleared after successful fallback claim')
  } finally {
    await db.close()
  }
})

test('claimLeadIfMissing blocked after gate timeout with insufficient capability tier', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess4', agent: 'claude' })

    // Gate opened 6 minutes ago (past timeout) and operator manual override sets this model to tier 1
    openGate(db, 'ws1', 6 * 60 * 1000)
    const overrideResult = db.raw().prepare(
      `UPDATE agent_capabilities SET capability_tier = 1, notes = 'manual_override: below lead minimum' WHERE family = 'claude' AND model = 'claude-haiku-4-5'`
    ).run()
    assert.equal(overrideResult.changes, 1)

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess4',
      claimLeadIfMissing: true,
      model: 'claude-haiku-4-5'  // manual override tier 1 — below minimum of 3
    })

    assert.equal(agent.isLead, false, 'fallback claim blocked for insufficient tier even after timeout')
  } finally {
    await db.close()
  }
})

test('explicit lead set clears operator gate', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess5', agent: 'claude' })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess5'
    })

    // Open gate manually (simulating prior stale-expiry)
    openGate(db, 'ws1', 60_000)
    const before = db.raw().prepare(
      'SELECT lead_gate_opened_at FROM workspaces WHERE id = ?'
    ).get('ws1') as { lead_gate_opened_at: string | null }
    assert.ok(before.lead_gate_opened_at !== null, 'gate is open before explicit set')

    // Operator explicitly assigns lead
    await service.setWorkspaceLeadAsync({ workspaceId: 'ws1', agentId: agent.id, actorAgentId: 'operator', operatorOverride: true })

    const after = db.raw().prepare(
      'SELECT lead_gate_opened_at FROM workspaces WHERE id = ?'
    ).get('ws1') as { lead_gate_opened_at: string | null }
    assert.equal(after.lead_gate_opened_at, null, 'gate cleared after explicit lead assignment')
  } finally {
    await db.close()
  }
})

test('claimLeadIfMissing fallback notifies operator (finding 47854713)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess-fb', agent: 'claude' })

    // Gate opened 6 minutes ago (past 5-min timeout)
    openGate(db, 'ws1', 6 * 60 * 1000)

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess-fb',
      claimLeadIfMissing: true,
      model: 'claude-sonnet-4-6'
    })

    assert.strictEqual(agent.isLead, true, 'agent should be lead via fallback')

    // Verify transition
    const transition = db.raw().prepare(
      'SELECT trigger, reason FROM lead_transitions WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1'
    ).get('ws1') as { trigger: string, reason: string }
    assert.strictEqual(transition.trigger, 'operator-timeout-fallback')
    assert.ok(transition.reason.includes('Operator gate timed out'), 'reason should mention timeout')
  } finally {
    await db.close()
  }
})

test('manual handoff clears prior lead agent isLead flag (finding 14bbf5e2)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'claude' })
    service.upsertSession({ id: 'sess2', agent: 'claude' })

    const agent1 = await service.registerAgentInstance({
      workspaceId: 'ws1', family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess1', claimLeadIfMissing: true, model: 'claude-sonnet-4-6'
    })
    assert.strictEqual(agent1.isLead, true, 'agent1 is lead')

    const agent2 = await service.registerAgentInstance({
      workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'sess2', model: 'claude-sonnet-4-6'
    })
    assert.strictEqual(agent2.isLead, false, 'agent2 is NOT lead')

    // Manual handoff to agent2
    await service.setWorkspaceLeadAsync({ workspaceId: 'ws1', agentId: agent2.id, actorAgentId: 'operator', operatorOverride: true })

    const updatedAgent1 = await service.getAgentInstanceByIdAsync(agent1.id)
    const updatedAgent2 = await service.getAgentInstanceByIdAsync(agent2.id)

    assert.strictEqual(updatedAgent1?.isLead, false, 'agent1 should NO LONGER be lead')
    assert.strictEqual(updatedAgent2?.isLead, true, 'agent2 should NOW be lead')
  } finally {
    await db.close()
  }
})
