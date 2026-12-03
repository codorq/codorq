import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'

async function setup() {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  return { db, service }
}

test('review finding deduplication', async (t) => {
  const { service, db } = await setup()
  
  const wsId = 'ws1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS1', paths: ['/'] })
  
  const agentA = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  const agentB = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'] })
  
  const task = await service.createTask({
    listId: 'work::workspace-' + wsId,
    title: 'Task 1',
    status: 'ready',
    metadata: { workspaceId: wsId, acceptanceCriteria: ['ac'], testPlan: ['tp'], ownerAgent: 'claude' }
  })

  await t.test('identical finding from same agent should be deduplicated (updated)', async () => {
    const f1 = await service.createReviewFindingAsync({
      workspaceId: wsId,
      taskId: task.id,
      authorAgentId: agentA.id,
      severity: 'medium',
      category: 'bug',
      title: 'Typo in README',
      detail: 'Found a typo in README.md'
    })
    assert.equal(f1.upserted, true)

    const f2 = await service.createReviewFindingAsync({
      workspaceId: wsId,
      taskId: task.id,
      authorAgentId: agentA.id,
      severity: 'high',
      category: 'security',
      title: 'Typo in README',
      detail: 'Updated detail'
    })

    assert.equal(f1.id, f2.id, 'Should have same ID')
    assert.equal(f2.upserted, false, 'Should indicate NOT upserted (updated)')
    assert.equal(f2.severity, 'high', 'Should have updated severity')
    assert.equal(f2.category, 'security', 'Should have updated category')
    assert.equal(f2.detail, 'Updated detail', 'Should have updated detail')
    
    const findings = await service.listReviewFindingsAsync(wsId, { taskId: task.id })
    assert.equal(findings.length, 1, 'Should only have one finding')
  })

  await t.test('same title from different agent should create separate finding', async () => {
    const f3 = await service.createReviewFindingAsync({
      workspaceId: wsId,
      taskId: task.id,
      authorAgentId: agentB.id,
      severity: 'low',
      category: 'bug',
      title: 'Typo in README',
      detail: 'Agent B also found it'
    })

    assert.notEqual(f3.authorAgentId, agentA.id)
    assert.equal(f3.upserted, true, 'Should be a new finding for different agent')
    
    const findings = await service.listReviewFindingsAsync(wsId, { taskId: task.id })
    assert.equal(findings.length, 2, 'Should have two findings (one per agent)')
  })

  await db.close()
})
