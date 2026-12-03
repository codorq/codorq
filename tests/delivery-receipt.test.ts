import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliveryReceiptProblems } from '../src/core/delivery-receipt.js'
import { taskIntegrationPlan } from '../src/core/integration-plan.js'

const LEAD = 'lead-1'
const qaResultIsPass = (id: string) => id === 'qa-pass'

// A real repository: main has base -> candidate -> merge-follow-up, origin/main tracks main, and a
// side branch carries an unmerged commit and a cherry-pick of it onto main is absent.
function repoFixture() {
  const repo = mkdtempSync(join(tmpdir(), 'codorq-receipt-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  const commit = (message: string) => {
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  const base = commit('base')
  const candidate = commit('candidate')
  const target = commit('integration follow-up')
  git('update-ref', 'refs/remotes/origin/main', target)
  git('checkout', '-q', '-b', 'side', base)
  const unmerged = commit('unmerged candidate')
  git('checkout', '-q', 'main')
  return { repo, git, base, candidate, target, unmerged, cleanup: () => rmSync(repo, { recursive: true, force: true }) }
}

type Fixture = ReturnType<typeof repoFixture>

function metadata(f: Fixture, receipt: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    evidence: { branch: 'feat/x', commit: f.candidate },
    acceptedCandidate: { commit: f.candidate, branch: 'feat/x', qaResultId: 'qa-pass' },
    integrationLane: { holderAgentId: 'dev-1', candidateCommit: f.candidate },
    deliveryReceipt: {
      candidate: { commit: f.candidate, qaResultId: 'qa-pass' },
      integration: { targetRef: 'main', targetCommit: f.target, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: f.target },
      ci: { state: 'passed', runRefs: ['gh-run-1'], commit: f.target },
      cleanup: { state: 'no_worktree', reason: 'integrated in the lead worktree', approvedBy: LEAD },
      ...receipt
    },
    ...extra
  }
}

function problems(f: Fixture, meta: Record<string, unknown>, repo: { path: string | undefined } = { path: f.repo }) {
  return deliveryReceiptProblems({ metadata: meta, repoPath: repo.path, closingLeadId: LEAD, qaResultIsPass })
}

function withRepo(fn: (f: Fixture) => void) {
  const f = repoFixture()
  try {
    fn(f)
  } finally {
    f.cleanup()
  }
}

test('a complete receipt for an integrated, pushed and CI-verified candidate closes', () => withRepo((f) => {
  assert.deepEqual(problems(f, metadata(f)), [])
  assert.equal(f.git('rev-parse', 'HEAD'), f.target, 'the check never moves the repository')
}))

test('the inspector and Git close gate agree on abbreviated receipt commits', () => withRepo((f) => {
  const meta = metadata(f, {
    candidate: { commit: f.candidate.slice(0, 12), qaResultId: 'qa-pass' },
    integration: { targetRef: 'main', targetCommit: f.target.slice(0, 12), method: 'ancestor' },
    push: { state: 'verified', remote: 'origin', ref: 'main', oid: f.target.slice(0, 12) },
    ci: { state: 'passed', runRefs: ['gh-run-1'], commit: f.target.slice(0, 12) }
  })
  assert.deepEqual(problems(f, meta), [])
  const plan = taskIntegrationPlan({ status: 'tested', metadata: meta })
  assert.equal(plan?.nextStep, undefined)
  assert.ok(plan?.steps.every(step => step.state === 'recorded'))
}))

test('the close is bound to the runtime-accepted candidate, its QA PASS and the integration lane', () => withRepo((f) => {
  assert.deepEqual(problems(f, { evidence: { commit: f.candidate } }), ['metadata.deliveryReceipt is missing'])
  const noAcceptance = metadata(f)
  delete (noAcceptance as Record<string, unknown>).acceptedCandidate
  assert.ok(problems(f, noAcceptance).some((p) => p.startsWith('no accepted candidate')))
  const noLane = metadata(f)
  delete (noLane as Record<string, unknown>).integrationLane
  assert.ok(problems(f, noLane).includes('the serial integration lane was never claimed for this task'))
  const changedEvidence = metadata(f, {}, { evidence: { branch: 'feat/x', commit: f.unmerged } })
  assert.ok(problems(f, changedEvidence).some((p) => p.startsWith('evidence.commit changed after QA accepted')))
  const otherCandidate = metadata(f, { candidate: { commit: f.unmerged, qaResultId: 'qa-pass' } })
  assert.ok(problems(f, otherCandidate).includes('candidate.commit is not the QA-accepted candidate'))
  const olderPass = metadata(f, { candidate: { commit: f.candidate, qaResultId: 'qa-old-pass' } })
  assert.ok(problems(f, olderPass).some((p) => p.includes('is not the QA PASS that accepted this candidate')))
  const failed = metadata(f, { candidate: { commit: f.candidate, qaResultId: 'qa-fail' } }, { acceptedCandidate: { commit: f.candidate, qaResultId: 'qa-fail' } })
  assert.ok(problems(f, failed).some((p) => p.includes('is not a PASS result for this task')))
}))

test('the target ref is resolved in the repository: an unmerged candidate cannot close against itself', () => withRepo((f) => {
  // Finding 3132f98a: targetCommit = the candidate on a side branch while main never moved.
  const selfTarget = metadata(f, {
    candidate: { commit: f.unmerged, qaResultId: 'qa-pass' },
    integration: { targetRef: 'main', targetCommit: f.unmerged, method: 'ancestor' },
    push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: f.unmerged },
    ci: { state: 'passed', runRefs: ['gh-run-1'], commit: f.unmerged }
  }, { evidence: { branch: 'side', commit: f.unmerged }, acceptedCandidate: { commit: f.unmerged, qaResultId: 'qa-pass' } })
  assert.ok(problems(f, selfTarget).some((p) => p.startsWith('integration.targetCommit is not the current refs/heads/main')))
  const wrongRef = metadata(f, { integration: { targetRef: 'side', targetCommit: f.target, method: 'ancestor' } })
  assert.ok(problems(f, wrongRef).some((p) => p.includes('is not the approved target refs/heads/main')))
  const behind = metadata(f, { integration: { targetRef: 'main', targetCommit: f.base, method: 'ancestor' } })
  assert.ok(problems(f, behind).some((p) => p.includes('is not an ancestor')))
  assert.ok(problems(f, metadata(f), { path: undefined }).some((p) => p.startsWith('cannot verify integration: the task has no workspace repository')))
  const policyTarget = metadata(f, {
    integration: { targetRef: 'side', targetCommit: f.unmerged, method: 'ancestor' }
  }, { deliveryPolicy: { requires: [], targetRef: 'side' } })
  assert.ok(problems(f, policyTarget).some((p) => p.includes('is not an ancestor')), 'a lead-chosen target is still verified')
}))

test('a mapped cherry-pick needs the accepted candidate and the closing lead approval', () => withRepo((f) => {
  const mapped = (mapping: Record<string, unknown>) => metadata(f, {
    candidate: { commit: f.unmerged, qaResultId: 'qa-pass' },
    integration: { targetRef: 'main', targetCommit: f.target, method: 'mapped_cherry_pick', mapping }
  }, { evidence: { branch: 'side', commit: f.unmerged }, acceptedCandidate: { commit: f.unmerged, qaResultId: 'qa-pass' } })
  assert.deepEqual(problems(f, mapped({ candidateCommit: f.unmerged, integrationCommit: f.candidate, approvedBy: LEAD })), [])
  assert.ok(problems(f, mapped({ candidateCommit: f.unmerged, integrationCommit: f.candidate, approvedBy: 'not-a-lead' }))
    .includes('a mapped_cherry_pick integration must be approved (mapping.approvedBy) by the lead closing the task'))
  assert.ok(problems(f, mapped({ candidateCommit: f.base, integrationCommit: f.candidate, approvedBy: LEAD }))
    .includes('mapping.candidateCommit must be the QA-accepted candidate'))
  assert.ok(problems(f, mapped({ candidateCommit: f.unmerged, integrationCommit: f.unmerged, approvedBy: LEAD }))
    .some((p) => p.includes('is not an ancestor')))
}))

test('required push and CI cannot be skipped; deploy and package are enforced only when required', () => withRepo((f) => {
  // Finding 74da3fff: the default Git policy requires push and CI.
  const skipped = problems(f, metadata(f, { push: { state: 'not_required' }, ci: { state: 'not_required' } }))
  assert.ok(skipped.includes('push is required by the delivery policy and cannot be not_required'))
  assert.ok(skipped.includes('ci is required by the delivery policy and cannot be not_required'))
  const everything = metadata(f, { push: { state: 'not_required' }, ci: { state: 'not_required' } }, { deliveryPolicy: { requires: ['push', 'ci', 'deploy', 'package'] } })
  const missing = problems(f, everything)
  assert.ok(missing.includes("deploy must be { state: 'verified', target, commit }"))
  assert.ok(missing.includes("package must be { state: 'verified', version, digest }"))
  const local = metadata(f, { push: { state: 'not_required' }, ci: { state: 'not_required' } }, { deliveryPolicy: { requires: [] } })
  assert.deepEqual(problems(f, local), [], 'a lead policy without push or CI accepts not_required')
  const delivered = metadata(f, {
    deploy: { state: 'verified', target: 'staging', commit: f.target },
    package: { state: 'verified', version: '0.5.0', digest: 'sha256:abc' }
  }, { deliveryPolicy: { requires: ['push', 'ci', 'deploy', 'package'] } })
  assert.deepEqual(problems(f, delivered), [])
  assert.ok(problems(f, metadata(f, { ci: { state: 'passed', runRefs: ['gh-run-1'], commit: f.base } })).includes('ci.commit must be integration.targetCommit'))
  assert.ok(problems(f, metadata(f, { ci: { state: 'running' } })).includes("ci.state must be 'passed'"))
}))

test('a verified push is re-read from the local remote-tracking ref', () => withRepo((f) => {
  f.git('update-ref', 'refs/remotes/origin/main', f.candidate)
  assert.ok(problems(f, metadata(f)).some((p) => p.startsWith('cannot verify push: refs/remotes/origin/main')))
  assert.ok(problems(f, metadata(f, { push: { state: 'verified', remote: 'origin', ref: 'refs/heads/side', oid: f.target } })).includes('push.ref is not the approved target'))
  assert.ok(problems(f, metadata(f, { push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: f.base } })).includes('push.oid does not match integration.targetCommit'))
}))

test('cleanup must be retired for real or a lead-approved no_worktree', () => withRepo((f) => {
  assert.ok(problems(f, metadata(f, { cleanup: { state: 'retired', worktreePath: f.repo } })).some((p) => p.includes('still exists')))
  assert.deepEqual(problems(f, metadata(f, { cleanup: { state: 'retired', worktreePath: join(f.repo, 'gone') } })), [])
  assert.ok(problems(f, metadata(f, { cleanup: { state: 'no_worktree', reason: 'none' } }))
    .includes('a no_worktree cleanup must be approved (cleanup.approvedBy) by the lead closing the task'))
  assert.ok(problems(f, metadata(f, { cleanup: {} })).includes("cleanup.state must be 'retired', 'no_worktree' or 'retained'"))
}))

// Task 1ca6dc5d: reported integration evidence is checked without a repository; a receipt written
// before reported verification existed is still read and still needs its repository.
test('a reported receipt closes without a repository and still needs a QA-accepted candidate', () => withRepo((f) => {
  const verification = { mode: 'reported', reportedBy: 'ci:pipeline', reportedAt: '2026-11-27T12:00:00.000Z', refs: ['pr-42'], recordedBy: LEAD, recordedAt: '2026-11-27T12:01:00.000Z' }
  const reported = metadata(f, { integration: { targetRef: 'main', targetCommit: f.target, method: 'ancestor', verification } })
  const failingGit = () => { throw new Error('git must not run for a reported receipt') }
  assert.deepEqual(deliveryReceiptProblems({ metadata: reported, repoPath: undefined, closingLeadId: LEAD, qaResultIsPass, git: failingGit }), [])
  const unaccepted = { ...reported, acceptedCandidate: undefined }
  assert.ok(deliveryReceiptProblems({ metadata: unaccepted, repoPath: undefined, closingLeadId: LEAD, qaResultIsPass, git: failingGit })
    .includes('no accepted candidate: the task reached tested without a runtime-recorded QA PASS'))
  const unstamped = metadata(f, { integration: { targetRef: 'main', targetCommit: f.target, method: 'ancestor', verification: { ...verification, recordedBy: undefined } } })
  assert.ok(deliveryReceiptProblems({ metadata: unstamped, repoPath: undefined, closingLeadId: LEAD, qaResultIsPass, git: failingGit })
    .includes('integration.verification has no runtime recordedBy: write it through task_update'))
  assert.deepEqual(problems(f, metadata(f), { path: undefined }), ['cannot verify integration: the task has no workspace repository'])
}))
