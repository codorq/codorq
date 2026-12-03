import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { createDeliveryRepo, deliveryEvidence } from './support/delivery-receipt-fixture.js'

// Combined d4878428: fresh findings must stop accepted delivery and preserve subsequent correction
// claims/handoffs. Temporary Git fixtures only; no actual delivery or worktree retirement.
for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: a fresh tested-task blocker gates completion and coalesces the correction generation`, async () => {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: false })
    const delivery = createDeliveryRepo()
    const workspaceId = `combined-delivery-${dbEngine}`
    const listId = `work::workspace-${workspaceId}`
    try {
      await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [delivery.repo] })
      const register = (roles: string[]) => service.registerAgentInstance({ workspaceId, family: 'human', roles })
      const lead = await register(['lead', 'dev'])
      const dev = await register(['dev'])
      const reviewer = await register(['reviewer'])
      const qa = await register(['qa'])
      const task = await service.createTaskAsync({ listId, title: 'Combined correction after tested', status: 'ready', actorAgentId: lead.id,
        metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['No unresolved blocker ships'], testPlan: ['Generation and delivery parity'], completionPolicy: 'git', ...deliveryEvidence(delivery) } })
      const update = (status: string, actorAgentId: string, metadata?: Record<string, unknown>) => service.updateTaskAsync({ id: task.id, status, actorAgentId, ...(metadata ? { metadata } : {}) })
      await update('in_progress', dev.id)
      await update('ready_for_review', dev.id)
      await update('review_in_progress', reviewer.id)
      await update('ready_for_qa', reviewer.id)
      await update('qa_in_progress', qa.id)
      await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['Accepted exact source'], candidateCommit: delivery.commit })
      await update('tested', qa.id)
      assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'tested')
      await service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: reviewer.id, severity: 'high', category: 'bug', title: 'New delivery blocker', detail: 'Fresh finding invalidates completion' })
      await assert.rejects(update('done', lead.id), /blocking review findings remain open/)
      const sweep = () => (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
      await sweep()
      assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'changes_required')
      await update('in_progress', dev.id)
      await sweep()
      await sweep()
      assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'in_progress', 'a tested-origin correction is not repeatedly demoted')
      await update('ready_for_review', dev.id, { evidence: { branch: 'fix/combined-correction', commit: 'a'.repeat(40) } })
      await sweep()
      assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'ready_for_review', 'exact correction handoff remains reviewable')
      await update('review_in_progress', reviewer.id)
      await assert.rejects(update('ready_for_qa', reviewer.id), /blocking review findings remain open/)
    } finally {
      delivery.cleanup()
      await db.close()
    }
  })
}
