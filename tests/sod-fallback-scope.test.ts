import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService, type TaskRecord } from '../src/core/service.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { violatesStageSeparationOfDuties } from '../src/core/task-stage-routing.js'
import { readSodSourceFallbackAuthorization, readSodSourceFallbackSelection } from '../src/core/sod-source-fallback.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { createDeliveryRepo, deliveryEvidence } from './support/delivery-receipt-fixture.js'

// Task a04bc417. A lead authorized the source-provenance QA fallback for historical review/QA
// participants only, but the scheduler selected and the task accepted a claim from an agent that
// implemented a source task: the authorization had no machine-readable scope, only reason prose.
// The scope is now structured and enforced at selection, claim, result and tested.

const REASON = 'No independent QA; historical source review/QA participants only'

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  async function fixture() {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
    const repo = createDeliveryRepo()
    const workspaceId = `sod-scope-${dbEngine}-${randomUUID().slice(0, 8)}`
    await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [repo.repo] })
    const register = (roles: string[]) => service.registerAgentInstance({ workspaceId, family: 'codex', roles: roles as any, metadata: { nonTerminal: true } })
    const lead = await register(['lead'])
    const integrator = await register(['dev'])
    const reviewer = await register(['reviewer'])
    const sourceImplementer = await register(['dev', 'qa'])
    const sourceReviewer = await register(['reviewer', 'qa'])
    const task = await service.createTaskAsync({
      listId: `work::workspace-${workspaceId}`, title: 'Integrate source', status: 'ready', actorAgentId: lead.id,
      metadata: {
        workspaceId, assignedAgentId: integrator.id, requiredRoles: ['dev'], completionPolicy: 'git',
        acceptanceCriteria: ['AC'], testPlan: ['TP'], ...deliveryEvidence(repo),
        sourceSodActors: { implementers: [sourceImplementer.id], reviewers: [sourceReviewer.id] }
      }
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: integrator.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: integrator.id })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const readyForQa = await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    const authorize = (scope: Record<string, unknown> = {}) => service.updateTaskAsync({
      id: task.id, actorAgentId: lead.id, metadata: { routing: { sodSourceFallback: { authorize: true, reason: REASON, ...scope } } }
    })
    const select = (current: TaskRecord, agentIds: string[]) => {
      const refusals = new Map<string, string>()
      const now = new Date().toISOString()
      const candidate = selectRoleReadyWakeCandidate({
        task: current, graph: { list: null, tasks: [current], dependencies: [] }, workspace: null,
        agents: agentIds.map((id) => ({ id, family: 'codex', roles: ['qa'], status: 'idle', displayName: id, registeredAt: now, updatedAt: now, metadata: {} })),
        bindings: agentIds.map((id, index) => ({ id: `binding-${id}`, workspaceId, agentId: id, sessionId: `session-${id}`, status: 'live', tmuxSessionName: 'tns-scope', tmuxWindowIndex: 1, tmuxPaneIndex: index + 1, createdAt: now, updatedAt: now })),
        agentRoutingScores: new Map(agentIds.map((id) => [id, 3])), occupiedAgentIds: new Set(), refusals
      } as any)
      return { candidate, refusals }
    }
    const assign = async (current: TaskRecord, agentId: string, selected: ReturnType<typeof select>['candidate']) => {
      const agent = (await (service as any).getAgentInstanceByIdAsync(agentId))!
      ;(service as any).getDispatchableAgentsAsync = async () => ({ dispatchable: [agent], diagnostics: [] })
      await (service as any).assignTaskForIdleWakeAsync(workspaceId, current, agent, 'fixture fallback', selected!.sodSourceFallbackSelection)
      return (await service.getTaskByIdAsync(task.id))!
    }
    return { db, service, repo, workspaceId, lead, sourceImplementer, sourceReviewer, task, readyForQa, authorize, select, assign }
  }

  test(`${dbEngine}: the default scope never selects a source implementer, even when nobody else is eligible`, async () => {
    const f = await fixture()
    try {
      const authorized = await f.authorize()
      const authorization = readSodSourceFallbackAuthorization(authorized.metadata)
      assert.equal(authorization?.allowSourceImplementers, false, 'safe default')
      assert.equal(authorization?.allowedAgentIds, undefined)

      const alone = f.select(authorized, [f.sourceImplementer.id])
      assert.equal(alone.candidate, null, 'the observed Theta case: the only source-only candidate implemented a source task')
      assert.equal(alone.refusals.get(f.sourceImplementer.id), 'separation_of_duties', 'the lead still sees the strand')

      const both = f.select(authorized, [f.sourceImplementer.id, f.sourceReviewer.id])
      assert.equal(both.candidate?.agent.id, f.sourceReviewer.id, 'a historical reviewer/QA participant is the legitimate fallback')
      const selection = both.candidate!.sodSourceFallbackSelection!
      assert.deepEqual(selection.candidateAssessment.sourceOnly, [f.sourceReviewer.id])
      assert.equal(selection.candidateAssessment.refused[f.sourceImplementer.id], 'sod_fallback_scope_source_implementer')
      assert.equal(selection.priorParticipation.implementedSource, false)

      const selected = await f.assign(authorized, f.sourceReviewer.id, both.candidate)
      const dispatchable = await Promise.all([f.sourceImplementer.id, f.sourceReviewer.id].map((id) => (f.service as any).getAgentInstanceByIdAsync(id)))
      ;(f.service as any).getDispatchableAgentsAsync = async () => ({ dispatchable, diagnostics: [] })
      assert.equal(violatesStageSeparationOfDuties(selected.metadata, 'qa_in_progress', f.sourceImplementer.id), 'source_actor_qa')
      await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'qa_in_progress', actorAgentId: f.sourceImplementer.id }), /cannot (perform QA|self-QA)/)
      const claimed = await f.service.updateTaskAsync({ id: selected.id, status: 'qa_in_progress', actorAgentId: f.sourceReviewer.id })
      assert.ok(readSodSourceFallbackSelection(claimed.metadata)?.claimedAt)
      await f.service.addQaResultAsync({ workspaceId: f.workspaceId, taskId: f.task.id, agentId: f.sourceReviewer.id, outcome: 'pass', executedChecks: ['exact candidate'], candidateCommit: f.repo.commit })
      assert.equal((await f.service.updateTaskAsync({ id: f.task.id, status: 'tested', actorAgentId: f.sourceReviewer.id })).status, 'tested')
    } finally {
      f.repo.cleanup()
      await f.db.close()
    }
  })

  test(`${dbEngine}: an explicit scope admits a source implementer, and allowedAgentIds narrows the pool`, async () => {
    const f = await fixture()
    try {
      const opened = await f.authorize({ allowSourceImplementers: true })
      assert.equal(f.select(opened, [f.sourceImplementer.id]).candidate?.agent.id, f.sourceImplementer.id)

      const named = await f.authorize({ allowSourceImplementers: true, allowedAgentIds: [f.sourceImplementer.id] })
      assert.deepEqual(readSodSourceFallbackAuthorization(named.metadata)?.allowedAgentIds, [f.sourceImplementer.id])
      const narrowed = f.select(named, [f.sourceReviewer.id, f.sourceImplementer.id])
      assert.equal(narrowed.candidate?.agent.id, f.sourceImplementer.id)
      assert.equal(narrowed.candidate?.sodSourceFallbackSelection?.candidateAssessment.refused[f.sourceReviewer.id], 'sod_fallback_scope_not_allowed')

      const reviewerOnly = await f.authorize({ allowedAgentIds: [f.sourceImplementer.id] })
      assert.equal(f.select(reviewerOnly, [f.sourceImplementer.id, f.sourceReviewer.id]).candidate, null, 'naming an implementer does not lift the implementer default')
    } finally {
      f.repo.cleanup()
      await f.db.close()
    }
  })

  test(`${dbEngine}: a claimed implementer selection under a legacy or narrowed authorization cannot reach tested`, async () => {
    const f = await fixture()
    try {
      const opened = await f.authorize({ allowSourceImplementers: true })
      const selected = await f.assign(opened, f.sourceImplementer.id, f.select(opened, [f.sourceImplementer.id]).candidate)
      const claimed = await f.service.updateTaskAsync({ id: selected.id, status: 'qa_in_progress', actorAgentId: f.sourceImplementer.id })
      assert.ok(readSodSourceFallbackSelection(claimed.metadata)?.claimedAt)
      assert.equal(violatesStageSeparationOfDuties(claimed.metadata, 'tested', f.sourceImplementer.id), null)

      // The stored record the observed incident carried: an authorization with no scope fields.
      const legacy = JSON.parse(JSON.stringify(claimed.metadata))
      delete legacy.routing.sodSourceFallback.authorization.allowSourceImplementers
      const written = await (f.service as any).writeSchedulerTaskStateAsync(f.workspaceId, claimed, { metadata: legacy, eventReason: 'test_legacy_fallback_authorization' })
      assert.ok(written)
      const stored = (await f.service.getTaskByIdAsync(f.task.id))!
      assert.equal(violatesStageSeparationOfDuties(stored.metadata, 'tested', f.sourceImplementer.id), 'source_actor_qa')
      await assert.rejects(
        f.service.addQaResultAsync({ workspaceId: f.workspaceId, taskId: f.task.id, agentId: f.sourceImplementer.id, outcome: 'pass', executedChecks: ['stale'] }),
        /QA|source/
      )
      await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'tested', actorAgentId: f.sourceImplementer.id }), /QA|source/)
      const after = (await f.service.getTaskByIdAsync(f.task.id))!
      assert.equal(after.status, 'qa_in_progress')
      assert.equal(after.metadata?.acceptedCandidate, undefined, 'no accepted candidate under a restricted authorization')
    } finally {
      f.repo.cleanup()
      await f.db.close()
    }
  })

  test(`${dbEngine}: malformed scope input is refused`, async () => {
    const f = await fixture()
    try {
      await assert.rejects(f.authorize({ allowSourceImplementers: 'yes' }), /allowSourceImplementers must be a boolean/)
      await assert.rejects(f.authorize({ allowedAgentIds: [] }), /allowedAgentIds must be a non-empty list/)
      await assert.rejects(f.authorize({ allowedAgentIds: f.sourceReviewer.id }), /allowedAgentIds must be a non-empty list/)
    } finally {
      f.repo.cleanup()
      await f.db.close()
    }
  })
}
