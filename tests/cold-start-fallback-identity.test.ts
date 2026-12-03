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

test('cold-start register with metadata.warmStartFrom + metadata.displayName reclaims expired predecessor id', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-cold-start-warm'
    service.upsertWorkspace({ id: wsId, title: 'Cold Start Warm', paths: ['/tmp/ws-cold-start-warm'] })

    const displayName = `claude-${wsId}`

    const predecessor = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-A',
      metadata: { displayName }
    })

    // Simulate cold-start: predecessor session lost, agent expired.
    // @ts-ignore - private db access for test setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(predecessor.id)

    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-B-fresh',
      metadata: { displayName, warmStartFrom: predecessor.id }
    })

    assert.equal(reclaimed.id, predecessor.id, 'cold-start register with warmStartFrom should reclaim predecessor id')
    assert.equal(reclaimed.displayName, predecessor.displayName, 'reclaim must keep prior display_name column')
  } finally {
    await db.close()
  }
})

test('cold-start register without warmStartFrom but with matching displayName reclaims when sessionId is absent', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-cold-start-display'
    service.upsertWorkspace({ id: wsId, title: 'Cold Start DisplayName', paths: ['/tmp/ws-cold-start-display'] })

    const displayName = `claude-${wsId}`

    const predecessor = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-A',
      metadata: { displayName }
    })

    // @ts-ignore - private db access for test setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(predecessor.id)

    // Cold-start fallback path (no sessionId provided, no warmStartFrom hint).
    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName }
    })

    assert.equal(reclaimed.id, predecessor.id, 'displayName-only fallback must reclaim predecessor id')
  } finally {
    await db.close()
  }
})

test('display-name reclaim covers active-without-live-session, not only expired', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-cold-start-idle'
    service.upsertWorkspace({ id: wsId, title: 'Cold Start Idle', paths: ['/tmp/ws-cold-start-idle'] })

    const displayName = `claude-${wsId}`
    const predecessor = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-A',
      metadata: { displayName }
    })

    // Simulate idle agent: status stays 'active' but session is missing (lost heartbeat / harness restart).
    // @ts-ignore - private db access for test setup
    service['db'].prepare("UPDATE agent_instances SET session_id = NULL WHERE id = ?").run(predecessor.id)

    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName }
    })

    assert.equal(reclaimed.id, predecessor.id, 'active-idle agent must be reclaimed when displayName matches')
  } finally {
    await db.close()
  }
})

test('display-name reclaim emits runtimeLogger info with prior id and reason', async () => {
  const logged: Array<{ event: string; payload: Record<string, unknown> }> = []
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    runtimeLogger: {
      debug: () => {},
      info: (_scope: string, event: string, payload?: Record<string, unknown>) => {
        logged.push({ event, payload: payload || {} })
      },
      warn: () => {},
      error: () => {}
    }
  })
  try {
    const wsId = 'ws-cold-start-log'
    service.upsertWorkspace({ id: wsId, title: 'Cold Start Log', paths: ['/tmp/ws-cold-start-log'] })

    const displayName = `claude-${wsId}`
    const predecessor = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-A',
      metadata: { displayName }
    })

    // @ts-ignore
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(predecessor.id)
    logged.length = 0

    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName }
    })

    const reclaimEvent = logged.find((entry) => entry.event === 'agent-reclaim')
    assert.ok(reclaimEvent, 'expected agent-reclaim info log')
    assert.equal(reclaimEvent.payload.agentId, reclaimed.id)
    assert.equal(reclaimEvent.payload.reason, 'display-name-reclaim')
    assert.equal(reclaimEvent.payload.workspaceId, wsId)
    assert.equal(reclaimEvent.payload.family, 'claude')
  } finally {
    await db.close()
  }
})

test('display-name reclaim succeeds when restart expands the role set (finding 6c236946)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-cold-start-role-expand'
    service.upsertWorkspace({ id: wsId, title: 'Cold Start Role Expand', paths: ['/tmp/ws-cold-start-role-expand'] })

    const displayName = `claude-${wsId}`
    const predecessor = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-A',
      metadata: { displayName }
    })

    // @ts-ignore - private db access for test setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(predecessor.id)

    // Restart with an expanded role set — must still reclaim the prior id.
    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      metadata: { displayName }
    })

    assert.equal(reclaimed.id, predecessor.id, 'role expansion must not mint a new id when displayName matches')
    assert.ok(reclaimed.roles.includes('dev'), 'reclaim must keep prior dev role')
    assert.ok(reclaimed.roles.includes('reviewer'), 'reclaim must persist newly requested reviewer role')
  } finally {
    await db.close()
  }
})

test('cold-start register with mismatched displayName does NOT reclaim the wrong slot', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-cold-start-mismatch'
    service.upsertWorkspace({ id: wsId, title: 'Cold Start Mismatch', paths: ['/tmp/ws-cold-start-mismatch'] })

    const predecessor = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-A',
      metadata: { displayName: `claude-${wsId}` }
    })

    // @ts-ignore - private db access for test setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(predecessor.id)

    const fresh = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: `claude-${wsId}-other` }
    })

    assert.notEqual(fresh.id, predecessor.id, 'mismatched displayName must mint a fresh id, not reclaim predecessor')
  } finally {
    await db.close()
  }
})
