import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { createDeliveryRepo, deliveryEvidence } from './support/delivery-receipt-fixture.js'

for (const { dbEngine, sync } of [{ dbEngine: 'sqlite', sync: true }, { dbEngine: 'sqlite', sync: false }, { dbEngine: 'postgres', sync: false }] as const) {
  test(`${dbEngine} ${sync ? 'sync' : 'async'}: fresh blocker must reject QA PASS to tested before scheduler sweep`, async () => {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
    const repo = createDeliveryRepo()
    try {
      const workspaceId = `tested-blocker-${dbEngine}-${sync ? 'sync' : 'async'}`
      await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [repo.repo] })
      const register = (roles: string[]) => service.registerAgentInstance({ workspaceId, family: 'human', roles })
      const lead = await register(['lead', 'dev'])
      const dev = await register(['dev'])
      const reviewer = await register(['reviewer'])
      const qa = await register(['qa'])
      const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'fresh blocker', status: 'ready', actorAgentId: lead.id, metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], completionPolicy: 'git', acceptanceCriteria: ['No open blockers'], testPlan: ['reject tested'], ...deliveryEvidence(repo) } })
      const update = (status: string, actorAgentId: string) => service.updateTaskAsync({ id: task.id, status, actorAgentId })
      await update('in_progress', dev.id)
      await update('ready_for_review', dev.id)
      await update('review_in_progress', reviewer.id)
      await update('ready_for_qa', reviewer.id)
      await update('qa_in_progress', qa.id)
      await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['exact candidate'], candidateCommit: repo.commit })
      await service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: reviewer.id, severity: 'high', category: 'bug', title: 'fresh blocker', detail: 'Must gate tested synchronously' })
      const rejectTested = () => sync
        ? service.updateTask({ id: task.id, status: 'tested', actorAgentId: qa.id })
        : update('tested', qa.id)
      if (sync) assert.throws(rejectTested, /blocking review findings remain open/)
      else await assert.rejects(async () => rejectTested(), /blocking review findings remain open/)
      const unchanged = await service.getTaskByIdAsync(task.id)
      assert.equal(unchanged?.status, 'qa_in_progress', 'refusal happens before the scheduler sweep')
      assert.equal(unchanged?.metadata?.acceptedCandidate, undefined, 'blocked candidate is not frozen')
    } finally {
      repo.cleanup()
      await db.close()
    }
  })
}
