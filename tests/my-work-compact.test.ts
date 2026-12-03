import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { OPERATOR_OUTPUT_REMINDER } from '../scripts/lib/format-checkpoint.mjs'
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

function recordChannelRow(
  rawDb: any,
  topic: string,
  sender: string,
  message: string,
  timestamp: string,
  metadata: Record<string, unknown>
) {
  rawDb.prepare(
    'INSERT OR IGNORE INTO sessions (id, agent, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  ).run(topic, 'channel', topic, timestamp, timestamp)
  rawDb.prepare(
    'INSERT INTO messages (session_id, role, content, timestamp, metadata_json) VALUES (?, ?, ?, ?, ?)'
  ).run(topic, sender, message, timestamp, JSON.stringify(metadata))
}

test('workspace_my_work compact (default) caps findings, results, channel attention and reports totals', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-compact-1'
    service.upsertWorkspace({ id: wsId, title: 'Compact 1', paths: ['/tmp/ws-compact-1'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: dev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    const listId = `work::workspace-${wsId}`
    const tasks = []
    for (let i = 0; i < 8; i++) {
      const task = service.createTask({
        listId,
        title: `Task ${i}`,
        status: 'ready',
        metadata: {
          workspaceId: wsId,
          requiredRoles: ['dev'],
          acceptanceCriteria: ['a'],
          testPlan: ['b']
        }
      })
      tasks.push(task)
    }

    for (let i = 0; i < 6; i++) {
      service.createReviewFinding({
        workspaceId: wsId,
        taskId: tasks[i].id,
        authorAgentId: dev.id,
        actorAgent: 'claude',
        severity: 'medium',
        category: 'bug',
        detail: 'detail',
        title: `Finding ${i}`
      })
    }

    // qa_result_add applies the QA stage role guard, so a QA agent records the result.
    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
    for (let i = 0; i < 5; i++) {
      service.addQaResult({
        workspaceId: wsId,
        taskId: tasks[i].id,
        agentId: qa.id,
        actorAgent: 'claude',
        outcome: 'pass',
        plannedChecks: ['unit'],
        executedChecks: ['unit']
      })
    }

    const rawDb = db.raw()
    const baseTs = Date.now()
    for (let i = 0; i < 10; i++) {
      const ts = new Date(baseTs - i * 1000).toISOString()
      recordChannelRow(
        rawDb,
        `workspace/${wsId}/agent/${dev.id}`,
        'lead',
        `Direct instruction ${i}`,
        ts,
        { type: 'instruction' }
      )
    }

    const compact = await service.workspaceMyWork(wsId, dev.id)
    assert.equal(compact.ok, true)
    assert.equal(compact.detail, 'compact', 'default detail should be compact')
    assert.equal(compact.operatorOutputReminder, OPERATOR_OUTPUT_REMINDER)
    assert.match(compact.operatorOutputReminder, /displayName\/callsign and task title/)
    assert.ok(compact.openFindings.length <= 3, `compact openFindings should cap at 3, got ${compact.openFindings.length}`)
    assert.equal(compact.openFindingsTotal, 6)
    assert.ok(compact.recentResults.length <= 3, `compact recentResults should cap at 3, got ${compact.recentResults.length}`)
    assert.equal(compact.recentResultsTotal, 5)
    assert.ok(compact.channelAttention.length <= 5, `compact channelAttention should cap at 5, got ${compact.channelAttention.length}`)
    assert.ok(compact.channelAttentionTotal !== undefined)
    assert.ok(compact.channelAttentionTotal >= compact.channelAttention.length)
  } finally {
    await db.close()
  }
})

test('workspace_my_work full preserves legacy verbose payload', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-compact-2'
    service.upsertWorkspace({ id: wsId, title: 'Compact 2', paths: ['/tmp/ws-compact-2'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: dev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    const listId = `work::workspace-${wsId}`
    for (let i = 0; i < 6; i++) {
      const task = service.createTask({
        listId,
        title: `Task ${i}`,
        status: 'ready',
        metadata: {
          workspaceId: wsId,
          requiredRoles: ['dev'],
          acceptanceCriteria: ['a'],
          testPlan: ['b']
        }
      })
      service.createReviewFinding({
        workspaceId: wsId,
        taskId: task.id,
        authorAgentId: dev.id,
        actorAgent: 'claude',
        severity: 'medium',
        category: 'bug',
        detail: 'detail',
        title: `Finding ${i}`
      })
    }

    const full = await service.workspaceMyWork(wsId, dev.id, 10, { detail: 'full' })
    assert.equal(full.ok, true)
    assert.equal(full.detail, 'full')
    assert.equal(full.operatorOutputReminder, OPERATOR_OUTPUT_REMINDER)
    assert.equal(full.openFindings.length, 6, 'full mode returns the historical findings up to legacy cap')
    assert.equal(full.openFindingsTotal, 6)
  } finally {
    await db.close()
  }
})

test('workspace_my_work full hard-caps findings for payload diet while preserving the total (P1.1)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-compact-fulldiet'
    service.upsertWorkspace({ id: wsId, title: 'Full diet', paths: ['/tmp/ws-compact-fulldiet'] })

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })

    const listId = `work::workspace-${wsId}`
    for (let i = 0; i < 14; i++) {
      const task = service.createTask({
        listId,
        title: `Task ${i}`,
        status: 'ready',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
      })
      service.createReviewFinding({
        workspaceId: wsId,
        taskId: task.id,
        authorAgentId: dev.id,
        actorAgent: 'claude',
        severity: 'medium',
        category: 'bug',
        detail: 'detail',
        title: `Finding ${i}`
      })
    }

    const full = await service.workspaceMyWork(wsId, dev.id, 10, { detail: 'full' })
    assert.equal(full.ok, true)
    assert.ok(full.openFindings.length <= 10, `full openFindings must hard-cap at 10, got ${full.openFindings.length}`)
    assert.equal(full.openFindingsTotal, 14, 'total still reflects every open finding so nothing is silently hidden')
  } finally {
    await db.close()
  }
})

test('workspace_my_work includes operator-readable task display references', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-display-ref'
    service.upsertWorkspace({ id: wsId, title: 'Display Ref', paths: ['/tmp/ws-display-ref'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: dev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    const listId = `work::workspace-${wsId}`
    const summary = service.createTask({
      listId,
      title: 'UI recovery',
      status: 'draft',
      metadata: { workspaceId: wsId }
    })
    const child = service.createTask({
      listId,
      title: 'Fix workspace drilldown route',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        parentSummaryTaskId: summary.id,
        // An approved child: an unapproved one is lead coordination work and loses its worker
        // assignment (task e342a021).
        executionReady: true,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    service.createReviewFinding({
      workspaceId: wsId,
      taskId: child.id,
      authorAgentId: dev.id,
      actorAgent: 'claude',
      severity: 'medium',
      category: 'bug',
      detail: 'detail',
      title: 'Finding title'
    })
    // qa_result_add applies the QA stage role guard, so a QA agent records the result.
    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
    service.addQaResult({
      workspaceId: wsId,
      taskId: child.id,
      agentId: qa.id,
      actorAgent: 'claude',
      outcome: 'pass',
      plannedChecks: ['smoke'],
      executedChecks: ['smoke']
    })

    const work = await service.workspaceMyWork(wsId, dev.id, 10, { detail: 'full', includeRecentResults: true })
    assert.equal(work.ok, true)
    assert.equal(work.assignedToMe[0]?.summaryTaskId, summary.id)
    assert.equal(work.assignedToMe[0]?.summaryTitle, 'UI recovery')
    assert.equal(work.assignedToMe[0]?.displayRef, `UI recovery > Fix workspace drilldown route (${child.id})`)
    assert.equal(work.openFindings[0]?.taskTitle, 'Fix workspace drilldown route')
    assert.equal(work.openFindings[0]?.taskDisplayRef, `UI recovery > Fix workspace drilldown route (${child.id})`)
    assert.equal(work.recentResults[0]?.taskTitle, 'Fix workspace drilldown route')
    assert.equal(work.recentResults[0]?.taskDisplayRef, `UI recovery > Fix workspace drilldown route (${child.id})`)
  } finally {
    await db.close()
  }
})

test('workspace_my_work compact dedups channel rows that report the same task/status', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-compact-3'
    service.upsertWorkspace({ id: wsId, title: 'Compact 3', paths: ['/tmp/ws-compact-3'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: dev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    const rawDb = db.raw()
    const baseTs = Date.now()
    const taskId = 'task-xyz'
    for (let i = 0; i < 4; i++) {
      const ts = new Date(baseTs - i * 1000).toISOString()
      recordChannelRow(
        rawDb,
        `workspace/${wsId}/agent/${dev.id}`,
        'lead',
        `Task ${taskId} -> in_progress (msg ${i})`,
        ts,
        { type: 'instruction', taskId, status: 'in_progress' }
      )
    }
    recordChannelRow(
      rawDb,
      `workspace/${wsId}/agent/${dev.id}`,
      'lead',
      `Task ${taskId} -> ready_for_review`,
      new Date(baseTs + 1000).toISOString(),
      { type: 'instruction', taskId, status: 'ready_for_review' }
    )

    const compact = await service.workspaceMyWork(wsId, dev.id)
    assert.equal(compact.ok, true)

    const matchingTaskId = compact.channelAttention.filter((row) => row.eventTaskId === taskId)
    const statuses = new Set(matchingTaskId.map((row) => row.eventStatus))
    assert.equal(matchingTaskId.length, statuses.size, 'compact mode keeps at most one row per (taskId,status)')
    assert.ok(statuses.has('in_progress'))
    assert.ok(statuses.has('ready_for_review'))

    const full = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(full.ok, true)
    const fullMatching = full.channelAttention.filter((row) => {
      const meta = row.metadata as Record<string, unknown> | undefined
      return meta?.taskId === taskId
    })
    assert.ok(fullMatching.length > matchingTaskId.length, 'full mode preserves duplicates')
  } finally {
    await db.close()
  }
})
