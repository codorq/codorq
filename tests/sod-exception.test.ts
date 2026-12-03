import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { readSodException, sodExceptionFor } from '../src/core/sod-exception.js'
import { violatesStageSeparationOfDuties } from '../src/core/task-stage-routing.js'
import { satisfiesSeparationOfDuties, collectStageSodExcludedAgentIds } from '../src/core/dispatcher/dispatch.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { listActionableTasksByStatusFromGraph } from '../src/core/task-visibility.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { createDeliveryRepo, deliveryEvidence } from './support/delivery-receipt-fixture.js'

async function fixture(engine: 'sqlite' | 'postgres') {
  const db = await createTestMemoryDb(engine === 'postgres' ? { dbEngine: engine, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } } : {})
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  const repo = createDeliveryRepo()
  const workspaceId = `sod-exception-${randomUUID()}`
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Explicit exception', paths: [repo.repo] })
  const register = (roles: string[]) => service.registerAgentInstance({ workspaceId, family: 'codex', roles, metadata: { nonTerminal: true } })
  const lead = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['lead'], claimLeadIfMissing: true, metadata: { nonTerminal: true } })
  const actor = await register(['dev', 'reviewer', 'qa'])
  const independent = await register(['reviewer', 'qa'])
  for (const agent of [lead, actor, independent]) await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: randomUUID() })
  const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Candidate', status: 'ready', actorAgentId: lead.id,
    metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: actor.id, acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', ...deliveryEvidence(repo) } })
  await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: actor.id })
  await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: actor.id })
  const grant = (stage: 'review' | 'qa', authority = service.withVerifiedOperator()) => authority.updateTaskAsync({ id: task.id,
    metadata: { routing: { sodException: { authorize: true, stage, agentId: actor.id, reason: 'Operator accepts disclosed prior participation' } } } })
  const close = async () => { repo.cleanup(); await db.close() }
  return { db, service, repo, workspaceId, lead, actor, independent, task, grant, close }
}

for (const engine of ['sqlite', 'postgres'] as const) {

test(`[${engine}] ordinary assignment refuses conflict; explicit operator grant survives dispatch, queue, claim and review completion`, async () => {
  const f = await fixture(engine)
  try {
    const ordinary = await f.service.updateTaskAsync({ id: f.task.id, actorAgentId: f.lead.id, metadata: { assignedAgentId: f.actor.id } })
    assert.notEqual(ordinary.metadata?.assignedAgentId, f.actor.id, 'routine assignment refuses the conflicting target')
    assert.equal(readSodException(ordinary.metadata), null)
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: f.actor.id }), /cannot review/)
    const granted = await f.grant('review')
    assert.equal(granted.metadata?.assignedAgentId, f.actor.id)
    const stamp = readSodException(granted.metadata)!
    assert.equal(stamp.authorizedBy, 'operator:web')
    assert.equal(stamp.taskId, f.task.id)
    assert.equal(stamp.independent, false)
    assert.equal(violatesStageSeparationOfDuties(granted.metadata, 'review_in_progress', f.actor.id), null)
    assert.equal(satisfiesSeparationOfDuties(granted as any, 'codex', 'ready_for_review', [], false, f.actor.id), true)
    assert.equal(collectStageSodExcludedAgentIds(granted.metadata, 'ready_for_review').has(f.actor.id), false)
    const ownWork = await f.service.workspaceMyWork(f.workspaceId, f.actor.id, 0, { cursor: 'full', detail: 'full' })
    assert.equal(ownWork.ok, true, JSON.stringify(ownWork))
    assert.ok(ownWork.ok && ownWork.assignedToMe.some(row => row.id === f.task.id), JSON.stringify(ownWork))
    assert.ok(JSON.stringify(ownWork).includes('exception_authorized'))
    const graph = await f.service.getTaskGraphAsync(f.task.listId)
    assert.ok(listActionableTasksByStatusFromGraph(graph, ['reviewer'], 'ready_for_review', f.actor.id).some((row) => row.id === f.task.id))
    const picked = selectRoleReadyWakeCandidate({ task: granted, graph, workspace: null, agents: [{ ...f.actor, status: 'idle', metadata: { nonTerminal: true } }], bindings: [], agentRoutingScores: new Map([[f.actor.id, 3]]), occupiedAgentIds: new Set() } as any)
    assert.equal(picked?.agent.id, f.actor.id)
    await f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: f.actor.id })
    const reviewed = await f.service.updateTaskAsync({ id: f.task.id, status: 'ready_for_qa', actorAgentId: f.actor.id })
    assert.equal(sodExceptionFor(reviewed.metadata, 'qa_in_progress', f.actor.id), null, 'review grant cannot authorize QA')
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'qa_in_progress', actorAgentId: f.actor.id }), /cannot.*QA/)
    await f.grant('qa')
    await f.service.updateTaskAsync({ id: f.task.id, status: 'qa_in_progress', actorAgentId: f.actor.id })
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'tested', actorAgentId: f.actor.id }), /QA result|qa_result|PASS|pass/)
    const qaResult = await f.service.addQaResultAsync({ workspaceId: f.workspaceId, taskId: f.task.id, agentId: f.actor.id, outcome: 'pass', executedChecks: ['Exact candidate verified under explicit exception'], candidateCommit: f.repo.commit })
    assert.match(qaResult.notes ?? '', /SoD exception used \(not independent\)/)
    const tested = await f.service.updateTaskAsync({ id: f.task.id, status: 'tested', actorAgentId: f.actor.id })
    assert.equal(tested.status, 'tested')
    assert.equal((tested.metadata?.acceptedCandidate as any)?.independent, false)
    assert.equal((reviewed.metadata?.reviewedCandidate as any)?.independent, false)
    const events = await f.service.listTaskEventsAsync(f.task.listId, 100)
    assert.ok(JSON.stringify(events).includes('sodExceptionUsed'))
  } finally { await f.close() }
})

test(`[${engine}] verified authority only; no self-grant, spoofed issuer, wrong stage, seeded record or revocation by an agent`, async () => {
  const f = await fixture(engine)
  try {
    for (const authority of [f.service, f.service.withVerifiedActor(f.actor.id)]) {
      await assert.rejects(f.grant('review', authority), /verified operator or active workspace lead/)
    }
    await assert.rejects(f.grant('qa'), /current queued/)
    const granted = await f.grant('review')
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, metadata: { routing: { sodException: { ...readSodException(granted.metadata), agentId: f.independent.id } } } }), /verified operator/)
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, metadata: { routing: { sodException: null } } }), /verified operator/)
    await assert.rejects(f.service.createTaskAsync({ listId: f.task.listId, title: 'Copied authorization', metadata: { workspaceId: f.workspaceId, routing: { sodException: readSodException(granted.metadata) } } }), /task creation/)
    const revoked = await f.service.withVerifiedOperator().updateTaskAsync({ id: f.task.id, metadata: { routing: { sodException: null } } })
    assert.equal(readSodException(revoked.metadata), null)
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: f.actor.id }), /cannot review/)
  } finally { await f.close() }
})

test(`[${engine}] candidate and actor scope fail closed; source and same-task conflicts both require fresh authorization`, async () => {
  const f = await fixture(engine)
  try {
    const granted = await f.grant('review')
    assert.equal(sodExceptionFor(granted.metadata, 'review_in_progress', f.independent.id), null)
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, metadata: { evidence: { commit: 'changed-candidate' } } }), /candidate is fixed/)
    await f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: f.actor.id })
    await f.service.updateTaskAsync({ id: f.task.id, status: 'changes_required', actorAgentId: f.actor.id })
    const changed = await f.service.updateTaskAsync({ id: f.task.id, status: 'in_progress', actorAgentId: f.actor.id, metadata: { evidence: { commit: 'changed-candidate' } } })
    assert.equal(readSodException(changed.metadata), null, 'candidate changes retire authorization rather than allowing resurrection')
    const restored = await f.service.updateTaskAsync({ id: f.task.id, actorAgentId: f.actor.id, metadata: { evidence: { commit: f.repo.commit } } })
    assert.equal(readSodException(restored.metadata), null, 'returning to the old SHA does not resurrect authorization')
    assert.equal(sodExceptionFor(changed.metadata, 'review_in_progress', f.actor.id), null)
    const sourceMetadata = { ...granted.metadata, sourceSodActors: { implementers: [f.actor.id], reviewers: [] } }
    assert.equal(violatesStageSeparationOfDuties(sourceMetadata, 'review_in_progress', f.actor.id), null)
    assert.equal(violatesStageSeparationOfDuties({ ...sourceMetadata, routing: {} }, 'review_in_progress', f.actor.id), 'source_actor_review')
    const otherWorkspace = { ...granted.metadata, workspaceId: 'other' }
    assert.equal(sodExceptionFor(otherWorkspace, 'review_in_progress', f.actor.id), null)
  } finally { await f.close() }
})


test(`[${engine}] active verified workspace lead grants only the named actor; spoofed lead input does not grant`, async () => {
  const f = await fixture(engine)
  try {
    const request = { id: f.task.id, actorAgentId: f.lead.id, metadata: { routing: { sodException: { authorize: true, stage: 'review', agentId: f.actor.id, reason: 'Deliberate lead assignment' } } } }
    await assert.rejects(f.service.withVerifiedActor(f.actor.id).updateTaskAsync(request), /verified operator or active workspace lead/)
    const granted = await f.service.withVerifiedActor(f.lead.id).updateTaskAsync(request)
    assert.equal(readSodException(granted.metadata)?.authorizedBy, f.lead.id)
    assert.equal(sodExceptionFor(granted.metadata, 'review_in_progress', f.independent.id), null)
    await f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: f.actor.id })
    await assert.rejects(f.grant('review'), /current queued/)
    await f.service.updateTaskAsync({ id: f.task.id, status: 'ready_for_qa', actorAgentId: f.actor.id })
    const qaRequest = { ...request, metadata: { routing: { sodException: { ...request.metadata.routing.sodException, stage: 'qa' } } } }
    await f.service.withVerifiedActor(f.lead.id).updateTaskAsync(qaRequest)
    await f.service.updateTaskAsync({ id: f.task.id, status: 'qa_in_progress', actorAgentId: f.actor.id })
    await f.service.withVerifiedOperator().updateTaskAsync({ id: f.task.id, metadata: { routing: { sodException: null } } })
    await assert.rejects(f.service.addQaResultAsync({ workspaceId: f.workspaceId, taskId: f.task.id, agentId: f.actor.id, outcome: 'pass', executedChecks: ['Candidate checks'] }), /cannot.*QA/)
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'tested', actorAgentId: f.actor.id }), /independent|cannot.*QA|no QA result/)
  } finally { await f.close() }
})


test(`[${engine}] a lead who reviewed can administer a QA grant without executing QA; other/stale leads cannot`, async () => {
  const f = await fixture(engine)
  try {
    await f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: f.lead.id })
    await f.service.updateTaskAsync({ id: f.task.id, status: 'ready_for_qa', actorAgentId: f.lead.id })
    const request = { id: f.task.id, actorAgentId: f.lead.id, metadata: { routing: { sodException: { authorize: true, stage: 'qa', agentId: f.actor.id, reason: 'Accept implementer QA for this candidate' } } } }
    const granted = await f.service.withVerifiedActor(f.lead.id).updateTaskAsync(request)
    assert.equal(granted.status, 'ready_for_qa', 'administration does not claim the stage')
    assert.equal(readSodException(granted.metadata)?.agentId, f.actor.id)
    const otherId = `${f.workspaceId}-other`
    await f.service.upsertWorkspaceAsync({ id: otherId, title: 'Other', paths: [f.repo.repo] })
    const other = await f.service.registerAgentInstance({ workspaceId: otherId, family: 'human', roles: ['lead'], claimLeadIfMissing: true })
    await assert.rejects(f.service.withVerifiedActor(other.id).updateTaskAsync(request), /verified operator or active workspace lead/)
    await f.service.unregisterAgentInstanceAsync(f.lead.id, 'exit')
    await assert.rejects(f.service.withVerifiedActor(f.lead.id).updateTaskAsync(request), /verified operator or active workspace lead/)
  } finally { await f.close() }
})

test(`[${engine}] automatic selection stays independent; grant cannot bypass role, pause or state gates`, async () => {
  const f = await fixture(engine)
  try {
    const original = (await f.service.getTaskByIdAsync(f.task.id))!
    const graph = await f.service.getTaskGraphAsync(f.task.listId)
    const args = { task: original, graph, workspace: null, agents: [f.actor, f.independent].map(agent => ({ ...agent, status: 'idle', metadata: { nonTerminal: true } })), bindings: [], agentRoutingScores: new Map([[f.actor.id, 10], [f.independent.id, 1]]), occupiedAgentIds: new Set() }
    const picked = selectRoleReadyWakeCandidate(args as any)
    assert.equal(picked?.agent.id, f.independent.id)
    const wrongRole = { id: f.task.id, metadata: { routing: { sodException: { authorize: true, stage: 'review', agentId: f.lead.id, reason: 'Role remains enforced' } } } }
    // The existing lead role is allowed by the runtime's stage role policy; a plain dev is not.
    const dev = await f.service.registerAgentInstance({ workspaceId: f.workspaceId, family: 'codex', roles: ['dev'], metadata: { nonTerminal: true } })
    await assert.rejects(f.service.withVerifiedOperator().updateTaskAsync({ ...wrongRole, metadata: { routing: { sodException: { ...wrongRole.metadata.routing.sodException, agentId: dev.id } } } }), /role|reviewer/)
    await f.grant('review')
    await f.service.setWorkspaceFamilyPauseAsync({ workspaceId: f.workspaceId, family: 'codex', paused: true, reason: 'Operator hold remains enforced' })
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: f.actor.id }), /pause|drain|paused/)
    await f.service.setWorkspaceFamilyPauseAsync({ workspaceId: f.workspaceId, family: 'codex', paused: false })
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'done', actorAgentId: f.independent.id }), /transition|QA result|current-round/)
    await assert.rejects(f.service.withVerifiedOperator().updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: f.actor.id, metadata: { routing: { sodException: { authorize: true, stage: 'review', agentId: f.actor.id, reason: 'Cannot combine grant with progression' } } } }), /current queued/)
  } finally { await f.close() }
})


test(`[${engine}] a grant cannot hide its assignment from capability preflight`, async () => {
  const f = await fixture(engine)
  try {
    const weak = await f.service.registerAgentInstance({ workspaceId: f.workspaceId, family: 'antigravity', roles: ['reviewer'], model: 'Gemini 2.5 Flash', metadata: { nonTerminal: true } })
    const request = { id: f.task.id, complexity: 5, metadata: { routing: { sodException: { authorize: true, stage: 'review', agentId: weak.id, reason: 'Participation exception is not capability authorization' } } } }
    await assert.rejects(f.service.withVerifiedOperator().updateTaskAsync(request), /capability_below_task_complexity/)
    if (engine === 'sqlite') assert.throws(() => f.service.withVerifiedOperator().updateTask(request), /async task_update/)
    assert.equal(readSodException((await f.service.getTaskByIdAsync(f.task.id))?.metadata), null)
  } finally { await f.close() }
})


test(`[${engine}] explicit exception handles trusted replacement conflicts without relaxing lineage integrity`, async () => {
  const f = await fixture(engine)
  try {
    const successor = await f.service.registerAgentInstance({ workspaceId: f.workspaceId, family: 'codex', roles: ['reviewer', 'qa'], metadata: { nonTerminal: true } })
    await f.service.startRuntimeSessionAsync({ workspaceId: f.workspaceId, agentId: successor.id, sessionId: randomUUID() })
    await f.service.unregisterAgentInstanceAsync(f.actor.id, 'rotate', successor.id)
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: successor.id }), /predecessor|lineage/)
    await f.service.withVerifiedOperator().updateTaskAsync({ id: f.task.id, metadata: { routing: { sodException: { authorize: true, stage: 'review', agentId: successor.id, reason: 'Disclosed predecessor implementation accepted' } } } })
    assert.equal((await f.service.updateTaskAsync({ id: f.task.id, status: 'review_in_progress', actorAgentId: successor.id })).status, 'review_in_progress')
    if (engine === 'sqlite') dbMutation()
    else await (f.service as any).getAdapter().requirePostgres().query('UPDATE agent_instances SET recovery_successor_id = $1 WHERE id = $2', ['missing-identity', successor.id])
    function dbMutation() { (f.service as any).getAdapter().requireSqlite().prepare('UPDATE agent_instances SET recovery_successor_id = ? WHERE id = ?').run('missing-identity', successor.id) }
    await assert.rejects(f.service.updateTaskAsync({ id: f.task.id, status: 'ready_for_qa', actorAgentId: successor.id }), /missing or cross-workspace/)
  } finally { await f.close() }
})

}
