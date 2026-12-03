import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import {
  buildSessionDigest as buildSessionDigestRecord,
  captureCheckpointDigest,
  getLastActivityDigestRecord
} from '../src/core/session-records.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath, testFixtureRoot } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const eventsDir = testFixturePath('events')
  const logger = createMemoryEventLogger(eventsDir)
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('buildSessionDigest classifies tasks by status', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-digest', title: 'WS', paths: ['/tmp/ws-digest'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-digest',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-digest'
    })
    const listId = 'work::workspace-ws-digest'

    const blocker = service.createTask({
      listId,
      title: 'blocked-task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-digest',
        acceptanceCriteria: ['ac'],
        testPlan: ['tp'],
        assignedAgentId: agent.id
      }
    })
    service.updateTask({ id: blocker.id, status: 'blocked', actorAgent: 'human', actorAgentId: 'human' })

    const inProg = service.createTask({
      listId,
      title: 'in-progress-task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-digest',
        acceptanceCriteria: ['ac'],
        testPlan: ['tp'],
        assignedAgentId: agent.id
      }
    })
    service.updateTask({ id: inProg.id, status: 'in_progress', actorAgent: 'antigravity', actorAgentId: agent.id })

    const review = service.createTask({
      listId,
      title: 'review-queue-task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-digest',
        acceptanceCriteria: ['ac'],
        testPlan: ['tp'],
        assignedAgentId: agent.id
      }
    })
    service.updateTask({ id: review.id, status: 'in_progress', actorAgent: 'antigravity', actorAgentId: agent.id })
    service.updateTask({ id: review.id, status: 'ready_for_review', actorAgent: 'antigravity', actorAgentId: agent.id })

    const digest = await service.buildSessionDigest({
      workspaceId: 'ws-digest',
      agentId: agent.id,
      hoursBack: 24
    })

    assert.equal(digest.openBlockers.length, 1)
    assert.match(digest.openBlockers[0], /blocked-task: blocked/)

    assert.equal(digest.handoffs.length, 1)
    assert.match(digest.handoffs[0], new RegExp(`in-progress-task \\[in_progress\\] assigned ${agent.id}`))

    assert.equal(digest.nextSteps.length, 1)
    assert.match(digest.nextSteps[0], /review-queue-task \[ready_for_review\]/)

    const transitions = digest.recentChanges.filter((line) => line.includes('->'))
    assert.ok(transitions.length >= 3, `expected status transitions, got ${digest.recentChanges.length}`)
    assert.ok(
      digest.recentChanges.some((line) => line.includes('blocked-task') && line.includes('-> blocked')),
      'blocked transition missing'
    )
  } finally {
    await db.close()
  }
})

test('buildSessionDigest prioritizes focus agent in handoffs', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-focus', title: 'WS', paths: ['/tmp/ws-focus'] })
    const listId = 'work::workspace-ws-focus'

    const agents: Array<{ id: string; family: 'antigravity' | 'codex' | 'claude' }> = []
    let n = 0
    for (const family of ['antigravity', 'codex', 'claude', 'antigravity'] as const) {
      const a = await service.registerAgentInstance({
        workspaceId: 'ws-focus',
        family,
        roles: ['dev'],
        sessionId: `sess-${family}-${n++}`
      })
      agents.push({ id: a.id, family })
    }
    const focus = agents[2].id

    for (const owner of agents) {
      const t = service.createTask({
        listId,
        title: `task-${owner.id}`,
        status: 'ready',
        metadata: {
          workspaceId: 'ws-focus',
          acceptanceCriteria: ['ac'],
          testPlan: ['tp'],
          assignedAgentId: owner.id
        }
      })
      service.updateTask({ id: t.id, status: 'in_progress', actorAgent: owner.family, actorAgentId: owner.id })
    }

    const digest = await service.buildSessionDigest({
      workspaceId: 'ws-focus',
      agentId: focus,
      hoursBack: 24
    })

    assert.equal(digest.handoffs.length, 4)
    assert.match(digest.handoffs[0], new RegExp(`assigned ${focus}$`))
  } finally {
    await db.close()
  }
})

test('buildSessionDigest focus prefix matches family hint', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-prefix', title: 'WS', paths: ['/tmp/ws-prefix'] })
    const listId = 'work::workspace-ws-prefix'
    const claudeAgent = await service.registerAgentInstance({
      workspaceId: 'ws-prefix',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-claude'
    })
    const codexAgent = await service.registerAgentInstance({
      workspaceId: 'ws-prefix',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-codex'
    })
    for (const owner of [codexAgent, claudeAgent]) {
      const t = service.createTask({
        listId,
        title: `task-${owner.family}`,
        status: 'ready',
        metadata: {
          workspaceId: 'ws-prefix',
          acceptanceCriteria: ['ac'],
          testPlan: ['tp'],
          assignedAgentId: owner.id
        }
      })
      service.updateTask({ id: t.id, status: 'in_progress', actorAgent: owner.family, actorAgentId: owner.id })
    }

    const digest = await service.buildSessionDigest({
      workspaceId: 'ws-prefix',
      agentId: 'claude',
      hoursBack: 24
    })

    assert.equal(digest.handoffs.length, 2)
    assert.match(digest.handoffs[0], new RegExp(`assigned ${claudeAgent.id}$`))
  } finally {
    await db.close()
  }
})

test('captureCheckpoint persists auto-digest round-trip via getLastActivityDigest', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-roundtrip', title: 'WS', paths: ['/tmp/ws-roundtrip'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-roundtrip',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-roundtrip'
    })
    const listId = 'work::workspace-ws-roundtrip'

    const blocked = service.createTask({
      listId,
      title: 'blocked-it',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-roundtrip',
        acceptanceCriteria: ['ac'],
        testPlan: ['tp'],
        assignedAgentId: agent.id
      }
    })
    service.updateTask({ id: blocked.id, status: 'blocked', actorAgent: 'human', actorAgentId: 'human' })

    const inProg = service.createTask({
      listId,
      title: 'in-progress-it',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-roundtrip',
        acceptanceCriteria: ['ac'],
        testPlan: ['tp'],
        assignedAgentId: agent.id
      }
    })
    service.updateTask({ id: inProg.id, status: 'in_progress', actorAgent: 'claude', actorAgentId: agent.id })

    const review = service.createTask({
      listId,
      title: 'review-it',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-roundtrip',
        acceptanceCriteria: ['ac'],
        testPlan: ['tp'],
        assignedAgentId: agent.id
      }
    })
    service.updateTask({ id: review.id, status: 'in_progress', actorAgent: 'claude', actorAgentId: agent.id })
    service.updateTask({ id: review.id, status: 'ready_for_review', actorAgent: 'claude', actorAgentId: agent.id })

    const auto = await service.buildSessionDigest({
      workspaceId: 'ws-roundtrip',
      agentId: agent.id,
      hoursBack: 24
    })

    const persisted = await service.captureCheckpoint({
      workspaceId: 'ws-roundtrip',
      trigger: 'pre_compact',
      recentChanges: auto.recentChanges,
      openBlockers: auto.openBlockers,
      handoffs: auto.handoffs,
      nextSteps: auto.nextSteps,
      staleRecoveryNote: 'roundtrip-test'
    })

    const stored = await service.getLastActivityDigest('ws-roundtrip')
    assert.ok(stored, 'expected digest persisted')
    assert.deepEqual(stored.recentChanges, persisted.recentChanges)
    assert.deepEqual(stored.openBlockers, persisted.openBlockers)
    assert.deepEqual(stored.handoffs, persisted.handoffs)
    assert.deepEqual(stored.nextSteps, persisted.nextSteps)
    assert.equal(stored.staleRecoveryNote, 'roundtrip-test')

    assert.deepEqual(stored.openBlockers, auto.openBlockers)
    assert.deepEqual(stored.handoffs, auto.handoffs)
    assert.deepEqual(stored.nextSteps, auto.nextSteps)
    assert.deepEqual(stored.recentChanges, auto.recentChanges)
    assert.ok(stored.openBlockers.length === 1)
    assert.ok(stored.handoffs.length === 1)
    assert.ok(stored.nextSteps.length === 1)
    assert.ok(stored.recentChanges.length >= 3)
  } finally {
    await db.close()
  }
})

test('session-records digest helpers work directly behind the MemoryService facade', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-direct', title: 'WS', paths: ['/tmp/ws-direct'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-direct',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-direct'
    })
    const listId = 'work::workspace-ws-direct'
    const task = service.createTask({
      listId,
      title: 'direct-helper-task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-direct',
        acceptanceCriteria: ['ac'],
        testPlan: ['tp'],
        assignedAgentId: agent.id
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgent: 'codex', actorAgentId: agent.id })

    const invalidated: string[] = []
    const events: Array<{ entity: string; entityId?: string; metadata?: Record<string, unknown> }> = []
    const deps = {
      adapter: db.getAdapter(),
      namespace: 'work',
      invalidateCaches: (workspaceId?: string) => {
        if (workspaceId) invalidated.push(workspaceId)
      },
      logEvent: (event: { entity: string; entityId?: string; metadata?: Record<string, unknown> }) => {
        events.push(event)
      },
      createMemoryCandidate: async () => ({ id: 'candidate-direct' })
    }

    const auto = await buildSessionDigestRecord(deps, {
      workspaceId: 'ws-direct',
      agentId: agent.id,
      hoursBack: 24
    })
    assert.equal(auto.handoffs.length, 1)
    assert.match(auto.handoffs[0], /direct-helper-task \[in_progress\]/)

    const persisted = await captureCheckpointDigest(deps, {
      workspaceId: 'ws-direct',
      trigger: 'pre_compact',
      handoffs: auto.handoffs,
      actorAgentId: agent.id
    })
    const stored = await getLastActivityDigestRecord(deps, 'ws-direct')

    assert.deepEqual(stored?.handoffs, persisted.handoffs)
    assert.deepEqual(invalidated, ['ws-direct'])
    assert.deepEqual(events.map((event) => event.entity), ['checkpoint'])
    assert.equal(events[0]?.metadata?.trigger, 'pre_compact')
  } finally {
    await db.close()
  }
})

test('buildSessionDigest truncates long titles', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-trunc', title: 'WS', paths: ['/tmp/ws-trunc'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-trunc',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-trunc'
    })
    const listId = 'work::workspace-ws-trunc'
    const longTitle = 'X'.repeat(500)
    const t = service.createTask({
      listId,
      title: longTitle,
      status: 'ready',
      metadata: {
        workspaceId: 'ws-trunc',
        acceptanceCriteria: ['ac'],
        testPlan: ['tp'],
        assignedAgentId: agent.id
      }
    })
    service.updateTask({ id: t.id, status: 'blocked', actorAgent: 'human', actorAgentId: 'human' })

    const digest = await service.buildSessionDigest({
      workspaceId: 'ws-trunc',
      hoursBack: 24
    })

    assert.equal(digest.openBlockers.length, 1)
    assert.ok(digest.openBlockers[0].length <= 200, `expected <= 200 chars, got ${digest.openBlockers[0].length}`)
    assert.ok(digest.openBlockers[0].endsWith('…'))
  } finally {
    await db.close()
  }
})
