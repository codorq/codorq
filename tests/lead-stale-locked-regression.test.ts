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

test('stale-sweep preserves locked lead intent (stale_locked)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-lead-locked'
    service.upsertWorkspace({ id: wsId, title: 'Lead Locked Test', paths: ['/tmp/ws-lead-locked'] })
    
    const sessA = 'sess-a'
    // Manually insert a session
    // @ts-ignore
    service['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)").run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())

    const agentA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: sessA,
      claimLeadIfMissing: true
    })

    // 1. Manually claim lead (locked)
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: agentA.id,
      trigger: 'manual',
      leadState: 'locked'
    })

    const wsBefore = service['getWorkspaceById'](wsId)
    console.log('WS Before Sweep:', JSON.stringify(wsBefore, null, 2))
    assert.equal(wsBefore?.leadState, 'locked')
    assert.equal(wsBefore?.leadAgentId, agentA.id)

    // 2. Age the session past the 30-min threshold
    const staleTime = new Date(Date.now() - 40 * 60 * 1000).toISOString()
    db.raw().prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(staleTime, sessA)

    // 3. Run stale sweep
    const changes = await service.expireAllStaleAgents()
    console.log('Sweep changes:', changes)

    // 4. Verify workspace is in stale_locked state and lead is still assigned
    const wsAfter = service['getWorkspaceById'](wsId)
    console.log('WS After Sweep:', JSON.stringify(wsAfter, null, 2))
    assert.equal(wsAfter?.leadState, 'stale_locked', 'Should transition to stale_locked instead of missing')
    assert.equal(wsAfter?.leadAgentId, agentA.id, 'Should preserve leadAgentId even if session is stale')

  } finally {
    await db.close()
  }
})

test('stale-sweep clears provisional lead intent (missing)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-lead-provisional'
    service.upsertWorkspace({ id: wsId, title: 'Lead Provisional Test', paths: ['/tmp/ws-lead-provisional'] })
    
    const sessA = 'sess-a'
    // Manually insert a session
    // @ts-ignore
    service['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)").run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())

    const agentA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: sessA,
      claimLeadIfMissing: true
    })

    // Agent A should be provisional lead by default
    const wsBefore = service['getWorkspaceById'](wsId)
    console.log('WS Prov Before Sweep:', JSON.stringify(wsBefore, null, 2))
    assert.equal(wsBefore?.leadState, 'provisional')
    assert.equal(wsBefore?.leadAgentId, agentA.id)

    // 1. Age the session past the 30-min threshold
    const staleTime = new Date(Date.now() - 40 * 60 * 1000).toISOString()
    db.raw().prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(staleTime, sessA)

    // 2. Run stale sweep
    await service.expireAllStaleAgents()

    // 3. Verify workspace lead is cleared (standard behavior for provisional)
    const wsAfter = service['getWorkspaceById'](wsId)
    console.log('WS Prov After Sweep:', JSON.stringify(wsAfter, null, 2))
    assert.equal(wsAfter?.leadState, 'missing')
    assert.equal(wsAfter?.leadAgentId, undefined)

  } finally {
    await db.close()
  }
})
