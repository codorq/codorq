process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { agentHasConcreteAutomatedWakeWork, classifyStaleDirectAssignment } from '../src/core/scheduler-wake.js'
import { createDeliveryRepo, deliveryEvidence, LANE_CLAIM } from './support/delivery-receipt-fixture.js'
import { tick, withSetup } from './support/delivery-completion-fixture.js'

// Task f83b1e7b: QA PASS on Git-delivered work moves a task to tested, the implementation lane owns
// its integration, and only the lead closes tested work as done with a verified delivery receipt.
// done straight from QA is reserved for an explicit non-Git completion policy. Runs on SQLite and
// on the isolated PostgreSQL test database.

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: QA cannot close Git-delivered work as done; a non_git done needs an accepted durable result`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, qa, ws, reviewer, delivery, taskInQa, gitTaskInQa, completionRecords } = ctx
    const unspecified = await taskInQa(deliveryEvidence(delivery))
    await assert.rejects(service.updateTaskAsync({ id: unspecified.id, status: 'done', actorAgentId: qa.id }), /Git-delivered work moves to tested on QA PASS/)
    const git = await gitTaskInQa()
    await assert.rejects(service.updateTaskAsync({ id: git.id, status: 'done', actorAgentId: qa.id }), /Git-delivered work moves to tested on QA PASS/)
    assert.equal((await service.getTaskByIdAsync(git.id))?.status, 'qa_in_progress', 'the refused close changed nothing')

    // Finding 410b610d: the policy label alone never closes the task.
    const nonGit = await taskInQa({ completionPolicy: 'non_git' })
    const otherTask = await taskInQa({ completionPolicy: 'non_git' }, undefined, 'Other non-Git task')
    const failed = await taskInQa({ completionPolicy: 'non_git' }, undefined, 'Failed non-Git task', 'fail')
    const closeWith = (nonGitResultRef: unknown) => service.updateTaskAsync({ id: nonGit.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef } })
    await assert.rejects(service.updateTaskAsync({ id: nonGit.id, status: 'done', actorAgentId: qa.id }), /no valid nonGitResultRef/)
    await assert.rejects(closeWith('docs/decision.md'), /no valid nonGitResultRef/)
    await assert.rejects(closeWith({ kind: 'report', id: 'x' }), /no valid nonGitResultRef/)
    await assert.rejects(closeWith({ kind: 'qa_result', id: randomUUID() }), /does not exist/)
    await assert.rejects(closeWith({ kind: 'qa_result', id: otherTask.qaResultId }), /belongs to another task/)
    const openFinding = await service.createReviewFindingAsync({
      workspaceId: ws, taskId: nonGit.id, authorAgentId: reviewer.id, severity: 'low', category: 'docs', title: 'Decision record', detail: 'Accepted decision record', blocking: false
    })
    await assert.rejects(closeWith({ kind: 'finding', id: openFinding.id }), /is not an accepted result/)
    assert.equal((await service.getTaskByIdAsync(nonGit.id))?.status, 'qa_in_progress', 'every refused non-Git close changed nothing')
    await assert.rejects(
      service.updateTaskAsync({ id: failed.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: failed.qaResultId } } }),
      /is fail, not a PASS/
    )
    const accepted = await service.createReviewFindingAsync({
      workspaceId: ws, taskId: nonGit.id, authorAgentId: reviewer.id, severity: 'low', category: 'docs', title: 'Accepted report', detail: 'Accepted durable report', blocking: false, status: 'accepted'
    })
    const done = await closeWith({ kind: 'finding', id: accepted.id })
    assert.equal(done?.status, 'done')
    const viaQa = await service.updateTaskAsync({ id: otherTask.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: otherTask.qaResultId } } })
    assert.equal(viaQa?.status, 'done', 'the task own QA PASS is an accepted durable result')
    assert.equal(viaQa?.metadata?.nonGitResultRef && (viaQa.metadata.nonGitResultRef as any).id, otherTask.qaResultId)
    assert.equal(viaQa?.metadata?.acceptedCandidate, undefined, 'non-Git completion validates its accepted result reference without creating a Git candidate snapshot')
    await tick()
    assert.equal(await completionRecords(nonGit.id), 1, 'a non-Git close is a completion the lead must see')
  }))

  test(`${engine}: QA PASS into tested needs a Git policy or an evidence commit`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, qa, taskInQa } = ctx
    const nonGit = await taskInQa({ completionPolicy: 'non_git' })
    await assert.rejects(service.updateTaskAsync({ id: nonGit.id, status: 'tested', actorAgentId: qa.id }), /completionPolicy 'non_git': its QA PASS closes at done/)
    const unknown = await taskInQa({})
    await assert.rejects(service.updateTaskAsync({ id: unknown.id, status: 'tested', actorAgentId: qa.id }), /no completion policy and no evidence\.commit/)
    assert.equal((await service.getTaskByIdAsync(unknown.id))?.status, 'qa_in_progress')
  }))

  test(`${engine}: tested needs a concrete PASS of the current QA round by an independent agent and freezes the candidate`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, ws, qa, dev, reviewer, delivery, gitTaskInQa, taskInQa } = ctx
    // Finding d543b642: no QA result, a FAIL, or a PASS recorded by the implementer or reviewer.
    const noResult = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, undefined, 'No QA result', null)
    await assert.rejects(service.updateTaskAsync({ id: noResult.id, status: 'tested', actorAgentId: qa.id }), /no QA result recorded in the current QA round/)
    const failed = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, undefined, 'Failed QA', 'fail')
    await assert.rejects(service.updateTaskAsync({ id: failed.id, status: 'tested', actorAgentId: qa.id }), /is fail, not a PASS/)
    const selfPass = await taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery) }, undefined, 'Reviewer PASS', null)
    // Task be30aec8: qa_result_add now applies the QA stage guards, so the reviewer's PASS never lands.
    await assert.rejects(service.addQaResultAsync({ workspaceId: ws, taskId: selfPass.id, agentId: reviewer.id, outcome: 'pass', executedChecks: ['looked fine'] }), /requires 'qa' or 'lead' role/)
    await assert.rejects(service.updateTaskAsync({ id: selfPass.id, status: 'tested', actorAgentId: qa.id }), /no QA result recorded in the current QA round/)

    // A PASS from an earlier round does not carry over to the reworked candidate.
    const stale = await gitTaskInQa(undefined, 'Stale PASS')
    await service.updateTaskAsync({ id: stale.id, status: 'qa_failed', actorAgentId: qa.id })
    await service.updateTaskAsync({ id: stale.id, status: 'in_progress', actorAgentId: dev.id, metadata: deliveryEvidence(delivery, delivery.base) })
    await service.updateTaskAsync({ id: stale.id, status: 'ready_for_review', actorAgentId: dev.id })
    const reviewer2 = await ctx.register(['reviewer'])
    await service.updateTaskAsync({ id: stale.id, status: 'review_in_progress', actorAgentId: reviewer2.id })
    await service.updateTaskAsync({ id: stale.id, status: 'ready_for_qa', actorAgentId: reviewer2.id })
    const qa2 = await ctx.register(['qa'])
    await service.updateTaskAsync({ id: stale.id, status: 'qa_in_progress', actorAgentId: qa2.id })
    await assert.rejects(service.updateTaskAsync({ id: stale.id, status: 'tested', actorAgentId: qa2.id }), /no QA result recorded in the current QA round/)

    const task = await gitTaskInQa(undefined, 'Accepted candidate')
    await assert.rejects(
      service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id, metadata: { acceptedCandidate: { commit: delivery.base, qaResultId: task.qaResultId } } }),
      /metadata\.acceptedCandidate is written by the runtime.*Remove it from metadata, record qa_result_add, then retry the valid tested or non-Git done transition/
    )
    const tested = await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
    assert.equal((tested?.metadata?.acceptedCandidate as any)?.commit, delivery.commit)
    assert.equal((tested?.metadata?.acceptedCandidate as any)?.qaResultId, task.qaResultId)
    await assert.rejects(
      service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: deliveryEvidence(delivery, delivery.base) }),
      /its QA-accepted candidate is fixed/
    )
  }))

  test(`${engine}: completion and delivery policy and the integration owner are lead decisions`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, listId, ws, lead, dev } = ctx
    // Finding 74da3fff: a worker cannot relax its own delivery requirements.
    await assert.rejects(service.createTaskAsync({
      listId, title: 'Self-relaxed task', status: 'ready', actorAgentId: dev.id,
      metadata: { workspaceId: ws, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], deliveryPolicy: { requires: [] } }
    }), /metadata\.deliveryPolicy is a lead decision/)
    const task = await service.createTaskAsync({
      listId, title: 'Policy task', status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: ws, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    for (const metadata of [{ completionPolicy: 'non_git' }, { deliveryPolicy: { requires: ['ci'] } }, { integrationOwnerAgentId: dev.id }]) {
      await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id, metadata }), /is a lead decision/)
    }
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { deliveryPolicy: { requires: ['tests'] } } }), /deliveryPolicy\.requires must list only/)
    const updated = await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { deliveryPolicy: { requires: ['ci'] }, completionPolicy: 'git' } })
    assert.deepEqual((updated?.metadata?.deliveryPolicy as any)?.requires, ['ci'])
  }))

  test(`${engine}: the lead sets completionPolicy on another agent's active QA claim without taking it over`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, ws, dev, qa, taskInQa } = ctx
    // Task 56f90eea (reproduced on 71592ab2): the QA owner cannot set the lead-only policy, and the
    // lead's same-status write was refused as a takeover of the active QA claim.
    const sessionId = `sess-seated-lead-${randomUUID().slice(0, 8)}`
    const lead = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['lead'], sessionId, claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: lead.id, sessionId })
    assert.equal((await service.getWorkspaceByIdAsync(ws))?.leadAgentId, lead.id)
    const task = await taskInQa({})
    const before = (await service.getTaskByIdAsync(task.id))!
    const policy = { completionPolicy: 'non_git' }
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: qa.id, metadata: policy }), /completionPolicy is a lead decision/)
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: policy }), /claim rejected: current status is qa_in_progress/)
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { ...policy, handoff: { note: 'x' } } }), /claim rejected: current status is qa_in_progress/)
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, title: 'Renamed', metadata: policy }), /claim rejected: current status is qa_in_progress/)
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, assignedAgentId: lead.id, metadata: policy } as any), /claim rejected: current status is qa_in_progress/)

    const updated = engine === 'sqlite'
      ? service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: lead.id, metadata: policy })
      : await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: lead.id, metadata: policy })
    assert.equal(updated?.status, 'qa_in_progress')
    assert.equal(updated?.metadata?.completionPolicy, 'non_git')
    for (const key of ['assignedAgentId', 'assignedDisplayName', 'implementerAgentId', 'lastImplementerAgentId', 'lastReviewerAgentId', 'reviewedCandidate', 'evidence']) {
      assert.deepEqual(updated?.metadata?.[key], before.metadata?.[key], `${key} is unchanged by the lead's policy write`)
    }

    const done = await service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: task.qaResultId } } })
    assert.equal(done?.status, 'done', 'the QA owner closes on its own genuine PASS')
    await tick()
  }))

  test(`${engine}: QA PASS into tested routes integration to a live implementer or the named integration owner`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, ws, qa, dev, integrator, gitTaskInQa } = ctx
    const own = await gitTaskInQa()
    const tested = await service.updateTaskAsync({ id: own.id, status: 'tested', actorAgentId: qa.id })
    assert.equal(tested?.status, 'tested')
    assert.equal(tested?.metadata?.assignedAgentId, dev.id, 'the implementer owns the integration')
    assert.deepEqual(tested?.metadata?.requiredRoles, ['dev'])
    assert.equal(tested?.metadata?.lastQaAgentId, qa.id, 'QA attribution is kept')
    // Finding 7f2d04f4: the owner sees the integration work and can record its progress.
    const ownerQueue = await service.workspaceMyWork(ws, dev.id, 10, { cursor: 'full' })
    assert.equal(ownerQueue.ok, true, JSON.stringify(ownerQueue))
    assert.ok(ownerQueue.ok && ownerQueue.assignedToMe.some((task: any) => task.id === own.id), 'tested work is in the owner queue')
    const progress = await service.updateTaskAsync({ id: own.id, actorAgentId: dev.id, metadata: { deliveryReceipt: { candidate: { commit: ctx.delivery.commit } } } })
    assert.equal(progress?.status, 'tested')
    await assert.rejects(service.updateTaskAsync({ id: own.id, actorAgentId: integrator.id, metadata: { deliveryReceipt: {} } }), /only its integration owner/)
    await assert.rejects(service.updateTaskAsync({ id: own.id, actorAgentId: qa.id, metadata: { deliveryReceipt: {} } }), /only its integration owner/)
    await assert.rejects(service.updateTaskAsync({ id: own.id, actorAgentId: dev.id, metadata: { assignedAgentId: integrator.id } }), /only the lead reassigns its integration/)
    await assert.rejects(service.updateTaskAsync({ id: own.id, status: 'done', actorAgentId: dev.id }), /the lead owns the final done/)

    const handedOver = await gitTaskInQa(dev, 'Delivery task with integration owner', { integrationOwnerAgentId: integrator.id })
    const reassigned = await service.updateTaskAsync({ id: handedOver.id, status: 'tested', actorAgentId: qa.id })
    assert.equal(reassigned?.metadata?.assignedAgentId, integrator.id, 'a lead-selected integration owner takes precedence')

    // A dead implementer is not parked as the owner. Unowned tested work is not offered as a role-ready
    // claim (task 609874bf); an explicit lane claim by an implementation agent still takes it.
    const gone = await ctx.register(['dev'])
    const orphan = await gitTaskInQa(gone, 'Orphaned delivery task')
    await service.unregisterAgentInstanceAsync(gone.id, 'test: implementer retired')
    const unowned = await service.updateTaskAsync({ id: orphan.id, status: 'tested', actorAgentId: qa.id })
    assert.equal(unowned?.metadata?.assignedAgentId, undefined, 'no dead assignee')
    const pullQueue = await service.workspaceMyWork(ws, integrator.id, 10, { cursor: 'full' })
    const pullable = pullQueue.ok ? Object.values(pullQueue.readyForMyRoles).flat().map((task: any) => task.id) : []
    assert.equal(pullable.includes(orphan.id), false, 'unowned tested work is not offered in readyForMyRoles')
    const claimed = await service.updateTaskAsync({ id: orphan.id, actorAgentId: integrator.id, metadata: LANE_CLAIM })
    assert.equal(claimed?.metadata?.assignedAgentId, integrator.id, 'claiming the lane takes the unowned integration')
  }))

  test(`${engine}: one tested task per workspace holds the serial integration lane`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, dev, integrator, qa, gitTaskInQa, receipt } = ctx
    // Finding e55237ac.
    const first = await gitTaskInQa(dev, 'First integration')
    const second = await gitTaskInQa(integrator, 'Second integration')
    await service.updateTaskAsync({ id: first.id, status: 'tested', actorAgentId: qa.id })
    await service.updateTaskAsync({ id: second.id, status: 'tested', actorAgentId: qa.id })
    const claims = await Promise.allSettled([
      service.updateTaskAsync({ id: first.id, actorAgentId: dev.id, metadata: LANE_CLAIM }),
      service.updateTaskAsync({ id: second.id, actorAgentId: integrator.id, metadata: LANE_CLAIM })
    ])
    assert.equal(claims.filter((claim) => claim.status === 'fulfilled').length, 1, 'exactly one concurrent claim wins')
    const rejected = claims.find((claim) => claim.status === 'rejected') as PromiseRejectedResult
    assert.match(String(rejected.reason?.message), /integrates one task at a time/)
    const [holder, waiting, waiter] = claims[0].status === 'fulfilled'
      ? [first, second, integrator] : [second, first, dev]
    const holderTask = await service.getTaskByIdAsync(holder.id)
    const holderAgentId = (holderTask?.metadata?.integrationLane as any)?.holderAgentId
    const replay = await service.updateTaskAsync({ id: holder.id, actorAgentId: holderAgentId, metadata: LANE_CLAIM })
    assert.equal((replay?.metadata?.integrationLane as any)?.claimedAt, (holderTask?.metadata?.integrationLane as any)?.claimedAt, 'a replayed claim keeps the lane unchanged')
    await assert.rejects(service.updateTaskAsync({ id: waiting.id, actorAgentId: waiter.id, metadata: LANE_CLAIM }), /holds it/)

    await service.updateTaskAsync({ id: holder.id, status: 'done', actorAgentId: lead.id, metadata: receipt(holder.qaResultId) })
    const holderDone = await service.getTaskByIdAsync(holder.id)
    assert.equal(holderDone?.metadata?.integrationLane, undefined, 'done releases the lane')
    const next = await service.updateTaskAsync({ id: waiting.id, actorAgentId: waiter.id, metadata: LANE_CLAIM })
    assert.equal((next?.metadata?.integrationLane as any)?.holderAgentId, waiter.id)
    const rework = await service.updateTaskAsync({ id: waiting.id, status: 'in_progress', actorAgentId: waiter.id })
    assert.equal(rework?.metadata?.integrationLane, undefined, 'integration rework releases the lane')
    assert.equal(rework?.metadata?.acceptedCandidate, undefined, 'and needs a new QA acceptance')
  }))

  test(`${engine}: QA validates the review-approved candidate; a swapped evidence commit cannot inherit its PASS`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, qa, dev, lead, delivery, gitTaskInQa, receipt } = ctx
    // Finding d543b642 (reviewer probe): candidate C passes QA, then tested is requested with evidence B.
    const swapped = await gitTaskInQa(undefined, 'Swapped on the tested transition')
    await assert.rejects(
      service.updateTaskAsync({ id: swapped.id, status: 'tested', actorAgentId: qa.id, metadata: deliveryEvidence(delivery, delivery.base) }),
      /is not the review-approved candidate/
    )
    await assert.rejects(
      service.updateTaskAsync({ id: swapped.id, actorAgentId: qa.id, metadata: deliveryEvidence(delivery, delivery.base) }),
      /is not the review-approved candidate/,
      'a metadata-only swap during the QA round is refused too'
    )
    const row = await service.getTaskByIdAsync(swapped.id)
    assert.equal((row?.metadata?.evidence as any)?.commit, delivery.commit)
    assert.equal((row?.metadata?.reviewedCandidate as any)?.commit, delivery.commit, 'review approval froze the candidate')
    const tested = await service.updateTaskAsync({ id: swapped.id, status: 'tested', actorAgentId: qa.id })
    assert.equal((tested?.metadata?.acceptedCandidate as any)?.commit, delivery.commit)
    await service.updateTaskAsync({ id: swapped.id, actorAgentId: dev.id, metadata: LANE_CLAIM })
    const forged: any = receipt(swapped.qaResultId)
    forged.deliveryReceipt.candidate.commit = delivery.base
    await assert.rejects(service.updateTaskAsync({ id: swapped.id, status: 'done', actorAgentId: lead.id, metadata: forged }), /is not the QA-accepted candidate/)
    await assert.rejects(
      service.updateTaskAsync({ id: swapped.id, actorAgentId: qa.id, metadata: { reviewedCandidate: { commit: delivery.base } } }),
      /metadata\.reviewedCandidate is written by the runtime.*Remove it from metadata and retry task_update\(status: 'ready_for_qa'\)/
    )
  }))

  test(`${engine}: lead-recorded lane claims are held for the owner and still arbitrated`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, dev, integrator, qa, gitTaskInQa, receipt } = ctx
    // Finding e55237ac (reviewer probe): the lead claims on two tasks assigned to different devs.
    const first = await gitTaskInQa(dev, 'Lead claim one')
    const second = await gitTaskInQa(integrator, 'Lead claim two')
    for (const task of [first, second]) await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
    const held = await service.updateTaskAsync({ id: first.id, actorAgentId: lead.id, metadata: LANE_CLAIM })
    assert.equal((held?.metadata?.integrationLane as any)?.holderAgentId, dev.id, 'the lane is held for the task owner')
    assert.equal((held?.metadata?.integrationLane as any)?.claimedBy, lead.id)
    assert.equal(held?.metadata?.assignedAgentId, dev.id)
    await assert.rejects(service.updateTaskAsync({ id: second.id, actorAgentId: lead.id, metadata: LANE_CLAIM }), /integrates one task at a time/)
    await assert.rejects(service.updateTaskAsync({ id: second.id, actorAgentId: integrator.id, metadata: LANE_CLAIM }), /integrates one task at a time/)
    const concurrent = await Promise.allSettled([
      service.updateTaskAsync({ id: second.id, actorAgentId: lead.id, metadata: LANE_CLAIM }),
      service.updateTaskAsync({ id: second.id, actorAgentId: integrator.id, metadata: LANE_CLAIM })
    ])
    assert.ok(concurrent.every((claim) => claim.status === 'rejected'), 'neither lead nor worker claims while another task holds the lane')

    // Reassignment keeps the lane with the task; it never frees a second lane.
    await service.updateTaskAsync({ id: first.id, actorAgentId: lead.id, metadata: { assignedAgentId: integrator.id } })
    await assert.rejects(service.updateTaskAsync({ id: second.id, actorAgentId: integrator.id, metadata: LANE_CLAIM }), /integrates one task at a time/)
    await assert.rejects(service.updateTaskAsync({ id: first.id, actorAgentId: integrator.id, metadata: { deliveryReceipt: { integration: { state: 'released' } } } }), /only the lead releases/)
    const released = await service.updateTaskAsync({ id: first.id, actorAgentId: lead.id, metadata: { deliveryReceipt: { integration: { state: 'released' } } } })
    assert.equal(released?.metadata?.integrationLane, undefined, 'the lead releases a held lane explicitly')
    const next = await service.updateTaskAsync({ id: second.id, actorAgentId: lead.id, metadata: LANE_CLAIM })
    assert.equal((next?.metadata?.integrationLane as any)?.holderAgentId, integrator.id)
    await service.updateTaskAsync({ id: second.id, status: 'done', actorAgentId: lead.id, metadata: receipt(second.qaResultId) })
  }))

  test(`${engine}: a tested owner is woken, and an expired owner's pin is recovered and taken over`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, ws, listId, lead, integrator, qa, gitTaskInQa } = ctx
    // Finding 7f2d04f4 (reviewer probe): tested work wakes its owner and an expired owner is recovered.
    const owner = await ctx.register(['dev'])
    const task = await gitTaskInQa(owner, 'Owner expires while tested')
    await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
    await service.updateTaskAsync({ id: task.id, actorAgentId: owner.id, metadata: LANE_CLAIM })
    const graph = await service.getTaskGraphAsync(listId)
    assert.equal(agentHasConcreteAutomatedWakeWork(graph, owner.id, task.id), true, 'the owner has wakeable integration work')
    await service.unregisterAgentInstanceAsync(owner.id, 'test: owner expired')
    const recovered = (await service.getTaskByIdAsync(task.id))!
    assert.equal(recovered.status, 'tested')
    assert.notEqual(recovered.metadata?.assignedAgentId, owner.id, 'assignment recovery moves tested work off an expired owner')
    const agents = await service.listRegisteredAgentsAsync(ws)
    const pinnedToExpired = { ...recovered, metadata: { ...recovered.metadata, assignedAgentId: owner.id } }
    assert.equal(classifyStaleDirectAssignment({ task: pinnedToExpired, agents, bindings: [] })?.disposition, 'clear_pin', 'a pin that survives is cleared by the scheduler scan')
    // With no live owner left the task is unowned; the lead stands in for the scheduler's pin clear.
    await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { assignedAgentId: null } })
    const takenOver = await service.updateTaskAsync({ id: task.id, actorAgentId: integrator.id, metadata: LANE_CLAIM })
    assert.equal(takenOver?.metadata?.assignedAgentId, integrator.id, 'a live implementation agent takes over the held lane')
    assert.equal((takenOver?.metadata?.integrationLane as any)?.holderAgentId, integrator.id)
  }))

  test(`${engine}: only the lead closes tested work, with a delivery receipt and without QA SoD checks`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, dev, qa, testedWithLane, receipt } = ctx
    // The lead implemented this task, so QA's own close would be refused as self-QA.
    const task = await testedWithLane(lead, 'Lead-implemented delivery task')
    for (const actor of [qa, dev]) {
      await assert.rejects(
        service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: actor.id, metadata: receipt(task.qaResultId) }),
        /the lead owns the final done after serial integration/
      )
    }
    await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id }), /metadata\.deliveryReceipt is missing|push\.state must be 'verified'/)
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'tested')
    const done = await service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: receipt(task.qaResultId) })
    assert.equal(done?.status, 'done')
    await tick()
  }))

  test(`${engine}: the lead close refuses an unclaimed lane, another QA result, an unintegrated target or a foreign repository`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, qa, delivery, gitTaskInQa, testedWithLane, receipt } = ctx
    const unclaimed = await gitTaskInQa(undefined, 'Unclaimed lane')
    await service.updateTaskAsync({ id: unclaimed.id, status: 'tested', actorAgentId: qa.id })
    await assert.rejects(service.updateTaskAsync({ id: unclaimed.id, status: 'done', actorAgentId: lead.id, metadata: receipt(unclaimed.qaResultId) }), /lane was never claimed/)
    const task = await testedWithLane()
    await assert.rejects(
      service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: receipt(unclaimed.qaResultId) }),
      /is not the QA PASS that accepted this candidate/
    )
    await assert.rejects(
      service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: receipt(task.qaResultId, { targetCommit: delivery.base }) }),
      /is not the current refs\/heads\/main/
    )
    // evidence.repo can only select among workspace paths (finding 3132f98a).
    const foreign = createDeliveryRepo()
    try {
      await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { evidence: { branch: 'feat/delivery', commit: delivery.commit, repo: foreign.repo } } })
      await assert.rejects(
        service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: receipt(task.qaResultId) }),
        /the task has no workspace repository/
      )
    } finally {
      foreign.cleanup()
    }
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'tested')
  }))

  test(`${engine}: lead completion attention is recorded on tested and not again on the lead's done`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, ws, lead, dev, qa, gitTaskInQa, receipt, completionRecords } = ctx
    const task = await gitTaskInQa()
    assert.equal(await completionRecords(task.id), 0)
    await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
    assert.equal(await completionRecords(task.id), 1, 'QA PASS into tested is the completion the lead integrates')
    const testedFor = async (agentId: string) => {
      const response = await service.workspaceMyWork(ws, agentId, 10, { cursor: 'full' })
      assert.equal(response.ok, true, JSON.stringify(response))
      return response.ok ? response.channelAttention.filter((item) => item.eventTaskId === task.id && item.eventStatus) : []
    }
    // Completions belong to the workspace's current lead, who alone can acknowledge them; a lead-role
    // agent that has not claimed the workspace does not see them, and the record waits for the lead.
    assert.deepEqual(await testedFor(lead.id), [], 'an unclaimed lead role does not receive the completion')
    assert.equal(await completionRecords(task.id), 1, 'the completion stays recorded until the current lead sees it')
    await service.setWorkspaceLeadAsync({ workspaceId: ws, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    const pending = await testedFor(lead.id)
    assert.deepEqual(pending.map((item) => item.eventStatus), ['tested'], 'the current lead sees the tested completion')
    assert.ok(Number.isSafeInteger(pending[0]?.completionEventId), 'the completion carries the id the lead acknowledges it by')

    await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: LANE_CLAIM })
    await service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: receipt(task.qaResultId) })
    await tick()
    assert.equal(await completionRecords(task.id), 1, "the lead's own integration close is not a new completion")
  }))
}
