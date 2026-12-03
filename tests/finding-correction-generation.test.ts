import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import type { TaskStatus } from '../src/tasks/status.js'
import { createTestMemoryDb } from './support/memory-db.js'

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: correction generations preserve claims and exact review handoffs but block acceptance`, async () => {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 } })
    const workspaceId = `generation-${dbEngine}`
    const listId = `work::workspace-${workspaceId}`
    try {
      await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Generation fixture', paths: ['/tmp/generation-fixture'] })
      const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
      const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer', 'qa'] })
      const task = await service.createTaskAsync({ listId, title: 'Correction fixture', status: 'ready', actorAgent: 'human', metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['Fix blockers'], testPlan: ['Generation parity'] } })
      const update = (status: TaskStatus, actorAgentId = dev.id, metadata?: Record<string, unknown>) => service.updateTaskAsync({ id: task.id, status, actorAgentId, ...(metadata ? { metadata } : {}) })
      const sweep = () => (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
      const get = () => service.getTaskByIdAsync(task.id)
      await update('in_progress')
      await update('ready_for_review')
      await update('review_in_progress', reviewer.id)
      const makeFinding = (title: string) => service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: reviewer.id, severity: 'high', category: 'bug', title, detail: 'Blocking correction' })
      const first = await makeFinding('First blocker')
      const second = await makeFinding('Second blocker')
      await sweep()
      assert.equal((await get())?.status, 'changes_required')
      await update('in_progress')
      const eventCount = async () => (await service.listTaskEventsForTaskAsync(task.id)).filter((event) => event.eventType === 'task_updated' && String((event.payload?.scheduler as Record<string, unknown> | undefined)?.reason).startsWith('open_finding_')).length
      const claimedAt = await eventCount()
      assert.equal(claimedAt, 1, 'one correction event covers the entire blocker generation')
      for (let i = 0; i < 3; i++) await sweep()
      assert.equal((await get())?.status, 'in_progress')
      assert.equal(await eventCount(), claimedAt, 'multiple open findings do not oscillate routing')
      await service.updateReviewFindingAsync({ id: second.id, status: 'fixed', actorAgentId: reviewer.id })
      await sweep()
      assert.equal((await get())?.status, 'in_progress', 'closing a sibling blocker preserves the active correction')
      await update('ready_for_review', dev.id, { evidence: { branch: 'fix/generation', commit: 'a'.repeat(40) } })
      const submittedAt = await eventCount()
      for (let i = 0; i < 3; i++) await sweep()
      assert.equal((await get())?.status, 'ready_for_review')
      assert.equal(await eventCount(), submittedAt)
      await update('review_in_progress', reviewer.id)
      await sweep()
      assert.equal((await get())?.status, 'review_in_progress')
      for (const status of ['ready_for_qa', 'qa_in_progress', 'done'] as const) {
        await assert.rejects(update(status, reviewer.id), /blocking review findings remain open/)
      }
      await assert.rejects(update('review_in_progress', dev.id), /./, 'implementer cannot take independent review')
      await service.updateReviewFindingAsync({ id: first.id, status: 'fixed', actorAgentId: reviewer.id })
      await service.updateReviewFindingAsync({ id: first.id, status: 'open', actorAgentId: reviewer.id })
      await sweep()
      assert.equal((await get())?.status, 'changes_required', 'reopened finding starts a new generation')
      await update('in_progress')
      await update('ready_for_review', dev.id, { evidence: { branch: 'fix/generation', commit: 'bad' } })
      await sweep()
      assert.equal((await get())?.status, 'changes_required', 'a handoff without an exact commit cannot bypass correction routing')
      await update('in_progress')
      await update('ready_for_review', dev.id, { evidence: { branch: 'fix/generation', commit: 'b'.repeat(40) } })
      await sweep()
      assert.equal((await get())?.status, 'ready_for_review')
      await makeFinding('New blocker')
      await sweep()
      assert.equal((await get())?.status, 'changes_required', 'a newly discovered blocker invalidates the handoff')
      await update('in_progress')
      await update('ready_for_review', dev.id, { evidence: { branch: 'fix/generation', commit: 'c'.repeat(40) } })
      const frozen = await get()
      await assert.rejects(
        service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: { evidence: { branch: 'fix/generation', commit: 'd'.repeat(40) } } }),
        /the review candidate is fixed/
      )
      assert.deepEqual(await get(), frozen, 'a refused evidence edit does not mutate the review candidate')
      await update('review_in_progress', reviewer.id)
      await update('changes_required', reviewer.id)
      await sweep() // Renew the open-finding generation before the new correction claim.
      await update('in_progress', dev.id, { evidence: { branch: 'fix/generation', commit: 'd'.repeat(40) } })
      assert.equal((await get())?.status, 'in_progress', 'a changed candidate reopens implementation')
      await update('ready_for_review')
      await sweep()
      assert.equal((await get())?.status, 'ready_for_review', 'the changed candidate has a fresh correction handoff')
      await update('review_in_progress', reviewer.id)
      await assert.rejects(update('ready_for_qa', reviewer.id), /blocking review findings remain open/)
    } finally {
      await db.close()
    }
  })
}
