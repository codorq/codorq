process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { reportedIntegrationImplementerIds } from '../src/core/delivery-receipt.js'
import { withSetup, type Ctx } from './support/delivery-completion-fixture.js'

// Task d7dd7a10, review finding 3f192989. After rework, the agent whose commit-bound finding
// verification produced the QA-accepted revision implemented it too, so neither reported
// delivery receipts nor reported sourceIntegration may name that agent as the observer.

const PR = 'https://git.example.invalid/rework/pull/7'
const report = (reportedBy: string) => ({ mode: 'reported', reportedBy, reportedAt: '2026-11-30T09:00:00.000Z', refs: [PR] })

// Runtime-owned rework markers cannot be written through task_update, so the test records them as
// the finding workflow would: the original author stays implementerAgentId, the rework agent
// becomes lastImplementerAgentId and holds a finding verification bound to a commit.
function recordRework(ctx: Ctx, taskId: string, patch: (metadata: Record<string, any>) => Record<string, unknown>) {
  const sqlite = ctx.db.getAdapter().requireSqlite()
  const row = sqlite.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(taskId) as { metadata_json: string }
  const metadata = JSON.parse(row.metadata_json)
  sqlite.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...metadata, ...patch(metadata) }), taskId)
}

const verifiedRework = (original: string, rework: string, commit: string) => (metadata: Record<string, any>) => ({
  implementerAgentId: original,
  lastImplementerAgentId: rework,
  openFindingVerification: { findingVersions: { f1: '1' }, findingGeneration: '1', commit, implementerAgentId: rework, submittedAt: metadata.updatedAt ?? '2026-11-30T08:00:00.000Z' }
})

function receipt(ctx: Ctx, qaResultId: string, reportedBy: string) {
  const target = ctx.delivery.commit
  return {
    deliveryReceipt: {
      candidate: { commit: target, qaResultId },
      integration: { targetRef: 'main', targetCommit: target, method: 'ancestor', verification: report(reportedBy) },
      push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: target },
      ci: { state: 'passed', runRefs: [PR], commit: target },
      cleanup: { state: 'no_worktree', reason: 'integrated by the external pipeline', approvedBy: ctx.lead.id }
    }
  }
}

test('the attestation exclusion names the original and only a commit-bound rework implementer', () => {
  const commit = 'a'.repeat(40)
  const base = { implementerAgentId: 'original', lastImplementerAgentId: 'rework', acceptedCandidate: { commit, branch: 'b' } }
  const bound = { findingGeneration: '1', implementerAgentId: 'rework' }
  assert.deepEqual(reportedIntegrationImplementerIds({ ...base, openFindingVerification: { ...bound, commit } }), ['original', 'rework'])
  assert.deepEqual(reportedIntegrationImplementerIds({ ...base, openFindingVerification: { ...bound, commit: commit.toUpperCase() } }), ['original', 'rework'], 'commit case does not matter')
  // Controls: a verification of another revision, a manifest-only verification, no accepted
  // candidate and a stale lastImplementerAgentId alone never make an agent an implementer.
  assert.deepEqual(reportedIntegrationImplementerIds({ ...base, openFindingVerification: { ...bound, commit: 'b'.repeat(40) } }), ['original'])
  assert.deepEqual(reportedIntegrationImplementerIds({ ...base, openFindingVerification: { ...bound, manifestSha256: 'c'.repeat(64) } }), ['original'])
  assert.deepEqual(reportedIntegrationImplementerIds({ ...base, acceptedCandidate: undefined, openFindingVerification: { ...bound, commit } }), ['original'])
  assert.deepEqual(reportedIntegrationImplementerIds(base), ['original'])
  // Unchanged legacy fallbacks when there is no explicit original implementer.
  assert.deepEqual(reportedIntegrationImplementerIds({ lastImplementerAgentId: 'solo' }), ['solo'])
  assert.deepEqual(reportedIntegrationImplementerIds({ routing: { implementationAssignedAgentId: 'assigned' } }), ['assigned'])
  assert.deepEqual(reportedIntegrationImplementerIds({}), [])
})

for (const engine of ['sqlite'] as const) {
  test(`${engine}: a reported receipt refuses the verified rework implementer and accepts an independent observer`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, dev, integrator, reviewer } = ctx
    const task = await ctx.testedWithLane()
    recordRework(ctx, task.id, verifiedRework(dev.id, integrator.id, ctx.delivery.commit))
    const close = (reportedBy: string) => service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: receipt(ctx, task.qaResultId, reportedBy) })

    await assert.rejects(close(dev.id), new RegExp(`reportedBy ${dev.id} implemented this task and cannot attest its own integration`))
    await assert.rejects(close(integrator.id), new RegExp(`reportedBy ${integrator.id} implemented this task and cannot attest its own integration`))
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'tested', 'refused closes changed nothing')

    // A previous independent actor (the reviewer) is a legitimate observer; the lead-only close and gates still apply.
    await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: integrator.id, metadata: receipt(ctx, task.qaResultId, reviewer.id) }),
      /the lead owns the final done/)
    const done = await close(reviewer.id)
    assert.equal(done?.status, 'done')
    assert.equal((done?.metadata?.deliveryReceipt as any).integration.verification.reportedBy, reviewer.id)
  }))

  test(`${engine}: a stale rework verification of another revision does not block the agent as observer`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, dev, integrator } = ctx
    const task = await ctx.testedWithLane()
    recordRework(ctx, task.id, verifiedRework(dev.id, integrator.id, ctx.delivery.base))
    const done = await service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: receipt(ctx, task.qaResultId, integrator.id) })
    assert.equal(done?.status, 'done', 'a verification of an unrelated revision is not evidence of implementing the accepted one')
  }))

  test(`${engine}: reported sourceIntegration refuses the verified rework implementer and accepts an independent observer`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, qa, dev, integrator, reviewer, delivery } = ctx
    const task = await ctx.gitTaskInQa()
    await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
    recordRework(ctx, task.id, verifiedRework(dev.id, integrator.id, delivery.commit))
    const write = (reportedBy: string, actor = lead.id) => service.updateTaskAsync({ id: task.id, actorAgentId: actor, metadata: {
      sourceIntegration: { targetRef: 'main', targetCommit: delivery.commit, method: 'ancestor', verification: report(reportedBy) }
    } })

    await assert.rejects(write(dev.id), /cannot attest its own integration/)
    await assert.rejects(write(integrator.id), new RegExp(`verification\\.reportedBy ${integrator.id} implemented this task`))
    await assert.rejects(write(reviewer.id, integrator.id), /is recorded only by the lead/)
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.sourceIntegration, undefined, 'refused writes recorded nothing')

    const recorded = await write(reviewer.id)
    const stamp = recorded?.metadata?.sourceIntegration as any
    assert.equal(stamp.verification.reportedBy, reviewer.id)
    assert.equal(stamp.verification.recordedBy, lead.id, 'the runtime still stamps the recorder')
  }))
}
