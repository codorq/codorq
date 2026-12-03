import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

// Task b2fb1383: a returned task sits in changes_required, assigned back to its implementer. Recording
// corrected evidence there was refused as if it were a review decision (a reviewer role check, and the
// replacement-lineage review guard for an identity with predecessors). The rework write must land
// while every real review, QA and finding decision stays guarded.

async function withFixture(dbEngine: 'sqlite' | 'postgres', run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const db = await createTestMemoryDb({ dbEngine })
  try {
    await run(await setup(new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true }), dbEngine))
  } finally {
    await db.close()
  }
}

async function setup(service: MemoryService, dbEngine: string) {
  const workspaceId = `rework-${dbEngine}-${Date.now().toString(36)}`
  const listId = `work::workspace-${workspaceId}`
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Rework evidence fixture', paths: [`/tmp/${workspaceId}`] })
  const register = async (roles: string[]) => {
    const agent = await service.registerAgentInstance({ workspaceId, family: 'human', roles: roles as any })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `fixture-${agent.id}` })
    return agent
  }
  const lead = await register(['lead'])
  const reviewer = await register(['reviewer'])
  const evidence = (commit: string) => ({ evidence: { branch: 'fix/rework', commit: commit.repeat(40), checks: ['focused suite'] }, handoff: `Corrected candidate ${commit}` })
  // Implementation, review and return with an open blocking finding, the fix assigned back to the owner.
  const returned = async (owner: { id: string }, title: string) => {
    const task = await service.createTaskAsync({ listId, title, status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: owner.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: owner.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: owner.id, metadata: evidence('a') })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const finding = await service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: reviewer.id, severity: 'high', category: 'bug', title: 'Real defect', detail: 'Needs a fix', blocking: true })
    await service.updateTaskAsync({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id, metadata: { assignedAgentId: owner.id } })
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'changes_required')
    return { id: task.id, findingId: finding.id }
  }
  const commitOf = async (id: string) => ((await service.getTaskByIdAsync(id))?.metadata?.evidence as { commit?: string } | undefined)?.commit
  return { service, lead, reviewer, register, evidence, returned, commitOf }
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: a dev-only fix owner records rework evidence in changes_required, and nothing more`, () => withFixture(dbEngine, async (ctx) => {
    const { service, reviewer, register, evidence, returned, commitOf } = ctx
    const implementer = await register(['dev'])
    const otherDev = await register(['dev'])
    const task = await returned(implementer, 'Dev-only implementer rework')

    // Before the fix this write failed with "requires 'reviewer' or 'lead' role".
    const written = await service.updateTaskAsync({ id: task.id, actorAgentId: implementer.id, metadata: evidence('b') })
    assert.equal(written.status, 'changes_required')
    assert.equal(await commitOf(task.id), 'b'.repeat(40))
    assert.equal(written.metadata?.handoff, 'Corrected candidate b')

    await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: implementer.id }), /reviewer|Invalid task status transition|blocking review findings/)
    // Another dev, or one naming itself the assignee in the same write, is not the fix owner.
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: otherDev.id, metadata: evidence('c') }), /reviewer/)
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: otherDev.id, metadata: { ...evidence('c'), assignedAgentId: otherDev.id } }), /reviewer/)
    assert.equal(await commitOf(task.id), 'b'.repeat(40), 'refused writes change nothing')

    // The review and QA stages keep their guards on same-status writes.
    await service.updateReviewFindingAsync({ id: task.findingId, actorAgentId: reviewer.id, status: 'fixed' })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: implementer.id, metadata: { handoff: 'no review writes' } }), /reviewer|claim rejected/)
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: implementer.id, metadata: { handoff: 'no QA writes' } }), /reviewer|claim rejected/)
  }))

  test(`${dbEngine}: a rotated fix owner records rework evidence, but cannot resolve the finding or review its own work`, () => withFixture(dbEngine, async (ctx) => {
    const { service, lead, reviewer, register, evidence, returned, commitOf } = ctx
    const original = await register(['dev', 'reviewer'])
    const replacement = await register(['dev', 'reviewer'])
    const task = await returned(original, 'Rework by a rotated implementer')
    await service.unregisterAgentInstanceAsync(original.id, 'rotate', replacement.id)
    await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { assignedAgentId: replacement.id } })

    // The live refusal: "Replacement lineage separation of duties: predecessor ... authored or reviewed this task."
    await service.updateTaskAsync({ id: task.id, actorAgentId: replacement.id, metadata: evidence('d') })
    assert.equal(await commitOf(task.id), 'd'.repeat(40))

    await assert.rejects(service.updateReviewFindingAsync({ id: task.findingId, actorAgentId: replacement.id, status: 'fixed' }), /lineage/)
    await service.updateReviewFindingAsync({ id: task.findingId, actorAgentId: reviewer.id, status: 'fixed' })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: replacement.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: replacement.id })
    await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: replacement.id }), /lineage|own implementation/)
  }))
}
