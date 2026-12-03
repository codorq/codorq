import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const logger = createMemoryEventLogger(testFixturePath('events-review-findings-actionable'))
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixturePath('review-findings-actionable'),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('actionable review findings exclude terminal and cross-workspace references', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertWorkspace({ id: 'ws2', title: 'WS2', paths: ['/tmp/ws2'] })
    const author = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['reviewer']
    })

    const activeDraft = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Active task',
      status: 'draft',
      metadata: { workspaceId: 'ws1' }
    })
    const active = service.updateTask({
      id: activeDraft.id,
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['covered']
      }
    })
    const doneDraft = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Done task',
      status: 'draft',
      metadata: { workspaceId: 'ws1' }
    })
    db.raw().prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(doneDraft.id)
    const done = service['getTaskById'](doneDraft.id)!
    const foreignDraft = service.createTask({
      listId: 'work::workspace-ws2',
      title: 'Foreign task',
      status: 'draft',
      metadata: { workspaceId: 'ws2' }
    })
    const foreign = service.updateTask({
      id: foreignDraft.id,
      status: 'ready',
      metadata: {
        workspaceId: 'ws2',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['covered']
      }
    })

    const actionableBlockedDraft = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Actionable blocked task',
      status: 'draft',
      metadata: {
        workspaceId: 'ws1',
        blockedReason: 'awaiting_operator',
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1'],
        ownerAgent: 'codex'
      }
    })
    service.updateTask({
      id: actionableBlockedDraft.id,
      status: 'ready'
    })
    service.updateTask({
      id: actionableBlockedDraft.id,
      status: 'blocked'
    })
    const staleBlockedDraft = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Stale blocked task',
      status: 'draft',
      metadata: {
        workspaceId: 'ws1',
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1'],
        ownerAgent: 'codex'
      }
    })
    service.updateTask({
      id: staleBlockedDraft.id,
      status: 'ready'
    })
    service.updateTask({
      id: staleBlockedDraft.id,
      status: 'blocked'
    })

    service.createReviewFinding({
      workspaceId: 'ws1',
      taskId: active.id,
      authorAgentId: author.id,
      severity: 'medium',
      category: 'bug',
      title: 'Active finding',
      detail: 'Should stay actionable'
    })
    service.createReviewFinding({
      workspaceId: 'ws1',
      taskId: done.id,
      authorAgentId: author.id,
      severity: 'low',
      category: 'docs',
      title: 'Done finding',
      detail: 'Should be filtered'
    })
    db.raw().prepare(`
      INSERT INTO review_findings (
        id, workspace_id, task_id, author_agent_id, severity, category, title, detail, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'foreign-finding',
      'ws1',
      foreign.id,
      author.id,
      'low',
      'risk',
      'Foreign finding',
      'Should be filtered',
      'open',
      new Date().toISOString(),
      new Date().toISOString()
    )

    const raw = await service.listReviewFindingsAsync('ws1', { status: 'open', scope: 'raw' })
    const actionable = await service.listReviewFindingsAsync('ws1', { status: 'open', scope: 'actionable' })

    assert.equal(raw.length, 3)
    assert.equal(actionable.length, 1)
    assert.equal(actionable[0].title, 'Active finding')

    const summaries = await service.getWorkspaceSummariesAsync()
    const ws1Summary = summaries.find((entry) => entry.workspace.id === 'ws1')
    assert.ok(ws1Summary)
    assert.equal(ws1Summary!.openFindingsCount, 1)
    assert.equal(ws1Summary!.openFindingsRawCount, 3)
    assert.equal(ws1Summary!.taskCounts.blocked, 1)
    assert.equal(ws1Summary!.taskCounts.blockedStale, 1)
  } finally {
    await db.close()
  }
})
