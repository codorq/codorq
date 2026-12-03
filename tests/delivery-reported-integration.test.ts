process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reportedEvidenceText, taskIntegrationPlan } from '../src/core/integration-plan.js'
import { LANE_CLAIM } from './support/delivery-receipt-fixture.js'
import { defaultGitRunner } from '../src/core/delivery-receipt.js'
import { withSetup, type Ctx } from './support/delivery-completion-fixture.js'

// Task 1ca6dc5d: a lead closes independently tested work from reported integration evidence (a
// merged PR, a pipeline run) with no workspace repository and no Git process. Here the
// developer who implemented the task can neither close it nor attest its integration.

const PR = 'https://git.example.invalid/orb2/pull/42'
const PIPELINE = 'pipeline:orb2/1234'

// Points the workspace at a plain non-Git directory, deletes the repository and puts a recording `git` first on PATH, so any Git spawn
// during the close is observable instead of silently failing.
async function withoutRepository(ctx: Ctx, fn: (gitCalls: () => string[]) => Promise<void>) {
  // A workspace always has a path; here it is a plain directory, never a Git repository.
  const plain = mkdtempSync(join(tmpdir(), 'codorq-no-repo-'))
  await ctx.service.upsertWorkspaceAsync({ id: ctx.ws, title: ctx.ws, paths: [plain] })
  assert.deepEqual((await ctx.service.getWorkspaceByIdAsync(ctx.ws))?.paths, [plain], 'the workspace no longer names the repository')
  assert.equal(existsSync(join(plain, '.git')), false)
  ctx.delivery.cleanup()
  const bin = mkdtempSync(join(tmpdir(), 'codorq-no-git-'))
  const marker = join(bin, 'calls.log')
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${marker}'\nexit 128\n`)
  chmodSync(join(bin, 'git'), 0o755)
  const path = process.env.PATH
  process.env.PATH = bin
  try {
    await fn(() => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [])
  } finally {
    process.env.PATH = path
    rmSync(bin, { recursive: true, force: true })
    rmSync(plain, { recursive: true, force: true })
  }
}

function reportedReceipt(ctx: Ctx, qaResultId: string, overrides: { integration?: Record<string, unknown>; verification?: Record<string, unknown>; extra?: Record<string, unknown> } = {}) {
  const target = ctx.delivery.commit
  return {
    deliveryReceipt: {
      candidate: { commit: ctx.delivery.commit, qaResultId },
      integration: {
        targetRef: 'main', targetCommit: target, method: 'ancestor',
        verification: { mode: 'reported', reportedBy: 'ci:orb2-pipeline', reportedAt: '2026-11-27T12:00:00.000Z', refs: [PR, PIPELINE], ...overrides.verification },
        ...overrides.integration
      },
      push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: target },
      ci: { state: 'passed', runRefs: [PIPELINE], commit: target },
      cleanup: { state: 'no_worktree', reason: 'integrated by the external pipeline', approvedBy: ctx.lead.id },
      ...overrides.extra
    }
  }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: the lead closes a tested leaf from reported evidence with no repository or Git process`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, dev } = ctx
    const task = await ctx.testedWithLane()
    await withoutRepository(ctx, async (gitCalls) => {
      // The lane holder records the report; a forged runtime stamp is replaced by the real writer.
      await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: reportedReceipt(ctx, task.qaResultId, { verification: { recordedBy: 'forged', recordedAt: 'forged' } }) })
      const recorded = await service.getTaskByIdAsync(task.id)
      const verification = (recorded?.metadata?.deliveryReceipt as any).integration.verification
      assert.equal(verification.recordedBy, dev.id)
      assert.ok(Number.isFinite(Date.parse(verification.recordedAt)))

      const plan = taskIntegrationPlan({ status: 'tested', metadata: recorded?.metadata })
      assert.equal(plan?.receiptReported?.reportedBy, 'ci:orb2-pipeline')
      assert.deepEqual(plan?.receiptReported?.refs, [PR, PIPELINE])
      assert.equal(plan?.sourceIntegrationReported, undefined)

      // Resending the unchanged report (receipts replace wholesale) keeps the original stamp.
      const done = await service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: reportedReceipt(ctx, task.qaResultId) })
      assert.equal(done?.status, 'done')
      const closed = (done?.metadata?.deliveryReceipt as any).integration.verification
      assert.equal(closed.recordedBy, dev.id, 'an unchanged report keeps who recorded it')
      assert.equal(closed.recordedAt, verification.recordedAt)
      assert.equal((done?.metadata?.acceptedCandidate as any)?.qaResultId, task.qaResultId, 'prior QA evidence is kept, not replayed')
      assert.deepEqual(gitCalls(), [], 'no Git process ran')
      defaultGitRunner(tmpdir(), ['--version'])
      assert.deepEqual(gitCalls(), ['-C ' + tmpdir() + ' --version'], 'the probe records a Git spawn when one happens')
    })
  }))

  test(`${engine}: reported closes refuse precisely and leave the tested task unchanged`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, dev, delivery } = ctx
    const task = await ctx.testedWithLane()
    await withoutRepository(ctx, async (gitCalls) => {
      const close = (actor: { id: string }, metadata: Record<string, unknown>) => service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: actor.id, metadata })
      await assert.rejects(close(dev, reportedReceipt(ctx, task.qaResultId)), /cannot close tested task .*the lead owns the final done/)
      await assert.rejects(close(lead, reportedReceipt(ctx, task.qaResultId, { verification: { reportedBy: dev.id } })), /implemented this task and cannot attest its own integration/)
      await assert.rejects(close(lead, reportedReceipt(ctx, task.qaResultId, { verification: { refs: [] } })), /refs must name at least one PR, merge or pipeline reference/)
      await assert.rejects(close(lead, reportedReceipt(ctx, task.qaResultId, { verification: { reportedAt: 'yesterday' } })), /reportedAt must be an ISO timestamp/)
      await assert.rejects(close(lead, reportedReceipt(ctx, task.qaResultId, { verification: { mode: 'trusted' } })), /verification\.mode must be 'reported'/)
      const short = delivery.commit.slice(0, 12)
      await assert.rejects(close(lead, reportedReceipt(ctx, task.qaResultId, { integration: { targetCommit: short }, extra: {
        push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: short }, ci: { state: 'passed', runRefs: [PIPELINE], commit: short }
      } })), /needs a full integration\.targetCommit object ID/)
      const drifted: any = reportedReceipt(ctx, task.qaResultId)
      drifted.deliveryReceipt.candidate.commit = delivery.base
      await assert.rejects(close(lead, drifted), /candidate\.commit is not the QA-accepted candidate/)
      await assert.rejects(close(lead, reportedReceipt(ctx, 'other-qa')), /is not the QA PASS that accepted this candidate/)
      await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { deliveryPolicy: { requires: ['ci', 'deploy'] } } })
      await assert.rejects(close(lead, reportedReceipt(ctx, task.qaResultId)), /deploy must be \{ state: 'verified', target, commit \}/)
      assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'tested', 'every refused close changed nothing')

      // The remapped external result: the pipeline cherry-picked the accepted candidate.
      const mapped = 'ab'.repeat(20)
      const remapped = await close(lead, reportedReceipt(ctx, task.qaResultId, {
        integration: { targetCommit: mapped, method: 'mapped_cherry_pick', mapping: { candidateCommit: delivery.commit, integrationCommit: mapped, approvedBy: lead.id } },
        extra: { push: { state: 'not_required' }, ci: { state: 'passed', runRefs: [PIPELINE], commit: mapped }, deploy: { state: 'verified', target: 'orb2-prod', commit: mapped } }
      }))
      assert.equal(remapped?.status, 'done')
      assert.equal((remapped?.metadata?.deliveryReceipt as any).integration.verification.recordedBy, lead.id)
      assert.deepEqual(gitCalls(), [], 'no Git process ran')
    })
  }))

  test(`${engine}: the lead records reported source integration without a repository`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, qa, dev, delivery, gitTaskInQa } = ctx
    const task = await gitTaskInQa()
    await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
    await withoutRepository(ctx, async (gitCalls) => {
      const verification = { mode: 'reported', reportedBy: lead.id, reportedAt: '2026-11-27T12:00:00.000Z', refs: [PR] }
      const integration = { targetRef: 'main', targetCommit: delivery.commit, method: 'ancestor', verification }
      // Without a reported verification the legacy path still needs a repository, which is absent.
      await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { sourceIntegration: { ...integration, verification: undefined } } }),
        /sourceIntegration cannot be verified: commit .* is not available/)
      const legacyCalls = gitCalls().length
      await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { sourceIntegration: { ...integration, verification: { ...verification, reportedBy: dev.id } } } }),
        /cannot attest its own integration/)
      await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { sourceIntegration: { ...integration, targetCommit: delivery.commit.slice(0, 10) } } }),
        /reported targetCommit must be a full object ID/)
      const recorded = await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { sourceIntegration: integration } })
      const stamp = recorded?.metadata?.sourceIntegration as any
      assert.equal(stamp.verifiedBy, lead.id)
      assert.equal(stamp.integratedCommit, delivery.commit)
      assert.deepEqual({ ...stamp.verification, recordedAt: undefined }, { ...verification, recordedBy: lead.id, recordedAt: undefined })
      const plan = taskIntegrationPlan({ status: 'tested', metadata: recorded?.metadata })
      assert.equal(plan?.verifiedTargetCommit, delivery.commit)
      assert.equal(plan?.sourceIntegrationReported?.reportedBy, lead.id)
      assert.equal(plan?.receiptReported, undefined)

      // Both records reported (the repository-free flow): each keeps its own provenance, so the
      // source inclusion is never presented as repository-verified (finding 4f7cb32b).
      await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: LANE_CLAIM })
      await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: reportedReceipt(ctx, task.qaResultId) })
      const both = taskIntegrationPlan({ status: 'tested', metadata: (await service.getTaskByIdAsync(task.id))?.metadata })
      assert.equal(both?.verifiedTargetCommit, delivery.commit)
      assert.equal(both?.sourceIntegrationReported?.reportedBy, lead.id)
      assert.deepEqual(both?.sourceIntegrationReported?.refs, [PR])
      assert.equal(both?.receiptReported?.reportedBy, 'ci:orb2-pipeline')
      assert.equal(both?.receiptReported?.recordedBy, dev.id)
      assert.match(reportedEvidenceText(both!.sourceIntegrationReported!), /^Reported by .* recorded by .*Not re-checked against a repository\.$/)
      assert.deepEqual(gitCalls().slice(legacyCalls), [], 'no Git process ran for any reported write')
    })
  }))
}
