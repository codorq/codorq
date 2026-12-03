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

function captureWarns(fn: () => void): string[] {
  const warns: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '))
  try {
    fn()
  } finally {
    console.warn = original
  }
  return warns
}

test('createTask: metadata.routing.assignedAgentId without top-level is canonicalized into assignedAgentId', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    agentHeartbeatTtlMs: 60_000
  })

  try {
    const wsId = 'ws-assign-contract'
    service.upsertWorkspace({ id: wsId, title: 'Assignment Contract Test', paths: ['/tmp/ws-assign-contract'] })

    let task: ReturnType<typeof service.createTask>
    const warns = captureWarns(() => {
      task = service.createTask({
        listId: `work::workspace-${wsId}`,
        title: 'Canonicalized Assignment Task',
        // draft: skips executability check and agent-active check
        status: 'draft',
        metadata: {
          namespace: 'work',
          workspaceId: wsId,
          routing: { assignedAgentId: 'some-agent-id' }
        }
      })
    })

    assert.ok(
      !warns.some(w => w.includes('metadata.routing.assignedAgentId')),
      `Unexpected misroute warning after canonicalization: ${JSON.stringify(warns)}`
    )
    assert.equal(task!.metadata?.assignedAgentId, 'some-agent-id')
  } finally {
    await db.close()
  }
})

test('createTask: both routing.assignedAgentId and top-level assignedAgentId — no warning', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    agentHeartbeatTtlMs: 60_000
  })

  try {
    const wsId = 'ws-assign-contract-2'
    service.upsertWorkspace({ id: wsId, title: 'Assignment Contract Test 2', paths: ['/tmp/ws-assign-contract-2'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-contract-2'
    })

    const warns = captureWarns(() => {
      service.createTask({
        listId: `work::workspace-${wsId}`,
        title: 'Correctly Routed Task',
        status: 'draft',
        metadata: {
          namespace: 'work',
          workspaceId: wsId,
          assignedAgentId: agent.id,
          routing: { assignedAgentId: agent.id }
        }
      })
    })

    assert.ok(
      !warns.some(w => w.includes('metadata.routing.assignedAgentId')),
      `Unexpected misroute warning when top-level is present: ${JSON.stringify(warns)}`
    )
  } finally {
    await db.close()
  }
})

test('createTask: top-level assignedAgentId only — no warning (regression coverage)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    agentHeartbeatTtlMs: 60_000
  })

  try {
    const wsId = 'ws-assign-contract-3'
    service.upsertWorkspace({ id: wsId, title: 'Assignment Contract Test 3', paths: ['/tmp/ws-assign-contract-3'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-contract-3'
    })

    const warns = captureWarns(() => {
      service.createTask({
        listId: `work::workspace-${wsId}`,
        title: 'Correctly Assigned Task',
        status: 'draft',
        metadata: {
          namespace: 'work',
          workspaceId: wsId,
          assignedAgentId: agent.id
        }
      })
    })

    assert.ok(
      !warns.some(w => w.includes('metadata.routing.assignedAgentId')),
      `Unexpected misroute warning for valid assignment: ${JSON.stringify(warns)}`
    )
  } finally {
    await db.close()
  }
})

test('createTask: idle assigned agent is a valid dispatch target', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    agentHeartbeatTtlMs: 60_000
  })

  try {
    const wsId = 'ws-assign-contract-idle'
    service.upsertWorkspace({ id: wsId, title: 'Assignment Contract Idle Test', paths: ['/tmp/ws-assign-contract-idle'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-contract-idle'
    })
    db.raw().prepare("UPDATE agent_instances SET status = 'idle' WHERE id = ?").run(agent.id)

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Assign to idle agent',
      status: 'ready',
      metadata: {
        namespace: 'work',
        workspaceId: wsId,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    assert.equal(task.metadata?.assignedAgentId, agent.id)
  } finally {
    await db.close()
  }
})

test('updateTask: metadata.routing.assignedAgentId without top-level is canonicalized into assignedAgentId', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    agentHeartbeatTtlMs: 60_000
  })

  try {
    const wsId = 'ws-assign-contract-4'
    service.upsertWorkspace({ id: wsId, title: 'Assignment Contract Test 4', paths: ['/tmp/ws-assign-contract-4'] })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Task to Misroute',
      status: 'draft',
      metadata: { namespace: 'work', workspaceId: wsId }
    })

    const warns = captureWarns(() => {
      service.updateTask({
        id: task.id,
        metadata: {
          namespace: 'work',
          workspaceId: wsId,
          routing: { assignedAgentId: 'some-agent-id' }
        }
      })
    })

    assert.ok(
      !warns.some(w => w.includes('metadata.routing.assignedAgentId')),
      `Unexpected misroute warning after canonicalization: ${JSON.stringify(warns)}`
    )
    const updated = service['getTaskById'](task.id)
    assert.equal(updated?.metadata?.assignedAgentId, 'some-agent-id')
  } finally {
    await db.close()
  }
})
