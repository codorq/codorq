import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { violatesStageSeparationOfDuties } from '../src/core/task-stage-routing.js'
import { readSodSourceFallbackSelection, sodFallbackStageForStatus, sodSourceFallbackSelectionFor, withoutSodSourceFallbackSelection } from '../src/core/sod-source-fallback.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { createDeliveryRepo, deliveryEvidence } from './support/delivery-receipt-fixture.js'

for (const { dbEngine, sync } of [{ dbEngine: 'sqlite', sync: true }, { dbEngine: 'sqlite', sync: false }, { dbEngine: 'postgres', sync: false }] as const) {
  test(`${dbEngine} ${sync ? 'sync' : 'async'}: selected source-only QA can finish tested with exact candidate`, async () => {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
    const repo = createDeliveryRepo()
    try {
      const workspaceId = `fallback-tested-${dbEngine}-${sync}`
      await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [repo.repo] })
      const register = (roles: string[]) => service.registerAgentInstance({ workspaceId, family: 'codex', roles, metadata: { nonTerminal: true } })
      const lead = await register(['lead'])
      const dev = await register(['dev', 'qa'])
      const reviewer = await register(['reviewer', 'qa'])
      const qa = await register(['qa'])
      const other = await register(['qa'])
      const task = await service.createTaskAsync({
        listId: `work::workspace-${workspaceId}`, title: 'Authorized QA completion', status: 'ready', actorAgentId: lead.id,
        metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], completionPolicy: 'git', acceptanceCriteria: ['Exact candidate'], testPlan: ['QA fallback completion'], sourceSodActors: { implementers: [], reviewers: [qa.id, other.id] }, ...deliveryEvidence(repo) }
      })
      const update = (status: string, actorAgentId: string) => sync
        ? service.updateTask({ id: task.id, status, actorAgentId })
        : service.updateTaskAsync({ id: task.id, status, actorAgentId })
      await update('in_progress', dev.id)
      await update('ready_for_review', dev.id)
      await update('review_in_progress', reviewer.id)
      const ready = await update('ready_for_qa', reviewer.id)
      assert.equal(violatesStageSeparationOfDuties(ready.metadata, 'tested', qa.id), 'source_actor_qa', 'no authorization or selection means no exception')
      const authorized = await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { routing: { sodSourceFallback: { authorize: true, reason: 'Only source-provenance QA is available' } } } })
      assert.equal(violatesStageSeparationOfDuties(authorized.metadata, 'tested', qa.id), 'source_actor_qa', 'authorization alone is insufficient')
      const now = new Date().toISOString()
      const selected = selectRoleReadyWakeCandidate({
        task: authorized, graph: { list: null, tasks: [authorized], dependencies: [] }, workspace: null,
        agents: [{ ...qa, status: 'idle' }],
        bindings: [{ id: 'fixture-binding', workspaceId, agentId: qa.id, sessionId: 'fixture-session', status: 'live', tmuxSessionName: 'tns-fixture', tmuxWindowIndex: 1, tmuxPaneIndex: 1, createdAt: now, updatedAt: now }],
        agentRoutingScores: new Map([[qa.id, 3]]), occupiedAgentIds: new Set(), refusals: new Map()
      } as any)
      assert.equal(selected?.agent.id, qa.id)
      assert.equal(selected?.sodSourceFallbackSelection?.stage, 'qa')
      ;(service as any).getDispatchableAgentsAsync = async () => ({ dispatchable: [qa], diagnostics: [] })
      await (service as any).assignTaskForIdleWakeAsync(workspaceId, authorized, qa, 'fixture source-only QA', selected!.sodSourceFallbackSelection)
      const claimed = await update('qa_in_progress', qa.id)
      const selection = readSodSourceFallbackSelection(claimed.metadata)
      assert.ok(selection?.claimedAt, 'server stamps the actual claim')
      assert.equal(violatesStageSeparationOfDuties(claimed.metadata, 'tested', other.id), 'source_actor_qa', 'another source actor cannot use the selected exception')
      const pass = await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['exact candidate'], candidateCommit: repo.commit })
      for (const actor of [dev.id, reviewer.id, other.id]) {
        await assert.rejects(async () => update('tested', actor), /cannot (self-QA|perform QA)/)
      }
      // Revocation and removal remain effective even after a valid claim.
      const noSelection = withoutSodSourceFallbackSelection(claimed.metadata!)
      assert.equal(violatesStageSeparationOfDuties(noSelection, 'tested', qa.id), 'source_actor_qa')
      const revoked = JSON.parse(JSON.stringify(claimed.metadata))
      delete revoked.routing.sodSourceFallback.authorization
      assert.equal(violatesStageSeparationOfDuties(revoked, 'tested', qa.id), 'source_actor_qa')
      for (const status of ['ready', 'in_progress', 'changes_required', 'qa_failed', 'cancelled', 'review_in_progress']) {
        assert.equal(sodSourceFallbackSelectionFor(claimed.metadata, status, qa.id), null, `${status} cannot reuse a QA selection`)
      }
      const tested = await update('tested', qa.id)
      assert.equal(tested.status, 'tested')
      assert.equal(readSodSourceFallbackSelection(tested.metadata)?.claimedAt, selection!.claimedAt, 'tested must preserve the claimed QA provenance like done')
      const accepted = tested.metadata?.acceptedCandidate as Record<string, unknown>
      assert.equal(accepted.commit, repo.commit)
      assert.equal(accepted.qaResultId, pass.id)
      assert.equal(accepted.qaAgentId, qa.id)
    } finally {
      repo.cleanup()
      await db.close()
    }
  })
}

test('fallback stage mapping includes QA completion without opening unrelated statuses', () => {
  for (const status of ['ready_for_qa', 'qa_in_progress', 'tested', 'done']) assert.equal(sodFallbackStageForStatus(status), 'qa')
  for (const status of ['draft', 'ready', 'in_progress', 'blocked', 'changes_required', 'qa_failed', 'cancelled']) assert.equal(sodFallbackStageForStatus(status), null)
  for (const status of ['ready_for_review', 'review_in_progress']) assert.equal(sodFallbackStageForStatus(status), 'review')
})
