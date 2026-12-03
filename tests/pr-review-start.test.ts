import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const logger = createMemoryEventLogger(testFixturePath('events-pr-review-start'))
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixturePath('pr-review-start'),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('startPrReviewAsync parses a GitHub PR URL and persists provider + repo + number', async () => {
  const { db, service } = await createTestService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-pr', title: 'ws-pr', namespace: 'work', paths: ['/ws-pr'], primaryPath: '/ws-pr' })
    service.upsertTaskList({ id: 'work::workspace-ws-pr', title: 'ws-pr' })
    const actor = await service.registerAgentInstance({ workspaceId: 'ws-pr', family: 'claude', roles: ['reviewer', 'lead'] })

    const result = await service.startPrReviewAsync({
      workspaceId: 'ws-pr',
      prUrl: 'https://github.com/acme/web/pull/123',
      actorAgentId: actor.id
    })

    assert.equal(result.summaryTask.metadata?.kind, 'pr_review')
    assert.equal(result.summaryTask.metadata?.prProvider, 'github')
    assert.equal(result.summaryTask.metadata?.prOrg, 'acme')
    assert.equal(result.summaryTask.metadata?.prRepo, 'web')
    assert.equal(result.summaryTask.metadata?.prNumber, '123')
    assert.equal(result.reviewTasks.length, 2, 'default reviewer split is two reviewers')
    for (const child of result.reviewTasks) {
      assert.equal(child.metadata?.kind, 'pr_review')
      assert.deepEqual(child.metadata?.requiredRoles, ['reviewer'])
      assert.equal(child.metadata?.summaryTaskId, result.summaryTask.id)
    }
  } finally {
    await db.close()
  }
})

test('startPrReviewAsync captures optional base/head/commitRange/mergeBase/relatedTickets', async () => {
  const { db, service } = await createTestService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-pr-meta', title: 'ws-pr-meta', namespace: 'work', paths: ['/ws-pr-meta'], primaryPath: '/ws-pr-meta' })
    service.upsertTaskList({ id: 'work::workspace-ws-pr-meta', title: 'ws-pr-meta' })
    const actor = await service.registerAgentInstance({ workspaceId: 'ws-pr-meta', family: 'claude', roles: ['reviewer', 'lead'] })

    const result = await service.startPrReviewAsync({
      workspaceId: 'ws-pr-meta',
      prUrl: 'https://github.com/acme/web/pull/456',
      actorAgentId: actor.id,
      baseBranch: 'main',
      headBranch: 'feat/checkout',
      commitRange: 'main..feat/checkout',
      mergeBase: 'abc1234567',
      relatedTickets: ['PROJ-101', 'PROJ-102']
    })

    const meta = result.summaryTask.metadata ?? {}
    assert.equal(meta.prBaseBranch, 'main')
    assert.equal(meta.prHeadBranch, 'feat/checkout')
    assert.equal(meta.prCommitRange, 'main..feat/checkout')
    assert.equal(meta.prMergeBase, 'abc1234567')
    assert.deepEqual(meta.prRelatedTickets, ['PROJ-101', 'PROJ-102'])

    const desc = result.summaryTask.description ?? ''
    assert.match(desc, /Base: main/)
    assert.match(desc, /Head: feat\/checkout/)
    assert.match(desc, /Commit range: main\.\.feat\/checkout/)
    assert.match(desc, /Merge base: abc1234567/)
    assert.match(desc, /Related tickets: PROJ-101, PROJ-102/)
  } finally {
    await db.close()
  }
})

test('startPrReviewAsync respects reviewerCount=1 (single reviewer split)', async () => {
  const { db, service } = await createTestService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-pr-solo', title: 'ws-pr-solo', namespace: 'work', paths: ['/ws-pr-solo'], primaryPath: '/ws-pr-solo' })
    service.upsertTaskList({ id: 'work::workspace-ws-pr-solo', title: 'ws-pr-solo' })
    const actor = await service.registerAgentInstance({ workspaceId: 'ws-pr-solo', family: 'claude', roles: ['reviewer', 'lead'] })

    const result = await service.startPrReviewAsync({
      workspaceId: 'ws-pr-solo',
      prUrl: 'https://bitbucket.org/team/api/pull-requests/9',
      actorAgentId: actor.id,
      reviewerCount: 1
    })

    assert.equal(result.summaryTask.metadata?.prProvider, 'bitbucket')
    assert.equal(result.reviewTasks.length, 1)

    const three = await service.startPrReviewAsync({
      workspaceId: 'ws-pr-solo',
      prUrl: 'https://bitbucket.org/team/api/pull-requests/10',
      actorAgentId: actor.id,
      reviewerCount: 3
    })
    assert.equal(three.reviewTasks.length, 3)
    assert.match(three.reviewTasks[0].title, /^\[Review A\]/)
    assert.match(three.reviewTasks[1].title, /^\[Review B\]/)
    assert.match(three.reviewTasks[2].title, /^\[Review C\]/)
  } finally {
    await db.close()
  }
})

test('startPrReviewAsync rejects malformed input', async () => {
  const { db, service } = await createTestService()
  try {
    await assert.rejects(
      service.startPrReviewAsync({ workspaceId: 'ws-x', prUrl: 'not-a-url', actorAgentId: 'agent-x' }),
      /Invalid|url/i
    )
    await assert.rejects(
      service.startPrReviewAsync({ prUrl: 'https://github.com/a/b/pull/1', actorAgentId: 'agent-x' }),
      /workspaceId|Required/i
    )
  } finally {
    await db.close()
  }
})
