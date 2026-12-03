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

async function setup() {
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

test('task graph portfolio summary separates active sprint, parked backlog, and archive', async () => {
  const { db, service } = await setup()
  try {
    const workspaceId = 'ws-task-graph-portfolio'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: 'Portfolio', paths: ['/tmp/ws-task-graph-portfolio'] })

    const lead = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId: 'lead-live' })
    const liveDev = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: liveDev.id, sessionId: 'dev-live' })
    const staleQa = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['qa'] })

    const activeSummary = service.createTask({
      listId,
      title: 'Active summary',
      status: 'ready',
      priority: 0,
      metadata: {
        workspaceId,
        isSummaryTask: true,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['ship'],
        testPlan: ['verify']
      }
    })
    const readyChild = service.createTask({
      listId,
      title: 'Ready child',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId,
        parentTaskId: activeSummary.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['covered']
      }
    })
    const qaBottleneck = service.createTask({
      listId,
      title: 'QA bottleneck',
      status: 'ready',
      priority: 0,
      metadata: {
        workspaceId,
        parentTaskId: activeSummary.id,
        assignedAgentId: staleQa.id,
        requiredRoles: ['qa'],
        acceptanceCriteria: ['done'],
        testPlan: ['covered']
      }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_qa', qaBottleneck.id)
    const blockedChild = service.createTask({
      listId,
      title: 'Blocked child',
      status: 'ready',
      priority: 2,
      metadata: {
        workspaceId,
        parentTaskId: activeSummary.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['covered']
      }
    })
    service.addTaskDependency({
      taskId: blockedChild.id,
      dependsOnTaskId: readyChild.id,
      actorAgentId: lead.id
    })

    const parkedDraft = service.createTask({
      listId,
      title: 'Historical draft',
      status: 'draft',
      priority: 3,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        backlogDecision: { outcome: 'held', reasonCode: 'parked' }
      }
    })
    const archived = service.createTask({
      listId,
      title: 'Archived done',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId,
        isSummaryTask: true,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['covered']
      }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('done', archived.id)

    const summary = await service.getTaskGraphPortfolioSummaryAsync(listId, { workspaceId })

    assert.equal(summary.totalTasks, 6)
    assert.equal(summary.statusCounts.ready, 2)
    assert.equal(summary.statusCounts.blocked, 1)
    assert.equal(summary.statusCounts.ready_for_qa, 1)
    assert.equal(summary.parkedBacklog.totalTasks, 1)
    assert.equal(summary.parkedBacklog.sample[0]?.id, parkedDraft.id)
    assert.equal(summary.archive.totalTasks, 1)

    const activeRow = summary.activeSprint.summaryRows.find((row) => row.id === activeSummary.id)
    assert.ok(activeRow)
    assert.equal(activeRow!.active, true)
    assert.equal(activeRow!.childCount, 3)
    assert.equal(activeRow!.stageCounts.ready, 1)
    assert.equal(activeRow!.stageCounts.blocked, 1)
    assert.equal(activeRow!.stageCounts.ready_for_qa, 1)
    assert.equal(activeRow!.bottlenecks[0]?.id, qaBottleneck.id)
    assert.equal(activeRow!.staleAssignments[0]?.id, qaBottleneck.id)
    assert.equal(activeRow!.blockers[0]?.id, blockedChild.id)
    assert.ok(activeRow!.nextActions.some((action) => action.includes('stale assignments')))

    const activeExecutionIds = new Set(summary.activeSprint.executionRows.map((row) => row.id))
    assert.ok(activeExecutionIds.has(readyChild.id))
    assert.ok(activeExecutionIds.has(qaBottleneck.id))
    assert.ok(!activeExecutionIds.has(parkedDraft.id))
    assert.ok(!activeExecutionIds.has(archived.id))
    assert.ok(summary.nextActions.some((action) => action.includes('stale assignments')))
    assert.match(summary.note, /mode=lite/)
  } finally {
    await db.close()
  }
})

test('task graph portfolio summary caps rows and keeps backlog retrievable only as samples', async () => {
  const { db, service } = await setup()
  try {
    const workspaceId = 'ws-task-graph-portfolio-capped'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: 'Portfolio capped', paths: ['/tmp/ws-task-graph-portfolio-capped'] })

    for (let i = 0; i < 5; i += 1) {
      service.createTask({
        listId,
        title: `Active summary ${i}`,
        status: 'ready',
        priority: i === 0 ? 0 : 2,
        metadata: {
          workspaceId,
          isSummaryTask: true,
          requiredRoles: ['dev'],
          acceptanceCriteria: ['done'],
          testPlan: ['covered']
        }
      })
      service.createTask({
        listId,
        title: `Parked draft ${i}`,
        status: 'draft',
        priority: 3,
        metadata: {
          workspaceId,
          requiredRoles: ['dev'],
          backlogDecision: { outcome: 'held', reasonCode: 'parked' }
        }
      })
    }

    const summary = await service.getTaskGraphPortfolioSummaryAsync(listId, {
      workspaceId,
      rowLimit: 2,
      sampleLimit: 2
    })

    assert.equal(summary.portfolio.rows.length, 2)
    assert.equal(summary.portfolio.truncated, true)
    assert.equal(summary.activeSprint.summaryRows.length, 2)
    assert.equal(summary.activeSprint.truncated, true)
    assert.equal(summary.parkedBacklog.totalTasks, 5)
    assert.equal(summary.parkedBacklog.sample.length, 2)
    assert.equal(summary.parkedBacklog.truncated, true)
    assert.equal(summary.activeSprint.executionRows.some((row) => row.title.startsWith('Parked draft')), false)
  } finally {
    await db.close()
  }
})
