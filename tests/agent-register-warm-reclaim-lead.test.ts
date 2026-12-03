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

async function buildService() {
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

// Finding a090ca0e: a warm reclaim of a record that still carries a stale
// is_lead=1 / lead_state=locked flag must NOT resurrect the 'lead' role, and must
// NOT transfer the workspace lead lock, when the incoming register request did not
// ask for lead and the workspace lead pointer no longer designates that agent.
test('warm reclaim over a stale locked-lead record without requesting lead yields non-lead roles and does not grab the lead lock', async () => {
  const { db, service } = await buildService()
  try {
    const wsId = 'ws-warm-reclaim-lead'
    service.upsertWorkspace({ id: wsId, title: 'Warm Reclaim Lead', paths: ['/tmp/ws-warm-reclaim-lead'] })

    // L becomes the locked workspace lead, then its session ends — the agent row
    // retains is_lead=1 / lead_state=locked (a stale lead record).
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['lead', 'dev'],
      sessionId: 'sess-lead-1',
      claimLeadIfMissing: true
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: lead.id,
      actorAgentId: 'operator',
      leadState: 'locked'
    })
    await service.unregisterAgentInstanceAsync(lead.id, 'exit')

    // A distinct agent M is explicitly designated the new workspace lead.
    const newLead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: 'sess-newlead-1',
      claimLeadIfMissing: true
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: newLead.id,
      actorAgentId: 'operator',
      leadState: 'locked'
    })
    const wsBefore = service['getWorkspaceById'](wsId)
    assert.equal(wsBefore?.leadAgentId, newLead.id, 'M holds the lead lock before the reclaim')

    // The original lead session comes back requesting only worker roles and warm-
    // reclaiming its own prior (stale locked-lead) record.
    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev', 'reviewer', 'qa'],
      sessionId: 'sess-lead-2',
      metadata: { warmStartFrom: lead.id }
    })

    assert.ok(!reclaimed.roles.includes('lead'), `reclaimed roles must exclude lead, got ${JSON.stringify(reclaimed.roles)}`)
    assert.equal(reclaimed.isLead, false, 'reclaimed agent must not be lead')

    const wsAfter = service['getWorkspaceById'](wsId)
    assert.equal(wsAfter?.leadAgentId, newLead.id, 'lead lock must stay with M, not silently transfer on reclaim')
    assert.equal(wsAfter?.leadState, 'locked')
  } finally {
    await db.close()
  }
})

// The authoritative continuity path must still work: an agent that IS the current
// workspace lead, re-registering with worker-only roles, keeps lead (reflecting the
// existing lock — not a takeover) and the lock does not move.
test('re-register of the current workspace lead with worker-only roles preserves lead via the authoritative pointer', async () => {
  const { db, service } = await buildService()
  try {
    const wsId = 'ws-lead-continuity'
    service.upsertWorkspace({ id: wsId, title: 'Lead Continuity', paths: ['/tmp/ws-lead-continuity'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['lead', 'dev'],
      sessionId: 'sess-cont-1',
      claimLeadIfMissing: true
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: lead.id,
      actorAgentId: 'operator',
      leadState: 'locked'
    })

    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev', 'reviewer', 'qa'],
      sessionId: 'sess-cont-1',
      metadata: { warmStartFrom: lead.id }
    })

    assert.equal(reclaimed.id, lead.id, 'reclaim reuses the same agent id')
    assert.ok(reclaimed.roles.includes('lead'), 'lead role restored via the authoritative workspace pointer')
    assert.equal(reclaimed.isLead, true, 'reclaimed agent remains lead')

    const wsAfter = service['getWorkspaceById'](wsId)
    // The lock must NOT move off this agent (continuity, not takeover). The exact
    // locked-vs-provisional lead_state recomputation on reclaim is pre-existing
    // behavior outside this fix, so assert only that a lead state is retained.
    assert.equal(wsAfter?.leadAgentId, lead.id, 'lead lock stays with the same agent')
    assert.ok(wsAfter?.leadState, 'workspace still designates a lead')
  } finally {
    await db.close()
  }
})
