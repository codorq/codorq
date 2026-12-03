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
    semantic: semanticDisabled,
    schedulerDisabled: true
  })
  return { db, service }
}

const meta = (task: { metadata?: Record<string, unknown> }) => (task.metadata || {}) as Record<string, any>

test('lead on-behalf in_progress preserves the explicit assignee and does not attribute implementation to the lead', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-attr-onbehalf'
    service.upsertWorkspace({ id: wsId, title: 'Attr on-behalf', paths: ['/tmp/ws-attr-onbehalf'] })
    const listId = `work::workspace-${wsId}`

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })

    const task = service.createTask({
      listId,
      title: 'On-behalf attribution regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: lead.id })

    const updated = (await service.getTaskByIdAsync(task.id))!
    const m = meta(updated)
    assert.equal(m.assignedAgentId, dev.id, 'execution assignee must remain the dev, not the lead actor')
    assert.equal(m.lastImplementerAgentId, dev.id, 'implementation must not be attributed to the lead')
    assert.notEqual(m.lastImplementerAgentId, lead.id)
    assert.equal(m.routing?.assignedAgentId, dev.id)
    assert.equal(m.routing?.implementationAssignedAgentId, dev.id)
    // Control-plane actor is recorded separately on the transition record.
    assert.equal(m.execution?.lastTransition?.actorAgentId, lead.id, 'transition actor (control-plane writer) must be the lead')
  } finally {
    await db.close()
  }
})

test('lead routing an unassigned ready task to in_progress with an explicit target attributes the target, not the lead', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-attr-route'
    service.upsertWorkspace({ id: wsId, title: 'Attr route', paths: ['/tmp/ws-attr-route'] })
    const listId = `work::workspace-${wsId}`

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })

    const task = service.createTask({
      listId,
      title: 'On-behalf routing regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgentId: lead.id,
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id }
    })

    const updated = (await service.getTaskByIdAsync(task.id))!
    const m = meta(updated)
    assert.equal(m.assignedAgentId, dev.id)
    assert.equal(m.lastImplementerAgentId, dev.id, 'implementation must be attributed to the routed target, not the lead')
    assert.equal(m.routing?.implementationAssignedAgentId, dev.id)
    assert.equal(m.execution?.lastTransition?.actorAgentId, lead.id)
  } finally {
    await db.close()
  }
})

test('normal self-claim attribution is unchanged: actor that owns the work is recorded as implementer', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-attr-self'
    service.upsertWorkspace({ id: wsId, title: 'Attr self', paths: ['/tmp/ws-attr-self'] })
    const listId = `work::workspace-${wsId}`

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })

    const task = service.createTask({
      listId,
      title: 'Self-claim attribution regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })

    const updated = (await service.getTaskByIdAsync(task.id))!
    const m = meta(updated)
    assert.equal(m.assignedAgentId, dev.id)
    assert.equal(m.lastImplementerAgentId, dev.id)
    assert.equal(m.lastImplementerDisplayName, dev.displayName, 'self-claim still stamps the implementer display name')
    assert.equal(m.execution?.lastTransition?.actorAgentId, dev.id)
  } finally {
    await db.close()
  }
})

test('pure self-pull of an unassigned ready task attributes the claiming actor as implementer', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-attr-pull'
    service.upsertWorkspace({ id: wsId, title: 'Attr pull', paths: ['/tmp/ws-attr-pull'] })
    const listId = `work::workspace-${wsId}`

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })

    const task = service.createTask({
      listId,
      title: 'Self-pull attribution regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })

    const updated = (await service.getTaskByIdAsync(task.id))!
    const m = meta(updated)
    assert.equal(m.assignedAgentId, dev.id, 'self-pull pins the claiming agent')
    assert.equal(m.lastImplementerAgentId, dev.id)
    assert.equal(m.execution?.lastTransition?.actorAgentId, dev.id)
  } finally {
    await db.close()
  }
})

test('replacement worker claim overwrites stale ready assignment metadata even when prior assignee is reachable', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-attr-replacement'
    service.upsertWorkspace({ id: wsId, title: 'Attr replacement', paths: ['/tmp/ws-attr-replacement'] })
    const listId = `work::workspace-${wsId}`

    const staleDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['backend_dev'],
      sessionId: 'sess-stale-dev'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: staleDev.id, sessionId: 'sess-stale-dev' })
    const replacementDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['backend_dev'],
      sessionId: 'sess-replacement-dev'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: replacementDev.id, sessionId: 'sess-replacement-dev' })

    const task = service.createTask({
      listId,
      title: 'Replacement self-claim attribution regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['backend_dev'],
        assignedAgentId: staleDev.id,
        routing: {
          assignedAgentId: staleDev.id,
          implementationAssignedAgentId: staleDev.id,
          requiredRoles: ['backend_dev'],
          implementationRequiredRoles: ['backend_dev']
        },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: replacementDev.id })

    const updated = (await service.getTaskByIdAsync(task.id))!
    const m = meta(updated)
    assert.equal(m.assignedAgentId, replacementDev.id, 'replacement self-claim must become the execution assignee')
    assert.equal(m.lastImplementerAgentId, replacementDev.id)
    assert.equal(m.lastImplementerDisplayName, replacementDev.displayName)
    assert.equal(m.routing?.assignedAgentId, replacementDev.id)
    assert.equal(m.routing?.implementationAssignedAgentId, replacementDev.id)
    assert.equal(m.execution?.lastTransition?.actorAgentId, replacementDev.id)

    const ping = service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: replacementDev.id,
      phase: 'replacement claim'
    })
    assert.equal(ping.ok, true)
    if (!ping.ok) throw new Error('expected replacement heartbeat to be accepted')
    assert.equal(ping.actorAgentId, replacementDev.id)
  } finally {
    await db.close()
  }
})
