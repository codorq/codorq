import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertDeliveryKeyWrites } from '../src/core/delivery-guards.js'
import { deliveryGateShapeProblems } from '../src/core/delivery-policy.js'
import { deliveryReceiptProblems, type GitRunner } from '../src/core/delivery-receipt.js'
import { assertRetainedCleanupWrite, retainedSourceProblems, type RetainedSourceContext } from '../src/core/retained-source.js'
import { taskIntegrationPlan } from '../src/core/integration-plan.js'
import { hasRecordedDeliveryProof } from '../src/core/task-metrics.js'
import { CROSS_OWNER_CUSTODY_MODE, SHARED_SOURCE_CUSTODY_MODE } from '../src/core/retention-attestation.js'

// All repositories and mutations are disposable fixture-local. No DB, runtime, process scan,
// shared Git metadata, inherited hook, provider directory or production source is touched.
function fixture(kind: 'standalone' | 'linked' | 'legacy' = 'standalone') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-retained-')))
  const repo = join(root, 'repo')
  const taskId = 'retained-task'
  const owner = 'source-owner'
  const branch = 'feat/source'
  const legacy = join(root, 'legacy')
  const source = kind === 'legacy' ? join(legacy, 'workspace', `${owner}-task`) : join(repo, '.worktrees', owner, taskId, 'source')
  const fixtureEnv = { ...process.env }
  // Inherited Git directory/object/config overrides must never redirect a disposable mutation.
  for (const key of Object.keys(fixtureEnv)) if (key.startsWith('GIT_')) delete fixtureEnv[key]
  Object.assign(fixtureEnv, { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', cwd, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: fixtureEnv
  }).trim()
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'accepted fixture candidate')
  const commit = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'update-ref', 'refs/remotes/origin/main', commit)
  mkdirSync(join(source, '..'), { recursive: true })
  if (kind === 'linked') git(repo, 'worktree', 'add', '-q', '-b', branch, source, commit)
  else { git(repo, 'clone', '-q', '--no-hardlinks', repo, source); git(source, 'checkout', '-q', '-b', branch, commit) }
  writeFileSync(join(source, 'keep.txt'), 'retention preserves even uncommitted consumers and output')
  const cleanup: Record<string, unknown> = { state: 'retained', worktreePath: source, sourceCommit: commit, sourceBranch: branch,
    reason: 'Another task still consumes this source', ownerAgentId: owner, nextAction: 'Retire after the consumer finishes and normal retirement checks pass', approvedBy: 'lead' }
  const metadata: Record<string, unknown> = {
    workspaceId: 'workspace', completionPolicy: 'git', lastImplementerAgentId: owner, worktreePath: source,
    evidence: { commit, branch, worktreePath: source }, acceptedCandidate: { commit, branch, qaResultId: 'qa-pass' }, integrationLane: { holderAgentId: owner },
    deliveryReceipt: { candidate: { commit, qaResultId: 'qa-pass' }, integration: { targetRef: 'main', targetCommit: commit, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'main', oid: commit }, ci: { state: 'passed', commit, runRefs: ['fixture-ci'] }, cleanup }
  }
  const workspace = { id: 'workspace', primaryPath: repo, leadAgentId: 'lead' }
  const context: RetainedSourceContext = { taskId, sourceMetadata: metadata, workspace, legacyBaseDir: legacy }
  const lead = { id: 'lead', workspaceId: 'workspace', status: 'active', roles: ['lead'] }
  const check = (next = metadata, actor = lead, ctx = context) => assertRetainedCleanupWrite({ ...ctx, currentStatus: 'tested', nextStatus: 'done', nextMetadata: next, actor })
  const close = (next = metadata, ctx = context) => deliveryReceiptProblems({ metadata: next, repoPath: repo, closingLeadId: 'lead', qaResultIsPass: id => id === 'qa-pass', retainedSource: ctx })
  return { root, repo, source, commit, branch, cleanup, metadata, context, lead, check, close, git, dispose: () => rmSync(root, { recursive: true, force: true }) }
}
function withFixture(fn: (f: ReturnType<typeof fixture>) => void, kind?: Parameters<typeof fixture>[0]) {
  const f = fixture(kind)
  try { fn(f) } finally { f.dispose() }
}
const receipt = (meta: Record<string, unknown>) => meta.deliveryReceipt as Record<string, Record<string, unknown>>

for (const kind of ['standalone', 'linked', 'legacy'] as const) test(`retained ${kind} source closes only cleanup, keeps the copy and all follow-up visible`, () => withFixture(f => {
  const before = f.git(f.source, 'status', '--porcelain')
  const calls: string[][] = []
  const git: GitRunner = (cwd, args) => { calls.push(args); return { status: 0, stdout: f.git(cwd, ...args) } }
  assert.deepEqual(retainedSourceProblems(f.cleanup, f.context, git), [])
  assert.ok(calls.every(args => ['rev-parse', 'symbolic-ref'].includes(args[0])), 'identity checks have no mutation or consumer-scan commands')
  const beforeApproval = structuredClone(f.metadata)
  delete receipt(beforeApproval).cleanup
  assertRetainedCleanupWrite({ ...f.context, sourceMetadata: beforeApproval, currentStatus: 'tested', nextStatus: 'tested', nextMetadata: f.metadata, actor: f.lead })
  f.check()
  assertRetainedCleanupWrite({ ...f.context, currentStatus: 'done', nextStatus: 'done', nextMetadata: f.metadata, actor: f.lead })
  assert.deepEqual(f.close(), [])
  assert.equal(readFileSync(join(f.source, 'keep.txt'), 'utf8'), 'retention preserves even uncommitted consumers and output')
  assert.equal(f.git(f.source, 'status', '--porcelain'), before)
  assert.equal(hasRecordedDeliveryProof({ id: f.context.taskId, status: 'done', metadata: f.metadata }), true)
  const plan = taskIntegrationPlan({ status: 'done', metadata: f.metadata })!
  assert.equal(plan.retainedSource?.worktreePath, f.source)
  assert.equal(plan.retainedSource?.nextAction, f.cleanup.nextAction)
  assert.equal(plan.steps.find(step => step.id === 'cleanup')?.state, 'recorded')
}, kind))

test('retention approval requires the current active lead, not a supplied approvedBy or another lead role', () => withFixture(f => {
  for (const actor of [{ ...f.lead, id: 'worker', roles: ['dev'] }, { ...f.lead, id: 'former-lead' },
    { ...f.lead, status: 'inactive' }, { ...f.lead, workspaceId: 'foreign' }]) assert.throws(() => f.check(f.metadata, actor), /current verified workspace lead/)
  const wrongApproval = structuredClone(f.metadata)
  receipt(wrongApproval).cleanup.approvedBy = 'former-lead'
  assert.throws(() => f.check(wrongApproval), /current closing lead|current workspace lead/)
  const notApproved = structuredClone(f.metadata)
  delete receipt(notApproved).cleanup
  assert.throws(() => assertRetainedCleanupWrite({ ...f.context, sourceMetadata: notApproved, currentStatus: 'in_progress', nextStatus: 'in_progress', nextMetadata: f.metadata, actor: f.lead }), /only after QA/)
}))

test('every retained field is mandatory and the follow-up cannot be erased by a receipt replacement', () => withFixture(f => {
  for (const key of ['worktreePath', 'reason', 'ownerAgentId', 'nextAction', 'sourceCommit', 'sourceBranch', 'approvedBy']) {
    const next = structuredClone(f.metadata)
    delete receipt(next).cleanup[key]
    assert.ok(f.close(next).length > 0, key)
    assert.throws(() => f.check(next), /retained cleanup/, key)
  }
  const next = structuredClone(f.metadata)
  delete next.deliveryReceipt
  assert.throws(() => f.check(next), /follow-up remains/)
  receipt(f.metadata).cleanup.state = 'no_worktree'
  const retained = structuredClone(f.metadata)
  receipt(retained).cleanup = { ...f.cleanup, state: 'retained' }
  assert.throws(() => f.check(retained, { ...f.lead, id: 'worker', roles: ['dev'] }), /current verified workspace lead/)
}))

test('missing, ambiguous, unrelated, aliased and caller-replaced paths refuse retention', () => withFixture(f => {
  for (const mutate of [
    (m: Record<string, unknown>) => { delete (m.evidence as Record<string, unknown>).worktreePath },
    (m: Record<string, unknown>) => { (m.evidence as Record<string, unknown>).worktree = f.repo },
    (m: Record<string, unknown>) => { m.lastImplementerAgentId = 'different-owner' }
  ]) { const stored = structuredClone(f.metadata); mutate(stored); assert.ok(retainedSourceProblems(f.cleanup, { ...f.context, sourceMetadata: stored }).length > 0) }
  const replaced = structuredClone(f.metadata)
  replaced.worktreePath = f.repo
  ;(replaced.evidence as Record<string, unknown>).worktreePath = f.repo
  receipt(replaced).cleanup.worktreePath = f.repo
  assert.throws(() => f.check(replaced), /cannot replace the original/)
  const alias = join(f.root, 'alias')
  symlinkSync(f.source, alias)
  assert.ok(retainedSourceProblems({ ...f.cleanup, worktreePath: alias }, f.context).some(p => p.includes('real directory')))
  const unrelated = { ...f.cleanup, worktreePath: f.repo }
  assert.ok(retainedSourceProblems(unrelated, f.context).length > 0)
  const forged = structuredClone(f.metadata)
  forged.worktreePath = f.repo
  ;(forged.evidence as Record<string, unknown>).worktreePath = f.repo
  assert.ok(retainedSourceProblems(unrelated, { ...f.context, sourceMetadata: forged }).some(p => /outside|shared workspace/.test(p)))
  rmSync(f.source, { recursive: true, force: true }) // fixture-local missing-source control
  assert.ok(f.close().some(p => p.includes('cannot verify the present retained source')))
}))

test('source identity and original candidate, QA, main, CI and separate delivery gates remain mandatory', () => withFixture(f => {
  assert.ok(retainedSourceProblems(f.cleanup, f.context, () => ({ status: 1, stdout: '' })).some(p => p.includes('cannot verify')))
  assert.ok(retainedSourceProblems(f.cleanup, { ...f.context, workspace: { ...f.context.workspace!, leadAgentId: 'successor-lead' } }).some(p => p.includes('current workspace lead')))
  const missingContext = deliveryReceiptProblems({ metadata: f.metadata, repoPath: f.repo, closingLeadId: 'lead', qaResultIsPass: () => true })
  assert.ok(missingContext.some(p => p.includes('trusted original')))
  for (const mutate of [
    (m: Record<string, unknown>) => { receipt(m).cleanup.sourceCommit = 'a'.repeat(40) },
    (m: Record<string, unknown>) => { receipt(m).cleanup.sourceBranch = 'other' },
    (m: Record<string, unknown>) => { receipt(m).candidate.commit = 'a'.repeat(40) },
    (m: Record<string, unknown>) => { receipt(m).candidate.qaResultId = 'old-pass' },
    (m: Record<string, unknown>) => { (m.evidence as Record<string, unknown>).commit = 'a'.repeat(40) },
    (m: Record<string, unknown>) => { delete m.acceptedCandidate },
    (m: Record<string, unknown>) => { delete m.integrationLane },
    (m: Record<string, unknown>) => { receipt(m).ci.state = 'running' },
    (m: Record<string, unknown>) => { receipt(m).ci.commit = 'a'.repeat(40) },
    (m: Record<string, unknown>) => { receipt(m).push.state = 'not_required' },
    (m: Record<string, unknown>) => { m.deliveryPolicy = { requires: ['push', 'ci', 'deploy', 'package'] } }
  ]) { const next = structuredClone(f.metadata); mutate(next); assert.ok(f.close(next).length > 0) }
  assert.ok(f.close({ ...f.metadata, deliveryReceipt: { ...receipt(f.metadata), cleanup: { state: 'retired', worktreePath: f.source } } }).some(p => p.includes('still exists')))
  assert.deepEqual(deliveryGateShapeProblems('cleanup', { state: 'no_worktree', reason: 'none', approvedBy: 'lead' }, '', undefined, 'lead'), [])
  assert.ok(deliveryGateShapeProblems('cleanup', { state: 'no_worktree', reason: 'none', approvedBy: 'other' }, '', undefined, 'lead').length)
  f.git(f.source, 'checkout', '-q', '--detach', f.commit)
  assert.ok(f.close().some(p => p.includes('cannot verify the present retained source')))
  f.git(f.repo, 'commit', '-q', '--allow-empty', '-m', 'new canonical main')
  assert.ok(f.close().some(p => p.includes('not the current refs/heads/main')))
  assert.ok(existsSync(f.source), 'none of these refusals removes source')
}))

test('creation cannot preapprove retention, even for an operator or lead caller', () => {
  for (const actor of [null, { id: 'lead', roles: ['lead'], isLead: true }]) assert.throws(() => assertDeliveryKeyWrites({
    taskId: 'fixture-task', currentMetadata: undefined, explicitMetadata: { deliveryReceipt: { cleanup: { state: 'retained' } } }, actor, actorlessIsOperator: true
  }), /existing tested task, not on creation/)
})

// Task 6d2ac582: an original standalone clone recorded only in its source evidence (no redundant
// top-level worktreePath) closes as retained under the current lead, without touching the copy.
// Evidence-only retention also needs the transport-bound lead (review finding 855ef672).
const verifiedCheck = (f: ReturnType<typeof fixture>, next = f.metadata, verifiedActorAgentId: string | undefined = 'lead') =>
  assertRetainedCleanupWrite({ ...f.context, currentStatus: 'tested', nextStatus: 'done', nextMetadata: next, actor: f.lead, verifiedActorAgentId })

test('a standalone clone recorded only in its source evidence closes as retained without mutation', () => withFixture(f => {
  delete f.metadata.worktreePath
  const before = f.git(f.source, 'status', '--porcelain')
  const calls: string[][] = []
  const git: GitRunner = (cwd, args) => { calls.push(args); return { status: 0, stdout: f.git(cwd, ...args) } }
  assert.deepEqual(retainedSourceProblems(f.cleanup, f.context, git), [])
  assert.ok(calls.every(args => ['rev-parse', 'symbolic-ref'].includes(args[0])), 'identity checks only')
  assert.throws(() => f.check(), /transport-bound lead/, 'a named lead without the bound transport is refused')
  assert.throws(() => verifiedCheck(f, f.metadata, 'worker'), /transport-bound lead/, 'another bound agent is refused')
  verifiedCheck(f)
  assert.deepEqual(f.close(), [])
  assert.equal(readFileSync(join(f.source, 'keep.txt'), 'utf8'), 'retention preserves even uncommitted consumers and output')
  assert.equal(f.git(f.source, 'status', '--porcelain'), before)
  assert.equal(existsSync(f.source), true)

  // The evidence may name the clone relative to the workspace root, as task evidence usually does.
  const relative = structuredClone(f.metadata)
  const evidence = relative.evidence as Record<string, unknown>
  delete evidence.worktreePath
  evidence.worktree = f.source.slice(f.repo.length + 1)
  assert.deepEqual(retainedSourceProblems(f.cleanup, { ...f.context, sourceMetadata: relative }), [])
}))

test('without the top-level path, linked worktrees, shared custody and contradictory or substituted paths are refused', () => {
  withFixture(f => {
    delete f.metadata.worktreePath
    assert.ok(retainedSourceProblems(f.cleanup, f.context).some(p => p.includes('only the original standalone clone')), 'linked worktree')
  }, 'linked')
  withFixture(f => {
    delete f.metadata.worktreePath
    const evidence = f.metadata.evidence as Record<string, unknown>
    const other = join(f.repo, '.worktrees', 'source-owner', 'retained-task', 'other')
    f.git(f.repo, 'clone', '-q', '--no-hardlinks', f.repo, other)
    f.git(other, 'checkout', '-q', '-b', f.branch, f.commit)

    const contradictory = structuredClone(f.metadata)
    ;(contradictory.evidence as Record<string, unknown>).worktree = other
    assert.ok(retainedSourceProblems(f.cleanup, { ...f.context, sourceMetadata: contradictory }).some(p => p.includes('does not match')), 'two evidence paths disagree')

    assert.ok(retainedSourceProblems({ ...f.cleanup, worktreePath: other }, f.context).some(p => p.includes('does not match')), 'cleanup names another clone of the same commit')

    const added = structuredClone(f.metadata)
    added.worktreePath = f.source
    assert.throws(() => verifiedCheck(f, added), /cannot replace the original/, 'the close write cannot add a top-level path')
    const moved = structuredClone(f.metadata)
    ;(moved.evidence as Record<string, unknown>).worktreePath = other
    assert.throws(() => verifiedCheck(f, moved), /cannot replace the original/, 'the close write cannot change the evidence path')

    const shared = { ...f.cleanup, custodyMode: SHARED_SOURCE_CUSTODY_MODE }
    assert.ok(retainedSourceProblems(shared, f.context).length > 0, 'shared custody keeps requiring the durable path')

    const otherOwner = structuredClone(f.metadata)
    otherOwner.lastImplementerAgentId = 'different-owner'
    assert.ok(retainedSourceProblems(f.cleanup, { ...f.context, sourceMetadata: otherOwner }).length > 0, 'owner mismatch')
    const otherCandidate = structuredClone(f.metadata)
    ;(otherCandidate.acceptedCandidate as Record<string, unknown>).commit = '0'.repeat(40)
    assert.ok(retainedSourceProblems(f.cleanup, { ...f.context, sourceMetadata: otherCandidate }).some(p => p.includes('QA-accepted source')), 'candidate mismatch')
    assert.equal(evidence.worktreePath, f.source)
  })
})

test('retained source accepts rework contributor custody when historical implementerAgentId differs, while preserving legacy single-owner records and SoD', () => {
  withFixture(f => {
    const historicalAuthor = 'historical-author-a'
    const reworkMetadata = {
      ...structuredClone(f.metadata),
      implementerAgentId: historicalAuthor,
      lastImplementerAgentId: 'source-owner',
      sourceSodActors: { implementers: [historicalAuthor, 'source-owner'], reviewers: ['prior-reviewer'] }
    }
    const ctx: RetainedSourceContext = { ...f.context, sourceMetadata: reworkMetadata }
    assert.deepEqual(retainedSourceProblems(f.cleanup, ctx), [])
    assert.doesNotThrow(() => f.check(reworkMetadata, f.lead, ctx))
    assert.deepEqual(f.close(reworkMetadata, ctx), [])

    // Refuses historical owner claiming custody, unproven paths, wrong commit/branch, or missing proof.
    assert.ok(retainedSourceProblems({ ...f.cleanup, ownerAgentId: historicalAuthor }, ctx).some(p => p.includes('recorded source owner')))
    assert.ok(retainedSourceProblems({ ...f.cleanup, worktreePath: f.repo }, ctx).length > 0)
    assert.ok(retainedSourceProblems({ ...f.cleanup, sourceCommit: 'b'.repeat(40) }, ctx).some(p => p.includes('QA-accepted source commit')))

    // Legacy single-owner record with only implementerAgentId continues to work cleanly.
    const legacySingleOwner = structuredClone(f.metadata)
    delete legacySingleOwner.lastImplementerAgentId
    legacySingleOwner.implementerAgentId = 'source-owner'
    const legacyCtx: RetainedSourceContext = { ...f.context, sourceMetadata: legacySingleOwner }
    assert.deepEqual(retainedSourceProblems(f.cleanup, legacyCtx), [])
    assert.doesNotThrow(() => f.check(legacySingleOwner, f.lead, legacyCtx))
  })
})

test('retained source rejects stale review-stage attribution and conflicting nested routing hints while keeping A custody', () => {
  withFixture(f => {
    const staleReviewB = 'stale-review-actor-b'
    const staleReviewMetadata = {
      ...structuredClone(f.metadata),
      implementerAgentId: 'source-owner',
      lastImplementerAgentId: staleReviewB,
      routing: { implementationAssignedAgentId: staleReviewB }
    }
    const staleCtx: RetainedSourceContext = { ...f.context, sourceMetadata: staleReviewMetadata }
    assert.deepEqual(retainedSourceProblems(f.cleanup, staleCtx), [])
    assert.doesNotThrow(() => f.check(staleReviewMetadata, f.lead, staleCtx))
    assert.deepEqual(f.close(staleReviewMetadata, staleCtx), [])
    assert.ok(retainedSourceProblems({ ...f.cleanup, ownerAgentId: staleReviewB }, staleCtx).some(p => p.includes('recorded source owner')))
    assert.ok(retainedSourceProblems({ ...f.cleanup, worktreePath: f.repo }, staleCtx).length > 0)

    const conflictingRoutingMetadata = structuredClone(f.metadata)
    delete conflictingRoutingMetadata.lastImplementerAgentId
    conflictingRoutingMetadata.implementerAgentId = 'source-owner'
    conflictingRoutingMetadata.routing = { lastImplementerAgentId: staleReviewB }
    const routingCtx: RetainedSourceContext = { ...f.context, sourceMetadata: conflictingRoutingMetadata }
    assert.deepEqual(retainedSourceProblems(f.cleanup, routingCtx), [])
    assert.doesNotThrow(() => f.check(conflictingRoutingMetadata, f.lead, routingCtx))
    assert.ok(retainedSourceProblems({ ...f.cleanup, ownerAgentId: staleReviewB }, routingCtx).some(p => p.includes('recorded source owner')))
    assert.ok(retainedSourceProblems({ ...f.cleanup, worktreePath: f.repo }, routingCtx).length > 0)

    // Unbound manifest-only verification, wrong-commit verification, and candidate-less transition naming B still keep A custody.
    for (const unboundMeta of [
      {
        ...staleReviewMetadata,
        openFindingVerification: { implementerAgentId: staleReviewB, manifestSha256: 'b'.repeat(64), findingGeneration: '1' }
      },
      {
        ...staleReviewMetadata,
        openFindingVerification: { implementerAgentId: staleReviewB, commit: 'c'.repeat(40), findingGeneration: '1' }
      },
      {
        ...staleReviewMetadata,
        execution: { lastTransition: { from: 'in_progress', to: 'ready_for_review', actorAgentId: staleReviewB } }
      }
    ]) {
      const unboundCtx: RetainedSourceContext = { ...f.context, sourceMetadata: unboundMeta }
      assert.deepEqual(retainedSourceProblems(f.cleanup, unboundCtx), [])
      assert.doesNotThrow(() => f.check(unboundMeta, f.lead, unboundCtx))
      assert.ok(retainedSourceProblems({ ...f.cleanup, ownerAgentId: staleReviewB }, unboundCtx).some(p => p.includes('recorded source owner')))
    }

    // Inconsistent commit-bound proof (B verified accepted commit while evidence is in A's tree) refuses both A and B.
    const inconsistentMeta = {
      ...staleReviewMetadata,
      openFindingVerification: { implementerAgentId: staleReviewB, commit: f.commit, findingGeneration: '1' }
    }
    assert.ok(retainedSourceProblems(f.cleanup, { ...f.context, sourceMetadata: inconsistentMeta }).some(p => p.includes('recorded source owner')))
    assert.ok(retainedSourceProblems({ ...f.cleanup, ownerAgentId: staleReviewB }, { ...f.context, sourceMetadata: inconsistentMeta }).length > 0)

    // Conflicting evidence.worktreePath vs evidence.worktree in both field orders refuses.
    const otherDir = join(f.root, 'other-evidence')
    mkdirSync(otherDir, { recursive: true })
    for (const [wp, wt] of [[f.source, otherDir], [otherDir, f.source]] as const) {
      const divMeta = structuredClone(f.metadata)
      ;(divMeta.evidence as Record<string, unknown>).worktreePath = wp
      ;(divMeta.evidence as Record<string, unknown>).worktree = wt
      assert.ok(retainedSourceProblems(f.cleanup, { ...f.context, sourceMetadata: divMeta }).some(p => p.includes('recorded source owner')))
    }

    // Overlapping legacy prefixes fail closed when contested between A and B.
  })
  withFixture(f => {
    const contestedMeta = {
      ...structuredClone(f.metadata),
      implementerAgentId: 'source',
      lastImplementerAgentId: 'source-owner'
    }
    const contestedCtx: RetainedSourceContext = { ...f.context, sourceMetadata: contestedMeta }
    for (const claimOwner of ['source', 'source-owner']) {
      assert.ok(retainedSourceProblems({ ...f.cleanup, ownerAgentId: claimOwner }, contestedCtx)
        .some(p => p.includes('recorded source owner')))
    }
  }, 'legacy')
})

// Task 7b65793f: two production layouts keep their original sources without moving HEAD.
// 1. A clean standalone clone now checked out to another task's recorded, accepted branch while
//    this task's accepted branch still points exactly at its commit.
// 2. A linked worktree registered in an owner-laid-out standalone clone (not the workspace repo).
function coResidentFixture(f: ReturnType<typeof fixture>) {
  delete f.metadata.worktreePath
  const otherBranch = 'feat/other'
  f.git(f.source, 'checkout', '-q', '-b', otherBranch, f.commit)
  f.git(f.source, 'add', '-A')
  f.git(f.source, 'commit', '-q', '-m', 'other accepted task')
  const otherCommit = f.git(f.source, 'rev-parse', 'HEAD')
  const other = { taskId: 'other-task', commit: otherCommit, branch: otherBranch,
    evidence: { commit: otherCommit, branch: otherBranch, worktree: f.source.slice(f.repo.length + 1) } }
  const context: RetainedSourceContext = { ...f.context, coResidentSources: [other] }
  return { other, otherBranch, otherCommit, context }
}

test('a clean standalone clone holding another accepted task at HEAD retains the accepted branch without moving HEAD', () => withFixture(f => {
  const { context, otherBranch, otherCommit } = coResidentFixture(f)
  assert.deepEqual(retainedSourceProblems(f.cleanup, context), [])
  assertRetainedCleanupWrite({ ...context, currentStatus: 'tested', nextStatus: 'done', nextMetadata: f.metadata, actor: f.lead, verifiedActorAgentId: 'lead' })
  assert.deepEqual(f.close(f.metadata, context), [])
  assert.equal(f.git(f.source, 'symbolic-ref', 'HEAD'), `refs/heads/${otherBranch}`)
  assert.equal(f.git(f.source, 'rev-parse', 'HEAD'), otherCommit)
  assert.equal(f.git(f.source, 'rev-parse', `refs/heads/${f.branch}`), f.commit)
}))

test('co-resident retention refuses unrecorded, mismatched, dirty, moved and self-referencing claims', () => {
  const refused = (f: ReturnType<typeof fixture>, ctx: RetainedSourceContext, label: string) =>
    assert.ok(retainedSourceProblems(f.cleanup, ctx).some(p => p.includes('accepted source identity') || p.includes('cannot verify')), label)
  withFixture(f => {
    const { context, other } = coResidentFixture(f)
    refused(f, { ...context, coResidentSources: undefined }, 'no recorded co-resident task')
    refused(f, { ...context, coResidentSources: [{ ...other, taskId: f.context.taskId }] }, 'the task itself is not another task')
    refused(f, { ...context, coResidentSources: [{ ...other, commit: f.commit }] }, 'HEAD is not the other accepted commit')
    refused(f, { ...context, coResidentSources: [{ ...other, branch: 'feat/unrelated' }] }, 'unrelated checked-out branch')
    const elsewhere = join(f.repo, '.worktrees', 'source-owner', 'retained-task', 'elsewhere')
    mkdirSync(elsewhere)
    refused(f, { ...context, coResidentSources: [{ ...other, evidence: { ...other.evidence, worktree: elsewhere } }] }, 'other task recorded at another path')
    writeFileSync(join(f.source, 'stray.txt'), 'untracked')
    refused(f, context, 'dirty tree')
  })
  withFixture(f => {
    const { context } = coResidentFixture(f)
    f.git(f.source, 'update-ref', `refs/heads/${f.branch}`, f.git(f.source, 'rev-parse', 'HEAD'))
    refused(f, context, 'accepted branch ref moved')
  })
  withFixture(f => {
    const { context } = coResidentFixture(f)
    f.git(f.source, 'checkout', '-q', '--detach')
    refused(f, context, 'detached HEAD')
    assert.ok(retainedSourceProblems({ ...f.cleanup, custodyMode: SHARED_SOURCE_CUSTODY_MODE }, context).length > 0, 'shared custody unchanged')
  })
  withFixture(f => {
    // A linked worktree whose HEAD serves another task does not qualify.
    delete f.metadata.worktreePath
    f.git(f.source, 'checkout', '-q', '-b', 'feat/other', f.commit)
    f.git(f.source, 'add', '-A')
    f.git(f.source, 'commit', '-q', '-m', 'other')
    const head = f.git(f.source, 'rev-parse', 'HEAD')
    const ctx = { ...f.context, coResidentSources: [{ taskId: 'other-task', commit: head, branch: 'feat/other', evidence: { commit: head, branch: 'feat/other', worktreePath: f.source } }] }
    assert.ok(retainedSourceProblems(f.cleanup, ctx).length > 0)
  }, 'linked')
})

function ownerCloneLinkedFixture(f: ReturnType<typeof fixture>, hostOwner = 'source-owner') {
  delete f.metadata.worktreePath
  const host = join(f.repo, '.worktrees', hostOwner, 'host-clone')
  mkdirSync(join(host, '..'), { recursive: true })
  f.git(f.repo, 'clone', '-q', '--no-hardlinks', f.repo, host)
  const linked = join(f.repo, '.worktrees', 'source-owner', 'linked-source')
  f.git(host, 'worktree', 'add', '-q', '-b', f.branch, linked, f.commit)
  ;(f.metadata.evidence as Record<string, unknown>).worktreePath = linked
  const cleanup = { ...f.cleanup, worktreePath: linked }
  receipt(f.metadata).cleanup = cleanup
  return { host, linked, cleanup, gitDir: join(host, '.git', 'worktrees', 'linked-source') }
}

test('a linked worktree registered in an owner standalone clone retains without moving HEAD', () => withFixture(f => {
  const { linked, cleanup } = ownerCloneLinkedFixture(f)
  assert.deepEqual(retainedSourceProblems(cleanup, f.context), [])
  verifiedCheck(f)
  assert.deepEqual(f.close(), [])
  assert.equal(f.git(linked, 'rev-parse', 'HEAD'), f.commit)
  assert.equal(f.git(linked, 'status', '--porcelain'), '')
}))

test('owner-clone linked worktrees refuse cross-owner hosts, broken or symlinked registration and moved refs', () => {
  const refused = (problems: string[], label: string) => assert.ok(problems.some(p => p.includes('only the original standalone clone') || p.includes('accepted source identity')), label)
  withFixture(f => {
    const { cleanup } = ownerCloneLinkedFixture(f, 'other-owner')
    refused(retainedSourceProblems(cleanup, f.context), 'host clone owned by another agent')
  })
  withFixture(f => {
    const { cleanup, gitDir } = ownerCloneLinkedFixture(f)
    writeFileSync(join(gitDir, 'gitdir'), join(f.root, 'elsewhere', '.git') + '\n')
    mkdirSync(join(f.root, 'elsewhere'))
    writeFileSync(join(f.root, 'elsewhere', '.git'), 'gitdir: ' + gitDir + '\n')
    refused(retainedSourceProblems(cleanup, f.context), 'registration does not point back to the worktree')
  })
  withFixture(f => {
    const { cleanup, linked, gitDir } = ownerCloneLinkedFixture(f)
    const alias = join(f.root, 'gitdir-alias')
    symlinkSync(gitDir, alias)
    writeFileSync(join(linked, '.git'), 'gitdir: ' + alias + '\n')
    refused(retainedSourceProblems(cleanup, f.context), 'symlinked git directory pointer')
  })
  withFixture(f => {
    // Finding 7dbcb66d: a backlink whose content still matches must itself be a regular file.
    const { cleanup, gitDir } = ownerCloneLinkedFixture(f)
    const backlinkCopy = join(f.root, 'gitdir-copy')
    writeFileSync(backlinkCopy, readFileSync(join(gitDir, 'gitdir'), 'utf8'))
    rmSync(join(gitDir, 'gitdir')) // fixture-local: replace the registration file with a symlink to an identical copy
    symlinkSync(backlinkCopy, join(gitDir, 'gitdir'))
    refused(retainedSourceProblems(cleanup, f.context), 'symlinked reciprocal gitdir backlink')
  })
  withFixture(f => {
    const { cleanup, linked } = ownerCloneLinkedFixture(f)
    f.git(linked, 'commit', '-q', '--allow-empty', '-m', 'moved')
    refused(retainedSourceProblems(cleanup, f.context), 'accepted branch moved')
  })
  withFixture(f => {
    const { cleanup, host } = ownerCloneLinkedFixture(f)
    const otherOwner = structuredClone(f.metadata)
    otherOwner.lastImplementerAgentId = 'different-owner'
    assert.ok(retainedSourceProblems({ ...cleanup, ownerAgentId: 'different-owner' }, { ...f.context, sourceMetadata: otherOwner }).length > 0, 'cross-owner claim')
    assert.ok(retainedSourceProblems({ ...cleanup, worktreePath: host }, f.context).length > 0, 'host clone itself is not the recorded source')
  })
})

test('cross-owner physical custodian retention preserves original identities and refuses default, unbound, fabricated, symlinked, or wrong-owner cases (165bc1d0)', () => withFixture(f => {
  const custodian = 'physical-custodian'
  const custodianClone = join(f.repo, '.worktrees', custodian, f.context.taskId, 'source')
  mkdirSync(join(custodianClone, '..'), { recursive: true })
  f.git(f.repo, 'clone', '-q', '--no-hardlinks', f.repo, custodianClone)
  f.git(custodianClone, 'checkout', '-q', '-b', f.branch, f.commit)

  const artifactRel = '.evidence/custodian/ARTIFACT.md'
  const artifactAbs = join(f.repo, artifactRel)
  mkdirSync(join(artifactAbs, '..'), { recursive: true })
  writeFileSync(artifactAbs, 'Verified physical custodian evidence\n')
  const artifactSha = createHash('sha256').update(readFileSync(artifactAbs)).digest('hex')

  const originalMeta = structuredClone(f.metadata)
  originalMeta.worktreePath = undefined
  originalMeta.evidence = { commit: f.commit, branch: f.branch, worktreePath: custodianClone }
  originalMeta.openFindingVerification = { commit: f.commit, implementerAgentId: 'source-owner', findingGeneration: '1', submittedAt: '2026-12-08T00:00:00.000Z' }
  const ctx: RetainedSourceContext = { ...f.context, sourceMetadata: originalMeta }

  // 1. Default mismatch without cross-owner attestation still fails.
  const defaultMismatch = { ...f.cleanup, worktreePath: custodianClone }
  assert.ok(retainedSourceProblems(defaultMismatch, ctx).some(p => p.includes('outside the recorded source owner')), 'default mismatch stays rejected')

  // 2. Explicit cross-owner custodian retention passes with verified lead & disk-checked artifact.
  const crossCleanup = {
    state: 'retained',
    custodyMode: CROSS_OWNER_CUSTODY_MODE,
    worktreePath: custodianClone,
    sourceCommit: f.commit,
    sourceBranch: f.branch,
    ownerAgentId: custodian,
    originalOwnerAgentId: 'source-owner',
    approvedBy: 'lead',
    reason: 'Physical clone lives under custodian layout while original implementer stays source-owner',
    nextAction: 'Retire after closeout',
    custodianEvidence: {
      basis: 'independent_physical_custody',
      artifacts: [{ path: artifactRel, sha256: artifactSha }],
      recordedAt: '2026-12-08T08:00:00.000Z'
    }
  }
  assert.deepEqual(retainedSourceProblems(crossCleanup, ctx), [])

  const nextMeta = structuredClone(originalMeta) as any
  nextMeta.deliveryReceipt.cleanup = crossCleanup
  // Unbound lead (missing verifiedActorAgentId) is refused.
  assert.throws(
    () => assertRetainedCleanupWrite({ ...ctx, currentStatus: 'tested', nextStatus: 'tested', nextMetadata: nextMeta, actor: f.lead }),
    /transport-bound lead/
  )
  // Ordinary non-lead caller is refused.
  assert.throws(
    () => assertRetainedCleanupWrite({
      ...ctx, currentStatus: 'tested', nextStatus: 'tested', nextMetadata: nextMeta,
      actor: { id: custodian, workspaceId: 'workspace', status: 'active', roles: ['dev'] }, verifiedActorAgentId: custodian
    }),
    /current verified workspace lead/
  )
  // Verified transport-bound lead succeeds while preserving original implementer/acceptedCandidate/evidence.
  assertRetainedCleanupWrite({
    ...ctx, currentStatus: 'tested', nextStatus: 'tested', nextMetadata: nextMeta,
    actor: f.lead, verifiedActorAgentId: f.lead.id
  })
  assert.equal(nextMeta.lastImplementerAgentId, 'source-owner')
  assert.equal((nextMeta.acceptedCandidate as any).qaResultId, 'qa-pass')

  // 3. Fabricated digest, missing/symlinked/out-of-scope artifact, wrong originalOwner, and same-owner misuse fail.
  assert.ok(retainedSourceProblems({
    ...crossCleanup,
    custodianEvidence: { ...crossCleanup.custodianEvidence, artifacts: [{ path: artifactRel, sha256: '0'.repeat(64) }] }
  }, ctx).some(p => p.includes('mismatched sha256')))

  const outsideFile = join(f.root, 'outside.txt')
  writeFileSync(outsideFile, 'outside')
  const outsideSha = createHash('sha256').update('outside').digest('hex')
  assert.ok(retainedSourceProblems({
    ...crossCleanup,
    custodianEvidence: { ...crossCleanup.custodianEvidence, artifacts: [{ path: outsideFile, sha256: outsideSha }] }
  }, ctx).some(p => p.includes('out-of-scope')))

  const symlinkArtifact = join(f.repo, '.evidence/custodian/link.md')
  symlinkSync(artifactAbs, symlinkArtifact)
  assert.ok(retainedSourceProblems({
    ...crossCleanup,
    custodianEvidence: { ...crossCleanup.custodianEvidence, artifacts: [{ path: '.evidence/custodian/link.md', sha256: artifactSha }] }
  }, ctx).some(p => p.includes('symlinked')))

  assert.ok(retainedSourceProblems({ ...crossCleanup, originalOwnerAgentId: 'wrong-owner' }, ctx).some(p => p.includes('originalOwnerAgentId')))
  assert.ok(retainedSourceProblems({ ...crossCleanup, ownerAgentId: 'source-owner' }, ctx).some(p => p.includes('differing physical custodian')))

  // Missing artifact file fails.
  assert.ok(retainedSourceProblems({
    ...crossCleanup,
    custodianEvidence: { ...crossCleanup.custodianEvidence, artifacts: [{ path: '.evidence/custodian/MISSING.md', sha256: artifactSha }] }
  }, ctx).some(p => p.includes('missing, symlinked, out-of-scope')))

  // Closing done in the same write as recording cross-owner custody is refused; downgrading custodyMode is refused.
  assert.throws(
    () => assertRetainedCleanupWrite({
      ...ctx, currentStatus: 'tested', nextStatus: 'done', nextMetadata: nextMeta,
      actor: f.lead, verifiedActorAgentId: f.lead.id
    }),
    /while tested before closure/
  )
  const downgradedMeta = structuredClone(nextMeta)
  delete downgradedMeta.deliveryReceipt.cleanup.custodyMode
  assert.throws(
    () => assertRetainedCleanupWrite({
      ...ctx, sourceMetadata: nextMeta, currentStatus: 'tested', nextStatus: 'tested', nextMetadata: downgradedMeta,
      actor: f.lead, verifiedActorAgentId: f.lead.id
    }),
    /cannot downgrade an attested cross-owner/
  )
}))
