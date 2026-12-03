process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyStaleDirectAssignment } from '../src/core/scheduler-wake.js'
import { MemoryService } from '../src/core/service.js'
import { isSchedulerWakeStatus } from '../src/core/task-visibility.js'
import { applyDeliveryWrite } from '../src/core/delivery-guards.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { createDeliveryRepo, deliveryEvidence, type DeliveryRepo } from './support/delivery-receipt-fixture.js'
import { taskInReview, tick, withSetup } from './support/delivery-completion-fixture.js'

// Evidence identity, same-candidate QA addendum and engine-free cases. The lane/integration/close
// and dependent cases live in delivery-completion-lane.test.ts and delivery-completion-dependents.test.ts.

for (const { engine, sync } of [{ engine: 'sqlite', sync: true }, { engine: 'sqlite', sync: false }, { engine: 'postgres', sync: false }] as const) {
  test(`${engine} ${sync ? 'sync' : 'async'}: evidence identity survives reports-only review and QA updates`, (t) => withSetup(t, engine, async (ctx) => {
    // No policy: evidence.commit itself is the Git contract. Reproduce the live replacement trap.
    const { id, update } = await taskInReview(ctx, deliveryEvidence(ctx.delivery), sync)
    const report = await update({ id, actorAgentId: ctx.reviewer.id, metadata: { evidence: { reviewCommit: ctx.delivery.commit, reportPath: 'review.md' } } })
    assert.equal((report.metadata?.evidence as any)?.commit, ctx.delivery.commit)
    assert.equal((report.metadata?.evidence as any)?.branch, 'feat/delivery')
    const approved = await update({ id, status: 'ready_for_qa', actorAgentId: ctx.reviewer.id, metadata: { evidence: { reportPath: 'review-final.md' } } })
    assert.equal((approved.metadata?.reviewedCandidate as any)?.commit, ctx.delivery.commit)
    assert.equal((approved.metadata?.reviewedCandidate as any)?.branch, 'feat/delivery')
    await update({ id, status: 'qa_in_progress', actorAgentId: ctx.qa.id })
    await update({ id, actorAgentId: ctx.qa.id, metadata: { evidence: { qaReportPath: 'qa.md' } } })
    const result = await ctx.service.addQaResultAsync({ workspaceId: ctx.ws, taskId: id, agentId: ctx.qa.id, outcome: 'pass', executedChecks: ['Exact SHA'], candidateCommit: ctx.delivery.commit })
    const tested = await update({ id, status: 'tested', actorAgentId: ctx.qa.id, metadata: { evidence: { commit: ctx.delivery.commit, reportPath: 'qa-final.md' } } })
    assert.equal((tested.metadata?.acceptedCandidate as any)?.commit, ctx.delivery.commit)
    assert.equal((tested.metadata?.acceptedCandidate as any)?.branch, 'feat/delivery')
    assert.equal((tested.metadata?.acceptedCandidate as any)?.qaResultId, result.id)
    const progress = await update({ id, actorAgentId: ctx.dev.id, metadata: { evidence: { reportPath: 'integration.md' } } })
    assert.equal((progress.metadata?.evidence as any)?.commit, ctx.delivery.commit)
  }))

  test(`${engine} ${sync ? 'sync' : 'async'}: evidence identity destructive review writes refuse before persistence`, (t) => withSetup(t, engine, async (ctx) => {
    const { id, update } = await taskInReview(ctx, { completionPolicy: 'git', ...deliveryEvidence(ctx.delivery) }, sync)
    const before = await ctx.service.getTaskByIdAsync(id)
    for (const evidence of [{ commit: ctx.delivery.base }, { branch: 'feat/other' }, { commit: null }, { branch: '' }, null, 'report.md']) {
      for (const status of [undefined, 'ready_for_qa']) {
        await assert.rejects(update({ id, status, actorAgentId: ctx.reviewer.id, metadata: { evidence } }), /candidate.*fixed|candidate identity|review-approved candidate/i)
        const after = await ctx.service.getTaskByIdAsync(id)
        assert.equal(after?.status, before?.status)
        assert.deepEqual(after?.metadata, before?.metadata, 'refusal must not change persisted evidence or approval')
      }
    }
  }))

  test(`${engine} ${sync ? 'sync' : 'async'}: evidence identity report replacement still permits explicit non-Git completion`, (t) => withSetup(t, engine, async (ctx) => {
    const { id, update } = await taskInReview(ctx, { completionPolicy: 'non_git', evidence: { commit: 'document version', branch: 'docs' } }, sync)
    const ready = await update({ id, status: 'ready_for_qa', actorAgentId: ctx.reviewer.id, metadata: { evidence: { reportPath: 'decision.md' } } })
    assert.deepEqual(ready.metadata?.evidence, { reportPath: 'decision.md' })
    await update({ id, status: 'qa_in_progress', actorAgentId: ctx.qa.id })
    const result = await ctx.service.addQaResultAsync({ workspaceId: ctx.ws, taskId: id, agentId: ctx.qa.id, outcome: 'pass', executedChecks: ['Decision report'] })
    const done = await update({ id, status: 'done', actorAgentId: ctx.qa.id, metadata: { evidence: { reportPath: 'qa.md' }, nonGitResultRef: { kind: 'qa_result', id: result.id } } })
    assert.equal(done.status, 'done')
    await tick()
  }))

  test(`${engine} ${sync ? 'sync' : 'async'}: evidence identity declared Git submission refuses incomplete or invalid snapshots`, (t) => withSetup(t, engine, async (ctx) => {
    const update = async (input: Parameters<MemoryService['updateTask']>[0]) => sync ? ctx.service.updateTask(input) : ctx.service.updateTaskAsync(input)
    for (const metadata of [
      { completionPolicy: 'git' },
      { completionPolicy: 'git', evidence: { commit: ctx.delivery.commit } },
      { completionPolicy: 'git', evidence: { branch: 'feat/delivery' } },
      { completionPolicy: 'git', evidence: { commit: 'HEAD', branch: 'feat/delivery' } },
      { completionPolicy: 'git', evidence: { commit: ctx.delivery.commit, branch: 'bad..ref' } }
    ]) {
      const input = {
        listId: ctx.listId, title: 'Declared Git submission', status: 'ready' as const, actorAgentId: ctx.lead.id,
        metadata: { workspaceId: ctx.ws, assignedAgentId: ctx.dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...metadata }
      }
      const { id } = sync ? ctx.service.createTask(input) : await ctx.service.createTaskAsync(input)
      await update({ id, status: 'in_progress', actorAgentId: ctx.dev.id })
      const before = await ctx.service.getTaskByIdAsync(id)
      await assert.rejects(update({ id, status: 'ready_for_review', actorAgentId: ctx.dev.id }), /Git candidate identity.*commit.*branch.*review submission/)
      const after = await ctx.service.getTaskByIdAsync(id)
      assert.equal(after?.status, 'in_progress', 'no incomplete Git candidate enters review')
      assert.deepEqual(after?.metadata, before?.metadata, 'the refusal persists nothing')
      const submitted = await update({ id, status: 'ready_for_review', actorAgentId: ctx.dev.id, metadata: deliveryEvidence(ctx.delivery) })
      assert.equal(submitted.status, 'ready_for_review', 'the candidate supplied in the same write is accepted')
    }
  }))

  test(`${engine} ${sync ? 'sync' : 'async'}: evidence identity Git approval still refuses an evidence-only legacy snapshot`, (t) => withSetup(t, engine, async (ctx) => {
    // No declared policy: submission keeps its legacy path; approval remains the backstop.
    const { id, update } = await taskInReview(ctx, { evidence: { commit: ctx.delivery.commit } }, sync)
    await assert.rejects(update({ id, status: 'ready_for_qa', actorAgentId: ctx.reviewer.id }), /Git candidate identity.*commit.*branch/)
    const row = await ctx.service.getTaskByIdAsync(id)
    assert.equal(row?.status, 'review_in_progress')
    assert.equal(row?.metadata?.reviewedCandidate, undefined)
  }))

  test(`${engine} ${sync ? 'sync' : 'async'}: conflicting handoff.commit refuses review submission before stage or wake side effects`, (t) => withSetup(t, engine, async (ctx) => {
    const update = async (input: Parameters<MemoryService['updateTask']>[0]) => sync ? ctx.service.updateTask(input) : ctx.service.updateTaskAsync(input)
    const predecessor = { evidence: { commit: ctx.delivery.base, branch: 'feat/delivery' } }
    const input = {
      listId: ctx.listId, title: 'Conflicting handoff submission', status: 'ready' as const, actorAgentId: ctx.lead.id,
      metadata: { workspaceId: ctx.ws, assignedAgentId: ctx.dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', ...predecessor }
    }
    const { id } = sync ? ctx.service.createTask(input) : await ctx.service.createTaskAsync(input)
    await update({ id, status: 'in_progress', actorAgentId: ctx.dev.id })
    const before = await ctx.service.getTaskByIdAsync(id)
    const eventsBefore = await ctx.service.listTaskEventsForTaskAsync(id)
    await assert.rejects(
      update({ id, status: 'ready_for_review', actorAgentId: ctx.dev.id, metadata: { handoff: { commit: ctx.delivery.commit, summary: 'Fresh candidate without updating evidence' } } }),
      /handoff\.commit.*conflicts with canonical evidence\.commit/
    )
    const after = await ctx.service.getTaskByIdAsync(id)
    assert.equal(after?.status, 'in_progress', 'conflicting handoff must keep implementation state')
    assert.deepEqual(after?.metadata, before?.metadata, 'refusal must not mutate metadata or routing')
    assert.equal((await ctx.service.listTaskEventsForTaskAsync(id)).length, eventsBefore.length, 'refusal must not emit transition audit events')
    const matched = await update({
      id, status: 'ready_for_review', actorAgentId: ctx.dev.id,
      metadata: { ...deliveryEvidence(ctx.delivery), handoff: { commit: ctx.delivery.commit, summary: 'Matching candidate evidence' } }
    })
    assert.equal(matched.status, 'ready_for_review')
    assert.equal((matched.metadata?.evidence as any)?.commit, ctx.delivery.commit)
  }))
}

test('evidence identity: only a declared Git leaf entering review must carry a full candidate (389d9788)', () => {
  const submit = (currentStatus: 'in_progress' | 'ready' | 'blocked' | 'ready_for_review', metadata: Record<string, unknown>, explicitMetadata?: Record<string, unknown>) => applyDeliveryWrite({
    taskId: 'submission', currentStatus, nextStatus: 'ready_for_review',
    currentMetadata: metadata, nextMetadata: { ...metadata, ...explicitMetadata }, explicitMetadata,
    actor: { id: 'dev', roles: ['dev'], isLead: false }, facts: {}, now: new Date().toISOString()
  })
  const valid = { commit: 'a'.repeat(40), branch: 'feat/candidate' }
  for (const from of ['in_progress', 'ready', 'blocked'] as const) {
    assert.throws(() => submit(from, { completionPolicy: 'git' }), /Git candidate identity.*review submission/)
    assert.throws(() => submit(from, { completionPolicy: 'git', evidence: { commit: 'abc1234', branch: 'feat/candidate' } }), /review submission/)
    assert.throws(() => submit(from, { completionPolicy: 'git', handoff: { commit: valid.commit, branch: valid.branch } }), /review submission/,
      'a candidate named only in handoff is not the frozen evidence')
  }
  assert.doesNotThrow(() => submit('in_progress', { completionPolicy: 'git' }, { evidence: valid }), 'same-write evidence and submission')
  assert.doesNotThrow(() => submit('in_progress', { completionPolicy: 'git', evidence: valid }))
  assert.doesNotThrow(() => submit('in_progress', { completionPolicy: 'non_git' }))
  assert.doesNotThrow(() => submit('in_progress', { evidence: { commit: 'abc1234' } }), 'an evidence-only legacy task keeps its approval-time check')
  assert.doesNotThrow(() => submit('in_progress', { completionPolicy: 'git', isSummaryTask: true }), 'containers are not Git leaves')
  assert.doesNotThrow(() => submit('ready_for_review', { completionPolicy: 'git' }, { handoff: 'held' }), 'a same-status write is not a new submission')

  const stale = { commit: 'b'.repeat(40), branch: 'feat/candidate' }
  assert.throws(
    () => submit('in_progress', { completionPolicy: 'git', evidence: stale }, { handoff: { commit: valid.commit } }),
    /handoff\.commit.*conflicts with canonical evidence\.commit/
  )
  assert.doesNotThrow(
    () => submit('in_progress', { completionPolicy: 'git', evidence: stale }, { evidence: valid, handoff: { commit: valid.commit } }),
    'matching handoff and evidence commits in the same submission succeed'
  )
  assert.doesNotThrow(
    () => submit('in_progress', { completionPolicy: 'git', evidence: stale }, { evidence: valid, handoff: { commit: valid.commit.slice(0, 8) } }),
    'abbreviated matching handoff commit succeeds'
  )
  assert.doesNotThrow(
    () => submit('in_progress', { completionPolicy: 'git', evidence: stale, handoff: { commit: stale.commit } }, { evidence: valid }),
    'historical handoff.commit is ignored when not explicitly supplied in the submission'
  )
  assert.doesNotThrow(
    () => submit('in_progress', { completionPolicy: 'git', evidence: stale }, { evidence: valid, handoff: { summary: `Superseded ${stale.commit}` } }),
    'unrelated narrative refs in handoff do not conflict'
  )
})

test('evidence identity: incomplete Git QA approval cannot be backfilled from evidence or promoted', () => {
  for (const reviewedCandidate of [undefined, {}, { commit: 'a'.repeat(40) }, { branch: 'feat/delivery' }]) {
    const metadata = { completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'feat/delivery' }, reviewedCandidate }
    for (const nextStatus of ['qa_in_progress', 'tested'] as const) {
      assert.throws(() => applyDeliveryWrite({
        taskId: 'legacy-incomplete', currentStatus: 'qa_in_progress', nextStatus,
        currentMetadata: metadata, nextMetadata: metadata, explicitMetadata: undefined,
        actor: { id: 'qa', roles: ['qa'], isLead: false }, facts: { roundQaResult: { id: 'pass', agentId: 'qa', outcome: 'pass' } }, now: new Date().toISOString()
      }), /review-approved candidate.*incomplete|incomplete.*review-approved candidate/i)
    }
  }
})

// Task c8ff13fa (incident ad9aa272): QA failed an unchanged reviewed candidate only for a missing
// operator check, then a later independent QA PASS on the same candidate recorded it. qa_failed
// allowed only rework, so the PASS could not land without a fictitious implementation and review.
for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: a same-candidate QA addendum reconciles qa_failed to tested, and nothing else does`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, ws, qa, lead, dev, reviewer, delivery, taskInQa } = ctx
    const failed = async (title: string) => {
      const task = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, dev, title, 'fail')
      await service.updateTaskAsync({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
      return task.id
    }
    const pass = (taskId: string, agentId = qa.id) => service.addQaResultAsync({ workspaceId: ws, taskId, agentId, outcome: 'pass', executedChecks: ['operator check'], candidateCommit: delivery.commit })

    // QA 5460e1fc: a PASS recorded before the failure is not an addendum to it.
    const sameTimestamp = async <T>(action: () => Promise<T>) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
      try { return await action() } finally { t.mock.timers.reset() }
    }
    const passedThenFailed = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, dev, 'PASS before the failure', null)
    await sameTimestamp(async () => {
      await pass(passedThenFailed.id)
      await service.updateTaskAsync({ id: passedThenFailed.id, status: 'qa_failed', actorAgentId: qa.id })
    })
    await assert.rejects(service.updateTaskAsync({ id: passedThenFailed.id, status: 'tested', actorAgentId: qa.id }), /no QA result recorded since/)

    const legacy = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, dev, 'Unordered legacy PASS', 'fail')
    await sameTimestamp(async () => {
      await service.updateTaskAsync({ id: legacy.id, status: 'qa_failed', actorAgentId: qa.id })
      const result = await pass(legacy.id)
      const adapter = service.getAdapter()
      if (adapter.engine === 'sqlite') {
        adapter.requireSqlite().prepare(`
          DELETE FROM task_events WHERE task_id = ? AND event_type = 'qa_result_recorded'
            AND json_extract(payload_json, '$.qaResultId') = ?
        `).run(legacy.id, result.id)
      } else {
        await adapter.requirePostgres().query(`
          DELETE FROM task_events WHERE task_id = $1 AND event_type = 'qa_result_recorded'
            AND payload_json::jsonb ->> 'qaResultId' = $2
        `, [legacy.id, result.id])
      }
      await assert.rejects(service.updateTaskAsync({ id: legacy.id, status: 'tested', actorAgentId: qa.id }),
        /no QA result recorded since/)
    })

    const stillFailing = await failed('Addendum without a new PASS')
    await assert.rejects(service.updateTaskAsync({ id: stillFailing, status: 'tested', actorAgentId: qa.id }), /no QA result recorded since/)
    await service.addQaResultAsync({ workspaceId: ws, taskId: stillFailing, agentId: qa.id, outcome: 'fail', executedChecks: ['operator check'] })
    await assert.rejects(service.updateTaskAsync({ id: stillFailing, status: 'tested', actorAgentId: qa.id }), /not a PASS/)

    const changed = await failed('Addendum on a changed candidate')
    await pass(changed)
    await assert.rejects(service.updateTaskAsync({ id: changed, status: 'tested', actorAgentId: qa.id, metadata: { evidence: { commit: 'b'.repeat(40), branch: 'feat/delivery' } } }),
      /review-approved candidate/)

    const wrongActor = await failed('Addendum by another agent')
    await pass(wrongActor)
    await assert.rejects(service.updateTaskAsync({ id: wrongActor, status: 'tested', actorAgentId: dev.id }), /qa|QA/)
    await assert.rejects(service.updateTaskAsync({ id: wrongActor, status: 'tested', actorAgentId: reviewer.id }), /qa|QA/)
    const otherQa = await ctx.register(['qa'])
    await assert.rejects(service.updateTaskAsync({ id: wrongActor, status: 'tested', actorAgentId: otherQa.id }),
      /QA addendum is recorded by the QA agent/, 'another QA agent cannot adopt the PASS')

    const held = await failed('Addendum on a held task')
    await pass(held)
    await service.updateTaskAsync({ id: held, releaseExecution: 'hold', actorAgentId: lead.id })
    await assert.rejects(service.updateTaskAsync({ id: held, status: 'tested', actorAgentId: qa.id }), /held/)
    assert.equal((await service.getTaskByIdAsync(held))?.status, 'qa_failed', 'refusals change nothing')

    const reconciledTask = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, dev, 'Addendum on the unchanged candidate', 'fail')
    const reconciled = reconciledTask.id
    const addendum = await sameTimestamp(async () => {
      await service.updateTaskAsync({ id: reconciled, status: 'qa_failed', actorAgentId: qa.id })
      await pass(reconciled)
      const fail = await service.addQaResultAsync({ workspaceId: ws, taskId: reconciled, agentId: qa.id,
        outcome: 'fail', executedChecks: ['second operator check'], candidateCommit: delivery.commit })
      await assert.rejects(service.updateTaskAsync({ id: reconciled, status: 'tested', actorAgentId: qa.id }),
        error => error instanceof Error && error.message.includes(fail.id) && error.message.includes('not a PASS'))
      return pass(reconciled)
    })
    const tested = await service.updateTaskAsync({ id: reconciled, status: 'tested', actorAgentId: qa.id })
    assert.equal(tested.status, 'tested')
    assert.equal((tested.metadata?.acceptedCandidate as any)?.commit, delivery.commit)
    assert.equal((tested.metadata?.acceptedCandidate as any)?.qaResultId, addendum.id, 'acceptance cites the addendum PASS')
    assert.equal((tested.metadata?.acceptedCandidate as any)?.qaAgentId, qa.id)
  }))
}

// Task 716c7a77: QA failed an unchanged reviewed candidate only because no browser was available,
// and the lead held it qa_failed -> blocked so nothing redispatched it. Once independent evidence
// arrives, the addendum must still land without a fictitious implementation and review cycle.
for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: a candidate held straight from qa_failed recovers to tested as a QA addendum, and no other blocked task does`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, ws, listId, qa, lead, dev, reviewer, delivery, taskInQa } = ctx
    const heldAfterFailure = async (title: string) => {
      const task = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, dev, title, 'fail')
      await service.updateTaskAsync({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
      await service.updateTaskAsync({ id: task.id, status: 'blocked', actorAgentId: lead.id, metadata: { blockedReason: 'Environment-only QA gate' } })
      return task.id
    }
    const pass = (taskId: string, agentId = qa.id) => service.addQaResultAsync({ workspaceId: ws, taskId, agentId, outcome: 'pass', executedChecks: ['served browser matrix'], candidateCommit: delivery.commit })
    const statusOf = async (taskId: string) => (await service.getTaskByIdAsync(taskId))?.status

    // Blocked work that never failed QA cannot use the recovery, whatever QA results it carries.
    const ordinary = await service.createTaskAsync({
      listId, title: 'Ordinary blocked work', status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: ws, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', ...deliveryEvidence(delivery) }
    })
    await service.updateTaskAsync({ id: ordinary.id, status: 'blocked', actorAgentId: lead.id })
    await pass(ordinary.id)
    await assert.rejects(service.updateTaskAsync({ id: ordinary.id, status: 'tested', actorAgentId: lead.id }), /only recovers a QA candidate/)

    // The hold must be the latest status change: rework that began after the failure and was then
    // blocked is new implementation work, not a held QA round.
    const reworkBlocked = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, dev, 'Rework blocked after the failure', 'fail')
    await service.updateTaskAsync({ id: reworkBlocked.id, status: 'qa_failed', actorAgentId: qa.id })
    await service.updateTaskAsync({ id: reworkBlocked.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: reworkBlocked.id, status: 'blocked', actorAgentId: dev.id })
    await pass(reworkBlocked.id)
    await assert.rejects(service.updateTaskAsync({ id: reworkBlocked.id, status: 'tested', actorAgentId: qa.id }), /only recovers a QA candidate/)
    assert.equal(await statusOf(reworkBlocked.id), 'blocked')

    const noNewPass = await heldAfterFailure('Held without a new PASS')
    await assert.rejects(service.updateTaskAsync({ id: noNewPass, status: 'tested', actorAgentId: qa.id }), /no QA result recorded since/)

    const changed = await heldAfterFailure('Held, then a changed candidate')
    await pass(changed)
    await assert.rejects(service.updateTaskAsync({ id: changed, status: 'tested', actorAgentId: qa.id, metadata: { evidence: { commit: 'b'.repeat(40), branch: 'feat/delivery' } } }),
      /review-approved candidate/)

    const wrongActor = await heldAfterFailure('Held, recovered by another agent')
    await pass(wrongActor)
    for (const actor of [dev, reviewer, await ctx.register(['qa'])]) {
      await assert.rejects(service.updateTaskAsync({ id: wrongActor, status: 'tested', actorAgentId: actor.id }), /qa|QA/)
    }

    const held = await heldAfterFailure('Held with releaseExecution hold')
    await pass(held)
    await service.updateTaskAsync({ id: held, releaseExecution: 'hold', actorAgentId: lead.id })
    await assert.rejects(service.updateTaskAsync({ id: held, status: 'tested', actorAgentId: qa.id }), /held/)
    assert.equal(await statusOf(held), 'blocked', 'refusals change nothing')

    const withFinding = await heldAfterFailure('Held with an open blocking finding')
    await pass(withFinding)
    await service.createReviewFindingAsync({
      workspaceId: ws, taskId: withFinding, authorAgentId: reviewer.id, severity: 'high', category: 'bug', title: 'Real defect', detail: 'Found after the failure', blocking: true
    })
    await assert.rejects(service.updateTaskAsync({ id: withFinding, status: 'tested', actorAgentId: qa.id }), /blocking review findings remain open/)
    assert.equal(await statusOf(withFinding), 'blocked', 'an open blocking finding keeps the candidate out of tested')

    const byQa = await heldAfterFailure('Recovered by the QA agent of the PASS')
    const addendum = await pass(byQa)
    const tested = await service.updateTaskAsync({ id: byQa, status: 'tested', actorAgentId: qa.id })
    assert.equal(tested.status, 'tested')
    assert.equal((tested.metadata?.acceptedCandidate as any)?.commit, delivery.commit)
    assert.equal((tested.metadata?.acceptedCandidate as any)?.qaResultId, addendum.id, 'acceptance cites the recovery PASS')
    const outcomes = (await service.listQaResultsAsync(ws, { taskId: byQa })).map((result: { outcome: string }) => result.outcome).sort()
    assert.deepEqual(outcomes, ['fail', 'pass'], 'the environment-only FAIL stays in the history')
    assert.equal((tested.metadata?.reviewedCandidate as any)?.approvedBy, reviewer.id, 'the independent review approval is kept, not re-stamped')

    const byLead = await heldAfterFailure('Recovered by the lead')
    await pass(byLead)
    assert.equal((await service.updateTaskAsync({ id: byLead, status: 'tested', actorAgentId: lead.id })).status, 'tested')
  }))
}

test('tested is a scheduler wake status, and a tested pin to an absent owner is cleared like ready', () => {
  // Reviewer probe for finding 7f2d04f4.
  assert.equal(isSchedulerWakeStatus('tested'), true)
  for (const status of ['tested', 'ready'] as const) {
    assert.equal(classifyStaleDirectAssignment({ task: { status, metadata: { assignedAgentId: 'expired-owner' } }, agents: [], bindings: [] })?.disposition, 'clear_pin', status)
  }
})

// QA 3ae42f8a carried over to tested: on P0 or security Git work, the QA PASS into tested is the
// qualified sign-off, so a capabilityFloorOverride admits mechanical QA but not that transition.
test('on P0 Git work an override admits mechanical QA, but only a qualified agent passes it into tested', async () => {
  const db = await createTestMemoryDb()
  let delivery: DeliveryRepo | undefined
  try {
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
    const wsId = 'ws-delivery-signoff'
    service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
    const register = (family: 'human' | 'antigravity' | 'claude', roles: any[], model?: string) =>
      service.registerAgentInstance({ workspaceId: wsId, family, roles, model, metadata: { nonTerminal: true } })
    const lead = await register('human', ['lead'])
    const dev = await register('human', ['dev'])
    const weak = await register('antigravity', ['reviewer', 'qa', 'dev'], 'Gemini 2.5 Flash')
    const strong = await register('claude', ['reviewer', 'qa'], 'claude-opus-5-5')
    delivery = createDeliveryRepo()
    const task = service.createTask({
      listId: `work::workspace-${wsId}`, title: 'Complexity 5 security fix', status: 'ready', complexity: 5, priority: 0, actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', ...deliveryEvidence(delivery) }
    })
    const id = task.id
    await service.updateTaskAsync({ id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id, status: 'review_in_progress', actorAgentId: strong.id })
    await service.updateTaskAsync({ id, status: 'ready_for_qa', actorAgentId: strong.id })
    await service.withVerifiedActor(lead.id).updateTaskAsync({
      id, actorAgentId: lead.id,
      metadata: { capabilityFloorOverride: { agentId: weak.id, authorizedBy: lead.id, reason: 'mechanical run of the approved test plan' } }
    })
    assert.equal((await service.updateTaskAsync({ id, status: 'qa_in_progress', actorAgentId: weak.id }))?.status, 'qa_in_progress')
    await service.addQaResultAsync({ workspaceId: wsId, taskId: id, agentId: weak.id, outcome: 'pass', executedChecks: ['approved plan step 1'], candidateCommit: delivery.commit })
    await assert.rejects(service.updateTaskAsync({ id, status: 'tested', actorAgentId: weak.id }), /qualified final sign-off/)
    assert.equal((await service.getTaskByIdAsync(id))?.status, 'qa_in_progress', 'the refused sign-off changed nothing')

    const signer = await register('claude', ['qa'], 'claude-opus-5-5')
    assert.equal((await service.updateTaskAsync({ id, status: 'tested', actorAgentId: signer.id }))?.status, 'tested', 'a QA agent at the task tier signs it off')
  } finally {
    delivery?.cleanup()
    await db.close()
  }
})
