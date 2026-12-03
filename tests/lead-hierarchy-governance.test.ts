import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task c37936c0. Applying the reviewed 0.5 carry plan, the current lead's metadata-only reparent
// (parentTaskId/summaryTaskId only, no status, assignment or evidence) was refused on legacy rows by
// guards that revalidated their unchanged historical state: an inactive assignee, an assignee whose
// roles no longer match, and a Git QA round without a review-approved snapshot. Two successful
// reparents also gained an assignee they never had. A verified lead's hierarchy-only write must move
// membership and preserve everything else; every other write stays as strict as before.

const legacyCandidate = { completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'fix/legacy' } }

async function setup() {
  const memoryDb = await createTestMemoryDb()
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    schedulerDisabled: true
  })
  const wsId = 'ws-lead-hierarchy'
  await service.upsertWorkspace({ id: wsId, title: wsId, paths: ['/tmp'] })
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'] })
  const otherLead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'] })
  const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
  const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev', 'reviewer'] })
  for (const agent of [lead, otherLead, qa, reviewer]) {
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: `sess-${agent.id}` })
  }
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  const listId = `work::workspace-${wsId}`
  const create = (title: string, metadata: Record<string, unknown>) => service.createTask({
    listId, title, status: 'ready', actorAgent: 'claude',
    metadata: { workspaceId: wsId, acceptanceCriteria: ['ok'], testPlan: ['ok'], ...metadata }
  })
  const oldParent = create('Old 0.5 root', { isSummaryTask: true, requiredRoles: ['dev'] })
  const triage = create('1.0 carry triage', { isSummaryTask: true, requiredRoles: ['dev'] })
  // Fixture rows reproduce legacy states the API no longer lets a caller create.
  const force = (id: string, status: string, metadata: Record<string, unknown>) => {
    const row = memoryDb.raw().prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(id) as { metadata_json: string }
    memoryDb.raw().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?')
      .run(status, JSON.stringify({ ...JSON.parse(row.metadata_json), ...metadata }), id)
    ;(service as any).invalidateCaches(wsId)
  }
  const hierarchy = (parent: string) => ({ parentTaskId: parent, summaryTaskId: parent })
  return { memoryDb, service, wsId, lead, otherLead, qa, reviewer, create, force, hierarchy, oldParent, triage }
}

type Fixture = Awaited<ReturnType<typeof setup>>

function snapshot(task: any) {
  const m = task?.metadata ?? {}
  return { status: task?.status, releaseExecution: task?.releaseExecution, assignedAgentId: m.assignedAgentId, evidence: m.evidence, reviewedCandidate: m.reviewedCandidate, requiredRoles: m.requiredRoles }
}

async function reparentAndAssertPreserved(fx: Fixture, id: string, label: string) {
  const before = snapshot(await fx.service.getTaskByIdAsync(id))
  await fx.service.updateTaskAsync({ id, actorAgentId: fx.lead.id, metadata: fx.hierarchy(fx.triage.id) })
  const after = await fx.service.getTaskByIdAsync(id)
  assert.equal(after?.metadata?.parentTaskId, fx.triage.id, `${label}: membership moved`)
  assert.equal(after?.metadata?.summaryTaskId, fx.triage.id, `${label}: membership moved`)
  assert.deepEqual(snapshot(after), before, `${label}: status, hold, assignment, roles and candidates are preserved`)
}

test('the current lead reparents a Git QA round that has no review-approved snapshot (dd49e61f, 318e7cab, 7fa1c0fe)', async () => {
  const fx = await setup()
  try {
    const legacyQa = fx.create('Legacy Git QA round', { requiredRoles: ['qa'], ...legacyCandidate, ...fx.hierarchy(fx.oldParent.id) })
    fx.force(legacyQa.id, 'ready_for_qa', {})
    await reparentAndAssertPreserved(fx, legacyQa.id, 'review-approved snapshot missing')
  } finally {
    await fx.memoryDb.close()
  }
})

test('the current lead reparents a row whose assignee is no longer active (3880d6e1, 173db999, d0cacb27)', async () => {
  const fx = await setup()
  try {
    const goneAssignee = fx.create('Assigned to a departed agent', { requiredRoles: ['dev'], ...fx.hierarchy(fx.oldParent.id) })
    fx.force(goneAssignee.id, 'blocked', { assignedAgentId: 'codex-departed-385' })
    await reparentAndAssertPreserved(fx, goneAssignee.id, 'assignee no longer active')
  } finally {
    await fx.memoryDb.close()
  }
})

test('the current lead reparents a claimed row whose assignee roles no longer match (756a20ca)', async () => {
  const fx = await setup()
  try {
    const roleDrift = fx.create('QA claim held by a dev/reviewer', { requiredRoles: ['qa'], ...fx.hierarchy(fx.oldParent.id) })
    fx.force(roleDrift.id, 'qa_in_progress', { assignedAgentId: fx.reviewer.id })
    await reparentAndAssertPreserved(fx, roleDrift.id, 'assignee roles no longer match')
  } finally {
    await fx.memoryDb.close()
  }
})

test('a reparent keeps a legacy routing-only assignee, promoted and stamped, and assigns no one new (6c2f1ee5, 09327032)', async () => {
  const fx = await setup()
  try {
    // The recorded shape: the assignment lives only in routing. Every write promotes it to the
    // single authoritative field with a visible stamp (task 0e0916d4); that is not a reassignment.
    for (const [status, roles, holder] of [['ready_for_qa', ['qa'], fx.qa], ['blocked', ['dev'], fx.reviewer]] as const) {
      const row = fx.create(`Routing-only assignee in ${status}`, { requiredRoles: [...roles], ...fx.hierarchy(fx.oldParent.id) })
      fx.force(row.id, status, { routing: { assignedAgentId: holder.id, requiredRoles: [...roles] } })
      await fx.service.updateTaskAsync({ id: row.id, actorAgentId: fx.lead.id, metadata: fx.hierarchy(fx.triage.id) })
      const after = await fx.service.getTaskByIdAsync(row.id)
      assert.equal(after?.status, status, `${status}: stage unchanged`)
      assert.equal(after?.metadata?.parentTaskId, fx.triage.id, `${status}: membership moved`)
      assert.equal(after?.metadata?.assignedAgentId, holder.id, `${status}: the existing routing assignee, not a new one`)
      assert.equal((after?.metadata?.routing as any)?.assignmentAdoptedFromRouting?.agentId, holder.id, `${status}: the promotion is stamped`)
    }
  } finally {
    await fx.memoryDb.close()
  }
})

test('every write other than the current lead reparenting stays strict', async () => {
  const fx = await setup()
  try {
    const legacyQa = fx.create('Legacy Git QA round', { requiredRoles: ['qa'], ...legacyCandidate, ...fx.hierarchy(fx.oldParent.id) })
    fx.force(legacyQa.id, 'ready_for_qa', {})
    const goneAssignee = fx.create('Assigned to a departed agent', { requiredRoles: ['dev'], ...fx.hierarchy(fx.oldParent.id) })
    fx.force(goneAssignee.id, 'blocked', { assignedAgentId: 'codex-departed-385' })

    await assert.rejects(fx.service.updateTaskAsync({ id: legacyQa.id, actorAgentId: fx.qa.id, metadata: fx.hierarchy(fx.triage.id) }),
      /review-approved candidate is incomplete/, 'a worker cannot use the exemption')
    await assert.rejects(fx.service.updateTaskAsync({ id: legacyQa.id, actorAgentId: fx.otherLead.id, metadata: fx.hierarchy(fx.triage.id) }),
      /review-approved candidate is incomplete/, 'a lead-role agent that is not the workspace lead cannot use it')
    await assert.rejects(fx.service.updateTaskAsync({ id: legacyQa.id, actorAgentId: fx.lead.id, metadata: { ...fx.hierarchy(fx.triage.id), handoff: 'moved' } }),
      /review-approved candidate is incomplete/, 'a reparent that also changes other metadata stays strict')
    await assert.rejects(fx.service.updateTaskAsync({ id: legacyQa.id, actorAgentId: fx.lead.id, status: 'qa_in_progress', metadata: fx.hierarchy(fx.triage.id) }),
      /review-approved candidate is incomplete/, 'a stage change stays guarded')
    await assert.rejects(fx.service.updateTaskAsync({ id: goneAssignee.id, actorAgentId: fx.lead.id, metadata: { ...fx.hierarchy(fx.triage.id), assignedAgentId: 'codex-departed-398' } }),
      /not active\/idle/, 'a changed assignment is still validated')

    const untouched = await fx.service.getTaskByIdAsync(legacyQa.id)
    assert.equal(untouched?.metadata?.parentTaskId, fx.oldParent.id, 'refused writes left membership unchanged')
    assert.equal(untouched?.metadata?.reviewedCandidate, undefined, 'no approval is backfilled')
  } finally {
    await fx.memoryDb.close()
  }
})
