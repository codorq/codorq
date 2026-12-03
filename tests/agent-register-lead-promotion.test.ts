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

test('agent_register without claimLeadIfMissing does NOT promote to provisional lead even when leadState=missing', async () => {
  const { db, service } = await buildService()
  try {
    const wsId = 'ws-no-claim'
    service.upsertWorkspace({ id: wsId, title: 'No Claim', paths: ['/tmp/ws-no-claim'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead', 'dev']
    })

    const ws = service['getWorkspaceById'](wsId)
    assert.equal(ws?.leadState, 'missing')
    assert.equal(ws?.leadAgentId, undefined)
    assert.equal(agent.isLead, false)
    assert.ok(!agent.leadState, 'leadState should be falsy')

    const transitions = service.listLeadTransitions(wsId)
    assert.equal(transitions.length, 0, 'no implicit-register transition should be recorded')
  } finally {
    await db.close()
  }
})

test('agent_register with claimLeadIfMissing:true grants provisional + records implicit-register transition', async () => {
  const { db, service } = await buildService()
  try {
    const wsId = 'ws-claim-true'
    service.upsertWorkspace({ id: wsId, title: 'Claim True', paths: ['/tmp/ws-claim-true'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['lead', 'dev'],
      claimLeadIfMissing: true
    })

    const ws = service['getWorkspaceById'](wsId)
    assert.equal(ws?.leadState, 'provisional')
    assert.equal(ws?.leadAgentId, agent.id)
    assert.equal(agent.isLead, true)

    const transitions = service.listLeadTransitions(wsId)
    assert.equal(transitions.length, 1)
    assert.equal(transitions[0].trigger, 'implicit-register')
    assert.equal(transitions[0].newLeadAgentId, agent.id)
    assert.equal(transitions[0].newLeadState, 'provisional')
  } finally {
    await db.close()
  }
})

test('agent_register with claimLeadIfMissing:true does NOT displace an existing locked lead', async () => {
  const { db, service } = await buildService()
  try {
    const wsId = 'ws-no-displace'
    service.upsertWorkspace({ id: wsId, title: 'No Displace', paths: ['/tmp/ws-no-displace'] })

    const incumbent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: incumbent.id,
      actorAgentId: 'operator',
      leadState: 'locked'
    })

    const wsBefore = service['getWorkspaceById'](wsId)
    assert.equal(wsBefore?.leadState, 'locked')
    assert.equal(wsBefore?.leadAgentId, incumbent.id)

    const challenger = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead', 'dev'],
      claimLeadIfMissing: true
    })

    const wsAfter = service['getWorkspaceById'](wsId)
    assert.equal(wsAfter?.leadState, 'locked', 'locked lead must not be overwritten')
    assert.equal(wsAfter?.leadAgentId, incumbent.id, 'incumbent lead retained')
    assert.equal(challenger.isLead, false)
  } finally {
    await db.close()
  }
})

test('agent_register with claimLeadIfMissing:true is rejected within the provisional grace window of an existing provisional lead', async () => {
  const { db, service } = await buildService()
  try {
    const wsId = 'ws-prov-grace'
    service.upsertWorkspace({ id: wsId, title: 'Provisional Grace', paths: ['/tmp/ws-prov-grace'] })

    const first = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    assert.equal(first.isLead, true)
    assert.equal(first.leadState, 'provisional')

    const challenger = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead', 'dev'],
      claimLeadIfMissing: true
    })

    const ws = service['getWorkspaceById'](wsId)
    assert.equal(ws?.leadAgentId, first.id, 'provisional lead within grace window not displaced')
    assert.equal(challenger.isLead, false)
  } finally {
    await db.close()
  }
})
