import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

test('agent_register with lead role does not claim lead without explicit opt-in', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  try {
    const wsId = 'ws-lead-no-implicit'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS lead no implicit', paths: ['/'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'reviewer']
    })

    assert.equal(agent.isLead, false)
    const ws = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(ws?.leadAgentId, undefined)
    assert.equal(ws?.leadState, 'missing')
  } finally {
    await db.close()
  }
})

test('agent_register claims provisional lead when claimLeadIfMissing is explicit and slot is missing', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  try {
    const wsId = 'ws-lead-explicit'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS lead explicit', paths: ['/'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'reviewer'],
      claimLeadIfMissing: true
    })

    assert.equal(agent.isLead, true)
    assert.equal(agent.leadState, 'provisional')
    const ws = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(ws?.leadAgentId, agent.id)
    assert.equal(ws?.leadState, 'provisional')
  } finally {
    await db.close()
  }
})

test('agent_register explicit claim does not displace an already held locked lead', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  try {
    const wsId = 'ws-lead-held'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS lead held', paths: ['/'] })

    const agentA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: agentA.id,
      actorAgentId: agentA.id
    })

    const agentB = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead', 'dev'],
      claimLeadIfMissing: true
    })

    assert.equal(agentB.isLead, false)
    const ws = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(ws?.leadAgentId, agentA.id)
    assert.equal(ws?.leadState, 'locked')
  } finally {
    await db.close()
  }
})

test('agent_update adding lead role does not claim lead implicitly', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  try {
    const wsId = 'ws-lead-update-no-implicit'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS lead update', paths: ['/'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })

    const updated = await service.updateAgentInstanceAsync({
      agentId: agent.id,
      roles: ['lead', 'dev']
    })

    assert.equal(updated.roles.includes('lead'), true)
    assert.equal(updated.isLead, false)
    const ws = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(ws?.leadState, 'missing')
  } finally {
    await db.close()
  }
})

test('workspace_claim_lead can lock an explicitly selected lead agent', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  try {
    const wsId = 'ws-lead-manual-lock'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS lead manual lock', paths: ['/'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'dev']
    })

    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: agent.id,
      actorAgentId: 'operator'
    })

    const updated = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(updated?.isLead, true)
    assert.equal(updated?.leadState, 'locked')
    const ws = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(ws?.leadAgentId, agent.id)
    assert.equal(ws?.leadState, 'locked')
  } finally {
    await db.close()
  }
})

test('self-claim is rejected when another locked lead exists', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  try {
    const wsId = 'ws-lead-self-claim-blocked'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS lead blocked', paths: ['/'] })

    const agentA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: agentA.id, actorAgentId: agentA.id })

    const agentB = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead']
    })

    await assert.rejects(
      () => service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: agentB.id, actorAgentId: agentB.id }),
      /Self-claim rejected/
    )
    const ws = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(ws?.leadAgentId, agentA.id)
  } finally {
    await db.close()
  }
})
