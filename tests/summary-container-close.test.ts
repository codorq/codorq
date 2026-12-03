process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { deliveryEvidence } from './support/delivery-receipt-fixture.js'
import { withSetup } from './support/delivery-completion-fixture.js'
import { isSummaryContainerClose } from '../src/core/task-actor-guards.js'

// Task 143aa713: a coordination container (summary task) that passes review and QA reaches tested
// without a leaf acceptance snapshot, because delivery-guards records acceptedCandidate only for
// leaves. The lead's tested -> done close then demanded that missing leaf receipt. The container is
// closed against its own facts (stored summary flag, QA PASS, lead actor); Git leaves keep theirs.

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: the lead closes a tested coordination container that passed QA`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, qa, delivery, taskInQa } = ctx
    const container = await taskInQa({ completionPolicy: 'git', isSummaryTask: true, ...deliveryEvidence(delivery) }, undefined, 'CI coordination')
    const tested = await service.updateTaskAsync({ id: container.id, status: 'tested', actorAgentId: qa.id })
    assert.equal(tested?.status, 'tested')
    assert.equal(tested?.metadata?.acceptedCandidate, undefined, 'a container carries no leaf acceptance snapshot')
    assert.ok(tested?.metadata?.reviewedCandidate, 'review still stamps the reviewed candidate, as on the live container')

    await assert.rejects(service.updateTaskAsync({ id: container.id, status: 'done', actorAgentId: qa.id }), /the lead owns the final done/)
    const done = await service.updateTaskAsync({ id: container.id, status: 'done', actorAgentId: lead.id })
    assert.equal(done?.status, 'done')
    assert.equal(done?.metadata?.acceptedCandidate, undefined, 'closing forges no leaf receipt')
    assert.equal(done?.metadata?.deliveryReceipt, undefined)
  }))

  test(`${engine}: a container without a recorded QA PASS cannot be closed`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, qa, taskInQa } = ctx
    const container = await taskInQa({ completionPolicy: 'git', isSummaryTask: true }, undefined, 'Unverified container', null)
    await service.updateTaskAsync({ id: container.id, status: 'tested', actorAgentId: qa.id })
    await assert.rejects(service.updateTaskAsync({ id: container.id, status: 'done', actorAgentId: lead.id }), /no QA result is recorded in the current QA round of this coordination task/)
  }))

  test(`${engine}: an older-round PASS does not close a container whose current round has no result`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, dev, reviewer, qa, taskInQa } = ctx
    const container = await taskInQa({ completionPolicy: 'git', isSummaryTask: true }, undefined, 'Reworked container')
    await service.updateTaskAsync({ id: container.id, status: 'tested', actorAgentId: qa.id })
    // A correction round: back to implementation, review and QA, with no new QA result yet.
    await service.updateTaskAsync({ id: container.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: container.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: container.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: container.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: container.id, status: 'qa_in_progress', actorAgentId: qa.id })
    await service.updateTaskAsync({ id: container.id, status: 'tested', actorAgentId: qa.id })
    await assert.rejects(service.updateTaskAsync({ id: container.id, status: 'done', actorAgentId: lead.id }),
      /no QA result is recorded in the current QA round/)
  }))

  test(`${engine}: a later FAIL in the round supersedes an earlier PASS`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, ws, lead, qa, taskInQa } = ctx
    const container = await taskInQa({ completionPolicy: 'git', isSummaryTask: true }, undefined, 'Failed container')
    await new Promise((resolve) => setTimeout(resolve, 5))
    await service.addQaResultAsync({ workspaceId: ws, taskId: container.id, agentId: qa.id, outcome: 'fail', executedChecks: ['regression'], failingChecks: ['regression'] })
    await service.updateTaskAsync({ id: container.id, status: 'tested', actorAgentId: qa.id })
    await assert.rejects(service.updateTaskAsync({ id: container.id, status: 'done', actorAgentId: lead.id }),
      /current QA round of this coordination task ended fail, not PASS/)
  }))

  test(`${engine}: relabelling a Git leaf as a summary in the closing write still needs the leaf receipt`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, testedWithLane } = ctx
    const leaf = await testedWithLane()
    await assert.rejects(
      service.updateTaskAsync({ id: leaf.id, status: 'done', actorAgentId: lead.id, metadata: { isSummaryTask: true } }),
      /without a valid delivery receipt/)
    assert.equal((await service.getTaskByIdAsync(leaf.id))?.status, 'tested', 'the refused close changed nothing')
  }))
}

test('only a stored summary flag without a leaf acceptance snapshot takes the container path', () => {
  assert.equal(isSummaryContainerClose({ isSummaryTask: true }), true)
  assert.equal(isSummaryContainerClose({ summaryTask: true }), true)
  assert.equal(isSummaryContainerClose(undefined), false, 'a caller without stored metadata keeps the leaf rule')
  assert.equal(isSummaryContainerClose({ completionPolicy: 'git' }), false)
  assert.equal(isSummaryContainerClose({ isSummaryTask: true, acceptedCandidate: { commit: 'abc' } }), false, 'a task QA accepted as a leaf keeps its receipt rule')
  assert.equal(isSummaryContainerClose({ isSummaryTask: true, reviewedCandidate: { commit: 'abc' } }), true, 'review stamps containers too')
})
