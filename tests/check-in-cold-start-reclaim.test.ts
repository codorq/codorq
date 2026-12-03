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

test('cold-start registration reclaims the prior logical slot when CODORQ_SESSION_ID is missing', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-check-in-cold-start'
    const family = 'claude'

    service.upsertWorkspace({ id: wsId, title: 'Check-in Cold Start', paths: ['/tmp/ws-check-in-cold-start'] })

    const predecessor = await service.registerAgentInstance({
      workspaceId: wsId,
      family,
      roles: ['dev'],
      sessionId: 'session-A'
    })

    // Simulate a restart/rejoin path where the old runtime session is gone but the
    // agent row should still be reclaimed by stable identity hint.
    // @ts-ignore test setup uses private db access
    service['db'].prepare("UPDATE agent_instances SET session_id = NULL WHERE id = ?").run(predecessor.id)

    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family,
      roles: ['dev'],
      metadata: { autoLogicalResume: true }
    })

    assert.equal(reclaimed.id, predecessor.id)
    assert.equal(reclaimed.displayName, predecessor.displayName)
  } finally {
    await db.close()
  }
})
