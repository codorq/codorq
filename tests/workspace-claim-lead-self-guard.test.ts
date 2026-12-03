import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { MemoryEventLogger, MemoryEventRecord } from '../src/memory/events.js'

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

type CapturedEvent = Omit<MemoryEventRecord, 'timestamp'>

function captureEventLogger(): { logger: MemoryEventLogger; events: CapturedEvent[] } {
  const events: CapturedEvent[] = []
  return {
    events,
    logger: { log: (event) => { events.push(event) } }
  }
}

async function buildService(eventLogger?: MemoryEventLogger) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    eventLogger
  })
  return { db, service }
}

async function seedClearedForeignLead(service: MemoryService, wsId: string) {
  const foreign = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'codex',
    roles: ['lead'],
    claimLeadIfMissing: true
  })
  await service.setWorkspaceLeadAsync({
    workspaceId: wsId,
    agentId: foreign.id,
    actorAgentId: 'operator',
    leadState: 'locked'
  })
  await service.setWorkspaceLeadAsync({
    workspaceId: wsId,
    agentId: null,
    actorAgentId: 'operator'
  })
  return foreign
}

test('self-claim is rejected when a different agent held locked lead within the 30-minute window, and emits lead_claim_blocked', async () => {
  const capture = captureEventLogger()
  const { db, service } = await buildService(capture.logger)
  try {
    const wsId = 'ws-self-reject'
    service.upsertWorkspace({ id: wsId, title: 'Self Reject', paths: ['/tmp/ws-self-reject'] })

    await seedClearedForeignLead(service, wsId)

    const challenger = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead', 'dev']
    })

    await assert.rejects(
      () => service.setWorkspaceLeadAsync({
        workspaceId: wsId,
        agentId: challenger.id,
        actorAgentId: challenger.id
      }),
      /Self-claim rejected: foreign lead existed within the last 30 minutes\./
    )

    const blocked = capture.events.filter((e) => e.action === 'lead_claim_blocked')
    assert.equal(blocked.length, 1)
    assert.equal(blocked[0].entity, 'workspace_lead')
    assert.equal(blocked[0].entityId, wsId)
    assert.equal(blocked[0].metadata?.requestingAgentId, challenger.id)
    assert.equal(blocked[0].metadata?.reason, 'Self-claim rejected: foreign lead existed within the last 30 minutes.')

    const ws = service['getWorkspaceById'](wsId)
    assert.equal(ws?.leadState, 'missing')
    assert.equal(ws?.leadAgentId, undefined)
  } finally {
    await db.close()
  }
})

test('self-claim succeeds when leadState=missing and no foreign locked/stale_locked history exists', async () => {
  const { db, service } = await buildService()
  try {
    const wsId = 'ws-self-clean'
    service.upsertWorkspace({ id: wsId, title: 'Self Clean', paths: ['/tmp/ws-self-clean'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['lead']
    })

    const ws = await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: agent.id,
      actorAgentId: agent.id
    })

    assert.equal(ws.leadState, 'locked')
    assert.equal(ws.leadAgentId, agent.id)
  } finally {
    await db.close()
  }
})

test('self-claim with operatorOverride:true succeeds even when a recent foreign locked lead existed', async () => {
  const capture = captureEventLogger()
  const { db, service } = await buildService(capture.logger)
  try {
    const wsId = 'ws-self-override'
    service.upsertWorkspace({ id: wsId, title: 'Self Override', paths: ['/tmp/ws-self-override'] })

    await seedClearedForeignLead(service, wsId)

    const challenger = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead']
    })

    const ws = await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: challenger.id,
      actorAgentId: challenger.id,
      operatorOverride: true
    })

    assert.equal(ws.leadState, 'locked')
    assert.equal(ws.leadAgentId, challenger.id)

    const blocked = capture.events.filter((e) => e.action === 'lead_claim_blocked')
    assert.equal(blocked.length, 0, 'no block event when override is set')
  } finally {
    await db.close()
  }
})

test('foreign-actor claim (operator reassigning) succeeds with no extra flags and no block event', async () => {
  const capture = captureEventLogger()
  const { db, service } = await buildService(capture.logger)
  try {
    const wsId = 'ws-foreign-actor'
    service.upsertWorkspace({ id: wsId, title: 'Foreign Actor', paths: ['/tmp/ws-foreign-actor'] })

    await seedClearedForeignLead(service, wsId)

    const target = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead']
    })

    const ws = await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: target.id,
      actorAgentId: 'operator'
    })

    assert.equal(ws.leadState, 'locked')
    assert.equal(ws.leadAgentId, target.id)

    const blocked = capture.events.filter((e) => e.action === 'lead_claim_blocked')
    assert.equal(blocked.length, 0)
  } finally {
    await db.close()
  }
})

test('self-claim succeeds when re-locking own previously locked lead even when state is stale_locked', async () => {
  const { db, service } = await buildService()
  try {
    const wsId = 'ws-self-relock'
    service.upsertWorkspace({ id: wsId, title: 'Self Relock', paths: ['/tmp/ws-self-relock'] })

    const sessId = 'sess-relock'
    db.raw().prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)").run(
      sessId,
      'claude',
      new Date().toISOString(),
      new Date().toISOString()
    )

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: sessId,
      claimLeadIfMissing: true
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: agent.id,
      actorAgentId: 'operator',
      leadState: 'locked'
    })

    const staleTime = new Date(Date.now() - 40 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(staleTime, sessId)
    await service.expireAllStaleAgents()

    const wsStale = service['getWorkspaceById'](wsId)
    assert.equal(wsStale?.leadState, 'stale_locked')
    assert.equal(wsStale?.leadAgentId, agent.id)

    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), sessId)
    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: sessId,
      metadata: { displayName: agent.displayName }
    })
    assert.equal(reclaimed.id, agent.id, 'reclaimed same slot')
    assert.equal(reclaimed.status, 'active', 'reclaimed agent should be active')

    const ws = await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: reclaimed.id,
      actorAgentId: reclaimed.id
    })

    assert.equal(ws.leadState, 'locked')
    assert.equal(ws.leadAgentId, reclaimed.id)
  } finally {
    await db.close()
  }
})
