import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'

async function setup() {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  return { db, service }
}

test('GET /api/agents/:agentId/binding returns terminal binding payload', async () => {
  const { db, service } = await setup()
  const wsId = 'ws-bindings'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Bindings Workspace', paths: ['/tmp/ws-bindings'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
  const binding = await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id })

  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })

  try {
    const res = await fetch(`http://${runtime.host}:${runtime.port}/api/agents/${agent.id}/binding?workspaceId=${encodeURIComponent(wsId)}`)
    assert.equal(res.status, 200)
    const body = await res.json() as any
    assert.equal(body.ok, true)
    assert.equal(body.binding.id, binding.id)
    assert.equal(body.binding.agentId, agent.id)
    assert.equal(body.binding.workspaceId, wsId)
    assert.equal(body.availability, 'unverified')
    assert.ok(Number.isFinite(Date.parse(body.checkedAt)))
  } finally {
    await runtime.close()
    await db.close()
  }
})

test('POST /api/agents/:agentId/pause pauses and resumes non-bound agents without 404', async () => {
  const { db, service } = await setup()
  const wsId = 'ws-pause-test'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Pause Workspace', paths: ['/tmp/ws-pause'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })

  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })

  try {
    // 1. Pause non-existent agent should fail with 404
    const resFail = await fetch(`http://${runtime.host}:${runtime.port}/api/agents/non-existent/pause?workspaceId=${encodeURIComponent(wsId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' })
    })
    assert.equal(resFail.status, 404)

    // 2. Pause valid agent without binding should succeed (200) and mutate state
    const resPause = await fetch(`http://${runtime.host}:${runtime.port}/api/agents/${agent.id}/pause?workspaceId=${encodeURIComponent(wsId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' })
    })
    assert.equal(resPause.status, 200)
    const bodyPause = await resPause.json() as any
    assert.equal(bodyPause.ok, true)
    assert.equal(bodyPause.paused, true)
    assert.equal(bodyPause.transport, null)
    assert.equal(bodyPause.titleApplied, false)

    // Verify database state updated
    const agentPaused = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(agentPaused?.metadata?.paused, true)

    // 3. Resume should work too
    const resResume = await fetch(`http://${runtime.host}:${runtime.port}/api/agents/${agent.id}/pause?workspaceId=${encodeURIComponent(wsId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' })
    })
    assert.equal(resResume.status, 200)
    const bodyResume = await resResume.json() as any
    assert.equal(bodyResume.ok, true)
    assert.equal(bodyResume.paused, false)

    const agentResumed = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(agentResumed?.metadata?.paused, false)
  } finally {
    await runtime.close()
    await db.close()
  }
})

test('POST /api/workspaces/family-pause pauses and resumes a family', async () => {
  const { db, service } = await setup()
  const wsId = 'ws-family-pause-api'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Family Pause API Workspace', paths: ['/tmp/ws-family-pause-api'] })

  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })

  try {
    const resPause = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/family-pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: wsId,
        family: 'claude',
        action: 'pause',
        reason: 'provider quota exhausted',
        until: 'quota reset',
        updatedBy: 'test'
      })
    })
    assert.equal(resPause.status, 200)
    const bodyPause = await resPause.json() as any
    assert.equal(bodyPause.ok, true)
    assert.equal(bodyPause.familyPauses.length, 1)
    assert.equal(bodyPause.familyPauses[0].family, 'claude')
    assert.equal(bodyPause.familyPauses[0].reason, 'provider quota exhausted')

    const pausedWorkspace = await service.getWorkspaceByIdAsync(wsId)
    assert.equal((pausedWorkspace?.metadata?.familyPauses as any)?.claude?.paused, true)

    const resResume = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/family-pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: wsId, family: 'claude', action: 'resume' })
    })
    assert.equal(resResume.status, 200)
    const bodyResume = await resResume.json() as any
    assert.equal(bodyResume.ok, true)
    assert.deepEqual(bodyResume.familyPauses, [])
  } finally {
    await runtime.close()
    await db.close()
  }
})
