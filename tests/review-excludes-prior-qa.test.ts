import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { violatesStageSeparationOfDuties } from '../src/core/task-stage-routing.js'
import { satisfiesSeparationOfDuties } from '../src/core/dispatcher/dispatch.js'
import { selectDeterministicAssignmentRecoveryTarget } from '../src/core/assignment-recovery-store.js'

const SYNTHETIC_HOST_MACHINE_ID = 'synthetic-review-sod-host-id'
const syntheticHostMachineIdReader = () => SYNTHETIC_HOST_MACHINE_ID

async function setup({ lead = false, completionPolicy = 'non_git' } = {}) {
  const db = await createTestMemoryDb()
  const workspacePath = mkdtempSync(join(testFixtureRoot(), 'review-sod-'))
  assert.ok(workspacePath.startsWith(testFixtureRoot()), 'workspace root must reside within owned fixture root')
  assert.ok(!workspacePath.startsWith('/tmp/review-sod'), 'workspace root must not use literal shared /tmp path')
  try {
    const service = new MemoryService(db, {
      ...buildTestMemoryConfig(),
      schedulerDisabled: true,
      hostMachineIdReader: syntheticHostMachineIdReader,
      autoContinueDisabled: true, backgroundTimersDisabled: true, agentWorktree: { enabled: false }
    })
    const workspaceId = 'review-sod'
    const listId = `work::workspace-${workspaceId}`
    const leadRole = lead ? ['lead'] : []
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [workspacePath] })
    const implementer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['frontend_dev', 'reviewer'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer', ...leadRole] })
    const qa = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['qa', 'reviewer', ...leadRole] })
    const freshReviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
    for (const agent of [implementer, reviewer, qa, freshReviewer]) {
      await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
    }
    const session = await service.getRuntimeSessionByIdAsync(`${implementer.id}-session`)
    assert.equal(session?.hostMachineId, SYNTHETIC_HOST_MACHINE_ID, 'runtime session must use injected synthetic hostMachineId')
    const task = service.createTask({ listId, title: 'Corrected QA failure', status: 'ready', actorAgent: 'human', metadata: {
      workspaceId, requiredRoles: ['frontend_dev'], assignedAgentId: implementer.id, acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy,
      evidence: { branch: 'feat/corrected', commit: 'a'.repeat(40) }
    } })
    const move = (status: string, actor: { id: string }, metadata?: Record<string, unknown>) =>
      service.updateTask({ id: task.id, status, actorAgentId: actor.id, metadata } as any)
    const qaPass = (actor: { id: string }) =>
      service.addQaResult({ workspaceId, taskId: task.id, agentId: actor.id, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })
    move('in_progress', implementer)
    move('ready_for_review', implementer)
    move('review_in_progress', reviewer)
    move('ready_for_qa', reviewer)
    move('qa_in_progress', qa)
    move('qa_failed', qa)
    move('in_progress', implementer)
    move('ready_for_review', implementer)
    return { db, service, task, listId, implementer, reviewer, qa, freshReviewer, move, qaPass, workspacePath }
  } catch (error) {
    await db.close()
    rmSync(workspacePath, { recursive: true, force: true })
    throw error
  }
}

test('a corrected QA failure is never routed to or claimed by its implementer, failed reviewer or QA agent', async () => {
  const { db, service, task, listId, implementer, reviewer, qa, freshReviewer, move, qaPass, workspacePath } = await setup()
  try {
    const row = (await service.getTaskByIdAsync(task.id))!
    assert.equal(row.status, 'ready_for_review')
    const pinned = [row.metadata?.assignedAgentId, (row.metadata?.routing as any)?.preferredReviewerAgentId]
    for (const excluded of [implementer, reviewer, qa]) {
      assert.ok(!pinned.includes(excluded.id), `the correction must not be pre-assigned to excluded agent ${excluded.id}`)
    }
    assert.equal(violatesStageSeparationOfDuties(row.metadata, 'review_in_progress', implementer.id), 'implementer_review')
    assert.equal(violatesStageSeparationOfDuties(row.metadata, 'review_in_progress', qa.id), 'qa_review')
    assert.equal(violatesStageSeparationOfDuties(row.metadata, 'review_in_progress', reviewer.id), 'failed_review_rereview')
    assert.equal(violatesStageSeparationOfDuties(row.metadata, 'review_in_progress', freshReviewer.id), null)

    const graph = await service.getTaskGraphAsync(listId)
    const node = graph.tasks.find((entry) => entry.id === task.id)!
    const select = (agents: Array<typeof reviewer>) => selectRoleReadyWakeCandidate({
      task: node, graph, workspace: null, bindings: [], agents, agentRoutingScores: new Map(), occupiedAgentIds: new Set(), cooldownMs: 0
    })
    assert.equal(select([implementer, reviewer, qa]), null, 'no excluded agent may be selected')
    assert.equal(select([implementer, reviewer, qa, freshReviewer])?.agent.id, freshReviewer.id)

    // Queue-fill dispatch uses its own history-based check; it must refuse the same agents.
    const dispatchable = (agent: typeof reviewer) =>
      satisfiesSeparationOfDuties({ ...node, metadata: row.metadata } as any, agent.family, 'review_in_progress', [], false, agent.id)
    assert.deepEqual([implementer, reviewer, qa, freshReviewer].map(dispatchable), [false, false, false, true])

    assert.throws(() => move('review_in_progress', qa), /ran QA on task/)
    assert.throws(() => move('review_in_progress', reviewer), /failed QA/)
    assert.throws(() => move('review_in_progress', implementer), /own implementation/)
    assert.equal(move('review_in_progress', freshReviewer).status, 'review_in_progress')

    move('ready_for_qa', freshReviewer)
    assert.equal(move('qa_in_progress', qa).status, 'qa_in_progress', 'the original QA agent can re-QA the correction')
    const pass = qaPass(qa)
    const done = move('done', qa, { nonGitResultRef: { kind: 'qa_result', id: pass.id } })
    assert.equal((done.metadata?.routing as any)?.qaFailureCorrection, undefined, 'the marker closes with the task')
  } finally {
    await db.close()
    rmSync(workspacePath, { recursive: true, force: true })
  }
})

test('a QA PASS into tested closes the QA-failure correction marker', async () => {
  const { db, service, task, qa, freshReviewer, move, qaPass, workspacePath } = await setup({ completionPolicy: 'git' })
  try {
    assert.ok(((await service.getTaskByIdAsync(task.id))!.metadata?.routing as any)?.qaFailureCorrection, 'the correction carries the marker')
    move('review_in_progress', freshReviewer)
    move('ready_for_qa', freshReviewer)
    move('qa_in_progress', qa)
    qaPass(qa)
    const tested = move('tested', qa)
    assert.equal(tested.status, 'tested')
    assert.equal((tested.metadata?.routing as any)?.qaFailureCorrection, undefined, 'the correction cycle ends at the QA pass')
  } finally {
    await db.close()
    rmSync(workspacePath, { recursive: true, force: true })
  }
})

for (const lead of [false, true]) {
  test(`the QA agent and failed reviewer can neither claim nor approve a correction review${lead ? ' (lead role)' : ''}`, async () => {
    const { db, reviewer, qa, freshReviewer, move, workspacePath } = await setup({ lead })
    try {
      assert.throws(() => move('review_in_progress', qa), /ran QA on task/)
      assert.throws(() => move('review_in_progress', reviewer), /failed QA/)
      move('review_in_progress', freshReviewer)
      assert.throws(() => move('ready_for_qa', qa), /ran QA on task/)
      assert.throws(() => move('ready_for_qa', reviewer), /failed QA/)
      assert.equal(move('ready_for_qa', freshReviewer).status, 'ready_for_qa')
    } finally {
      await db.close()
      rmSync(workspacePath, { recursive: true, force: true })
    }
  })
}

test('assignment recovery never hands a corrected QA failure to its QA agent or failed reviewer', async () => {
  const { db, service, task, implementer, reviewer, qa, freshReviewer, workspacePath } = await setup()
  try {
    const metadata = (await service.getTaskByIdAsync(task.id))!.metadata as Record<string, unknown>
    const stale = { id: 'stale-reviewer', family: 'human', workspaceId: 'review-sod' } as any
    const recover = (replacement: typeof reviewer) => selectDeterministicAssignmentRecoveryTarget(
      [implementer, reviewer, qa, freshReviewer] as any, stale, metadata, ['reviewer'], 'stale-reviewer', 'ready_for_review', [], replacement.id
    )
    for (const excluded of [qa, reviewer]) {
      const selection = recover(excluded)
      assert.equal(selection.target, null)
      assert.deepEqual(selection.sodExcludedAgentIds, [excluded.id])
    }
    assert.equal(recover(freshReviewer).target?.id, freshReviewer.id)
  } finally {
    await db.close()
    rmSync(workspacePath, { recursive: true, force: true })
  }
})

test('an ordinary changes_required loop still returns to the same reviewer', async () => {
  const db = await createTestMemoryDb()
  const workspacePath = mkdtempSync(join(testFixtureRoot(), 'review-sod-normal-'))
  assert.ok(workspacePath.startsWith(testFixtureRoot()), 'workspace root must reside within owned fixture root')
  assert.ok(!workspacePath.startsWith('/tmp/review-sod'), 'workspace root must not use literal shared /tmp path')
  try {
    const service = new MemoryService(db, {
      ...buildTestMemoryConfig(),
      schedulerDisabled: true,
      hostMachineIdReader: syntheticHostMachineIdReader,
      autoContinueDisabled: true, backgroundTimersDisabled: true, agentWorktree: { enabled: false }
    })
    const workspaceId = 'review-sod-normal'
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [workspacePath] })
    const implementer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['frontend_dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
    const task = service.createTask({ listId: `work::workspace-${workspaceId}`, title: 'Normal re-review', status: 'ready', actorAgent: 'human', metadata: {
      workspaceId, requiredRoles: ['frontend_dev'], assignedAgentId: implementer.id, acceptanceCriteria: ['AC'], testPlan: ['TP']
    } })
    const move = (status: string, actor: { id: string }) => service.updateTask({ id: task.id, status, actorAgentId: actor.id } as any)
    move('in_progress', implementer)
    move('ready_for_review', implementer)
    move('review_in_progress', reviewer)
    move('changes_required', reviewer)
    move('in_progress', implementer)
    move('ready_for_review', implementer)
    assert.equal(move('review_in_progress', reviewer).status, 'review_in_progress')
  } finally {
    await db.close()
    rmSync(workspacePath, { recursive: true, force: true })
  }
})

test('recording a QA failure refreshes the failed reviewer exclusion on every failure cycle', async () => {
  const db = await createTestMemoryDb()
  const workspacePath = mkdtempSync(join(testFixtureRoot(), 'review-sod-consecutive-'))
  assert.ok(workspacePath.startsWith(testFixtureRoot()), 'workspace root must reside within owned fixture root')
  assert.ok(!workspacePath.startsWith('/tmp/review-sod'), 'workspace root must not use literal shared /tmp path')
  try {
    const service = new MemoryService(db, {
      ...buildTestMemoryConfig(),
      schedulerDisabled: true,
      hostMachineIdReader: syntheticHostMachineIdReader,
      autoContinueDisabled: true, backgroundTimersDisabled: true, agentWorktree: { enabled: false }
    })
    const workspaceId = 'review-sod-consecutive'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [workspacePath] })
    const implementer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['frontend_dev', 'reviewer'] })
    const reviewer1 = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
    const reviewer2 = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
    const qa1 = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['qa', 'reviewer'] })
    const qa2 = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['qa', 'reviewer'] })
    for (const agent of [implementer, reviewer1, reviewer2, qa1, qa2]) {
      await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
    }
    const session = await service.getRuntimeSessionByIdAsync(`${implementer.id}-session`)
    assert.equal(session?.hostMachineId, SYNTHETIC_HOST_MACHINE_ID, 'runtime session must use injected synthetic hostMachineId')
    const task = service.createTask({
      listId,
      title: 'Two consecutive QA failures',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        requiredRoles: ['frontend_dev'],
        assignedAgentId: implementer.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'non_git',
        evidence: { branch: 'feat/two-failures', commit: 'a'.repeat(40) }
      }
    })
    const move = (status: string, actor: { id: string }, metadata?: Record<string, unknown>) =>
      service.updateTask({ id: task.id, status, actorAgentId: actor.id, metadata } as any)
    const qaPass = (actor: { id: string }) =>
      service.addQaResult({ workspaceId, taskId: task.id, agentId: actor.id, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })

    // Cycle 1: implementer -> reviewer1 -> qa1 fails
    move('in_progress', implementer)
    move('ready_for_review', implementer)
    move('review_in_progress', reviewer1)
    move('ready_for_qa', reviewer1)
    move('qa_in_progress', qa1)
    move('qa_failed', qa1)

    const taskAfterQa1 = (await service.getTaskByIdAsync(task.id))!
    assert.equal(
      (taskAfterQa1.metadata?.routing as any)?.qaFailureCorrection?.reviewerAgentId,
      reviewer1.id,
      'first QA failure records reviewer1 as the failed reviewer'
    )
    assert.equal(
      (taskAfterQa1.metadata?.routing as any)?.qaFailureCorrection?.qaAgentId,
      qa1.id,
      'first QA failure records qa1 as the QA agent'
    )

    // Implementer reworks for cycle 1 correction
    move('in_progress', implementer)
    move('ready_for_review', implementer)

    const taskInReview1 = (await service.getTaskByIdAsync(task.id))!
    assert.equal(violatesStageSeparationOfDuties(taskInReview1.metadata, 'review_in_progress', reviewer1.id), 'failed_review_rereview')
    assert.equal(violatesStageSeparationOfDuties(taskInReview1.metadata, 'review_in_progress', reviewer2.id), null)

    // reviewer1 cannot claim
    assert.throws(() => move('review_in_progress', reviewer1), /failed QA/)
    // reviewer2 claims and approves
    move('review_in_progress', reviewer2)
    move('ready_for_qa', reviewer2)

    // Cycle 2: qa2 tests and fails
    move('qa_in_progress', qa2)
    move('qa_failed', qa2)

    const taskAfterQa2 = (await service.getTaskByIdAsync(task.id))!
    assert.equal(
      (taskAfterQa2.metadata?.routing as any)?.qaFailureCorrection?.reviewerAgentId,
      reviewer2.id,
      'second QA failure refreshes qaFailureCorrection.reviewerAgentId to reviewer2'
    )
    assert.equal(
      (taskAfterQa2.metadata?.routing as any)?.qaFailureCorrection?.qaAgentId,
      qa2.id,
      'second QA failure refreshes qaFailureCorrection.qaAgentId to qa2'
    )

    // Implementer reworks for cycle 2 correction
    move('in_progress', implementer)
    move('ready_for_review', implementer)

    const taskInReview2 = (await service.getTaskByIdAsync(task.id))!
    assert.equal(
      violatesStageSeparationOfDuties(taskInReview2.metadata, 'review_in_progress', reviewer2.id),
      'failed_review_rereview',
      'reviewer2 is excluded from review of second correction'
    )
    assert.equal(
      violatesStageSeparationOfDuties(taskInReview2.metadata, 'review_in_progress', reviewer1.id),
      null,
      'reviewer1 is no longer excluded for the second correction review'
    )

    // Idle-wake candidate selection: reviewer2 is excluded, reviewer1 can be selected
    const graph = await service.getTaskGraphAsync(listId)
    const node = graph.tasks.find((entry) => entry.id === task.id)!
    const select = (agents: Array<typeof reviewer1>) => selectRoleReadyWakeCandidate({
      task: node, graph, workspace: null, bindings: [], agents, agentRoutingScores: new Map(), occupiedAgentIds: new Set(), cooldownMs: 0
    })
    assert.equal(select([implementer, reviewer2, qa2]), null, 'excluded agents are not selected by idle wake')
    assert.equal(select([implementer, reviewer2, qa2, reviewer1])?.agent.id, reviewer1.id, 'reviewer1 is selectable by idle wake')

    // reviewer2 cannot claim, reviewer1 can claim
    assert.throws(() => move('review_in_progress', reviewer2), /failed QA/)
    assert.equal(move('review_in_progress', reviewer1).status, 'review_in_progress')

    // Clean completion
    move('ready_for_qa', reviewer1)
    move('qa_in_progress', qa2)
    const pass = qaPass(qa2)
    const done = move('done', qa2, { nonGitResultRef: { kind: 'qa_result', id: pass.id } })
    assert.equal((done.metadata?.routing as any)?.qaFailureCorrection, undefined, 'marker closes on task completion')
  } finally {
    await db.close()
    rmSync(workspacePath, { recursive: true, force: true })
  }
})

test('same-status ready_for_qa administrative write preserves substantive reviewer and reviewer_qa exclusion', async () => {
  const db = await createTestMemoryDb()
  const workspacePath = mkdtempSync(join(testFixtureRoot(), 'review-sod-admin-write-'))
  assert.ok(workspacePath.startsWith(testFixtureRoot()), 'workspace root must reside within owned fixture root')
  assert.ok(!workspacePath.startsWith('/tmp/review-sod'), 'workspace root must not use literal shared /tmp path')
  try {
    const service = new MemoryService(db, {
      ...buildTestMemoryConfig(),
      schedulerDisabled: true,
      hostMachineIdReader: syntheticHostMachineIdReader,
      autoContinueDisabled: true, backgroundTimersDisabled: true, agentWorktree: { enabled: false }
    })
    const workspaceId = 'review-sod-admin-write'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [workspacePath] })
    const implementer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['frontend_dev', 'reviewer'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer', 'qa'] })
    const lead = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['lead', 'qa'] })
    const qa = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['qa'] })
    for (const agent of [implementer, reviewer, lead, qa]) {
      await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
    }
    const session = await service.getRuntimeSessionByIdAsync(`${implementer.id}-session`)
    assert.equal(session?.hostMachineId, SYNTHETIC_HOST_MACHINE_ID, 'runtime session must use injected synthetic hostMachineId')
    const task = service.createTask({
      listId,
      title: 'Administrative write preserves reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        requiredRoles: ['frontend_dev'],
        assignedAgentId: implementer.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'non_git',
        evidence: { branch: 'feat/admin-write', commit: 'b'.repeat(40) }
      }
    })
    const move = (status: string, actor: { id: string }, metadata?: Record<string, unknown>) =>
      service.updateTask({ id: task.id, status, actorAgentId: actor.id, metadata } as any)

    move('in_progress', implementer)
    move('ready_for_review', implementer)
    move('review_in_progress', reviewer)
    move('ready_for_qa', reviewer)

    const beforeAdmin = (await service.getTaskByIdAsync(task.id))!
    assert.equal(beforeAdmin.metadata?.lastReviewerAgentId, reviewer.id, 'reviewer is stamped on ready_for_qa transition')
    assert.equal((beforeAdmin.metadata?.reviewedCandidate as any)?.approvedBy, reviewer.id)

    // Lead performs a same-status administrative write to assign QA
    move('ready_for_qa', lead, { assignedAgentId: qa.id, notes: 'administrative assignment' })

    const afterAdmin = (await service.getTaskByIdAsync(task.id))!
    assert.equal(afterAdmin.metadata?.lastReviewerAgentId, reviewer.id, 'administrative same-status write did not overwrite lastReviewerAgentId')
    assert.equal((afterAdmin.metadata?.routing as any)?.lastReviewerAgentId, reviewer.id)
    assert.equal(afterAdmin.metadata?.assignedAgentId, qa.id)

    // Reviewer remains forbidden from running QA
    assert.equal(
      violatesStageSeparationOfDuties(afterAdmin.metadata, 'qa_in_progress', reviewer.id),
      'reviewer_qa',
      'reviewer who approved candidate remains excluded from QA'
    )
    assert.equal(
      violatesStageSeparationOfDuties(afterAdmin.metadata, 'qa_in_progress', lead.id),
      null,
      'administrative lead is not falsely excluded as reviewer'
    )

    // Attempting QA by reviewer must be rejected
    assert.throws(
      () => move('qa_in_progress', reviewer),
      {
        name: 'Error',
        message: `Agent ${reviewer.displayName} cannot self-QA a review they performed for task ${task.id}. Distinct QA participation is required.`
      },
      'the approving reviewer must be rejected by the distinct-QA guard'
    )
    const afterRefusal = (await service.getTaskByIdAsync(task.id))!
    assert.equal(afterRefusal.status, 'ready_for_qa', 'the rejected reviewer must not claim QA')
    assert.equal(afterRefusal.metadata?.assignedAgentId, qa.id, 'the rejected claim must preserve the assigned QA agent')
  } finally {
    await db.close()
    rmSync(workspacePath, { recursive: true, force: true })
  }
})

test('QA failure with stale lastReviewerAgentId binds exclusion to approvedCandidate reviewer', async () => {
  const db = await createTestMemoryDb()
  const workspacePath = mkdtempSync(join(testFixtureRoot(), 'review-sod-stale-attribution-'))
  assert.ok(workspacePath.startsWith(testFixtureRoot()), 'workspace root must reside within owned fixture root')
  assert.ok(!workspacePath.startsWith('/tmp/review-sod'), 'workspace root must not use literal shared /tmp path')
  try {
    const service = new MemoryService(db, {
      ...buildTestMemoryConfig(),
      schedulerDisabled: true,
      hostMachineIdReader: syntheticHostMachineIdReader,
      autoContinueDisabled: true, backgroundTimersDisabled: true, agentWorktree: { enabled: false }
    })
    const workspaceId = 'review-sod-stale-attribution'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [workspacePath] })
    const implementer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['frontend_dev', 'reviewer'] })
    const reviewerA = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
    const reviewerB = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
    const qa = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['qa', 'reviewer'] })
    for (const agent of [implementer, reviewerA, reviewerB, qa]) {
      await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
    }
    const session = await service.getRuntimeSessionByIdAsync(`${implementer.id}-session`)
    assert.equal(session?.hostMachineId, SYNTHETIC_HOST_MACHINE_ID, 'runtime session must use injected synthetic hostMachineId')
    const task = service.createTask({
      listId,
      title: 'Stale attribution failure',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        requiredRoles: ['frontend_dev'],
        assignedAgentId: implementer.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'non_git',
        evidence: { branch: 'feat/stale-attr', commit: 'c'.repeat(40) }
      }
    })
    const move = (status: string, actor: { id: string }, metadata?: Record<string, unknown>) =>
      service.updateTask({ id: task.id, status, actorAgentId: actor.id, metadata } as any)

    // Cycle 1: reviewerA approves, QA fails
    move('in_progress', implementer)
    move('ready_for_review', implementer)
    move('review_in_progress', reviewerA)
    move('ready_for_qa', reviewerA)
    move('qa_in_progress', qa)
    move('qa_failed', qa)

    // Cycle 2: implementer reworks, reviewerB claims and approves
    move('in_progress', implementer)
    move('ready_for_review', implementer)
    move('review_in_progress', reviewerB)
    move('ready_for_qa', reviewerB)

    // Seed stale lastReviewerAgentId on task metadata (recreating incident where metadata.lastReviewerAgentId is stale reviewerA while reviewedCandidate is reviewerB)
    service.updateTask({
      id: task.id,
      status: 'ready_for_qa',
      actorAgentId: qa.id,
      metadata: { lastReviewerAgentId: reviewerA.id }
    } as any)

    const beforeQaFail = (await service.getTaskByIdAsync(task.id))!
    assert.equal((beforeQaFail.metadata?.reviewedCandidate as any)?.approvedBy, reviewerB.id)
    assert.equal(beforeQaFail.metadata?.lastReviewerAgentId, reviewerA.id, 'stale attribution seeded')

    // QA tests and fails
    move('qa_in_progress', qa)
    move('qa_failed', qa)

    const afterQaFail = (await service.getTaskByIdAsync(task.id))!
    assert.equal(
      (afterQaFail.metadata?.routing as any)?.qaFailureCorrection?.reviewerAgentId,
      reviewerB.id,
      'qaFailureCorrection binds to reviewedCandidate.approvedBy (reviewerB), ignoring stale lastReviewerAgentId (reviewerA)'
    )

    // Implementer reworks for correction
    move('in_progress', implementer)
    move('ready_for_review', implementer)

    const correctionReview = (await service.getTaskByIdAsync(task.id))!
    assert.equal(
      violatesStageSeparationOfDuties(correctionReview.metadata, 'review_in_progress', reviewerB.id),
      'failed_review_rereview',
      'reviewerB who approved the failed version is excluded'
    )
    assert.equal(
      violatesStageSeparationOfDuties(correctionReview.metadata, 'review_in_progress', reviewerA.id),
      null,
      'reviewerA from earlier cycle is not excluded'
    )
  } finally {
    await db.close()
    rmSync(workspacePath, { recursive: true, force: true })
  }
})
