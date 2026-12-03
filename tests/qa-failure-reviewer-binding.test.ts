import test from 'node:test'
import assert from 'node:assert/strict'
import { applyDeliveryWrite } from '../src/core/delivery-guards.js'
import { normalizeStatusStageRoutingMetadata, readReviewStageSodAgentIds, violatesStageSeparationOfDuties, withQaFailureCorrectionMarker } from '../src/core/task-stage-routing.js'

// Pure boundary controls supplement the actual CRUD/dispatch cases in review-excludes-prior-qa.
test('each failed round uses its approved reviewer, while same-status writes preserve the failure snapshot', () => {
  const first = withQaFailureCorrectionMarker({
    lastReviewerAgentId: 'stale', reviewedCandidate: { approvedBy: 'reviewer-one' }
  }, 'qa_in_progress', 'qa_failed', 'qa-one')!
  const second = withQaFailureCorrectionMarker({
    ...first, reviewedCandidate: { approvedBy: 'reviewer-two' }
  }, 'qa_in_progress', 'qa_failed', 'qa-two')!
  assert.deepEqual(readReviewStageSodAgentIds(second), { qaAgentId: 'qa-two', failedReviewerAgentId: 'reviewer-two' })
  assert.equal(violatesStageSeparationOfDuties(second, 'review_in_progress', 'reviewer-two'), 'failed_review_rereview')
  assert.equal(violatesStageSeparationOfDuties(second, 'review_in_progress', 'reviewer-one'), null)
  const administrative = { ...second, reviewedCandidate: { approvedBy: 'unrelated' } }
  assert.equal(withQaFailureCorrectionMarker(administrative, 'qa_failed', 'qa_failed', 'admin'), administrative)
  assert.equal(readReviewStageSodAgentIds(administrative).failedReviewerAgentId, 'reviewer-two')
})

for (const [label, metadata, expected] of [
  ['missing approver uses substantive reviewer', { reviewedCandidate: {}, lastReviewerAgentId: 'last', routing: { lastReviewerAgentId: 'routing' } }, 'last'],
  ['missing reviewer uses routing history', { routing: { lastReviewerAgentId: 'routing' } }, 'routing'],
  ['missing all reviewers invents none', {}, undefined]
] as const) {
  test(label, () => {
    const marked = withQaFailureCorrectionMarker(metadata, 'qa_in_progress', 'qa_failed', 'qa')!
    assert.deepEqual(readReviewStageSodAgentIds(marked), { qaAgentId: 'qa', failedReviewerAgentId: expected })
  })
}

test('legacy correction is excluded, replaced on the next failure, and cleared on every completion path', () => {
  const legacy = { qaFailureCorrection: { qaAgentId: 'old-qa', reviewerAgentId: 'old-reviewer' } }
  assert.equal(violatesStageSeparationOfDuties(legacy, 'review_in_progress', 'old-reviewer'), 'failed_review_rereview')
  const refreshed = withQaFailureCorrectionMarker({ ...legacy, reviewedCandidate: { approvedBy: 'new-reviewer' } }, 'qa_in_progress', 'qa_failed', 'new-qa')!
  assert.equal(refreshed.qaFailureCorrection, undefined)
  assert.equal(readReviewStageSodAgentIds(refreshed).failedReviewerAgentId, 'new-reviewer')
  const partial = { qaFailureCorrection: { qaAgentId: 'qa' }, reviewedCandidate: { approvedBy: 'reviewer' } }
  assert.equal(readReviewStageSodAgentIds(partial).failedReviewerAgentId, 'reviewer')
  // An ordinary review without a failure marker must remain available to the prior reviewer.
  assert.equal(violatesStageSeparationOfDuties({ reviewedCandidate: { approvedBy: 'reviewer' } }, 'review_in_progress', 'reviewer'), null)
  for (const status of ['tested', 'done', 'cancelled'] as const) {
    const closed = withQaFailureCorrectionMarker({ ...legacy, routing: { qaFailureCorrection: { reviewerAgentId: 'current' } } }, 'qa_in_progress', status, 'qa')!
    assert.equal(closed.qaFailureCorrection, undefined)
    assert.equal((closed.routing as Record<string, unknown>).qaFailureCorrection, undefined)
    assert.equal(readReviewStageSodAgentIds(closed).failedReviewerAgentId, undefined)
  }
})

test('same-stage QA administrative drift preserves the sitting QA owner and the approved reviewer', () => {
  const metadata = {
    assignedAgentId: 'qa', requiredRoles: ['qa'], lastQaAgentId: 'qa',
    lastReviewerAgentId: 'reviewer', reviewedCandidate: { approvedBy: 'reviewer' },
    routing: { assignedAgentId: 'qa', requiredRoles: ['qa'] }
  }
  const normalized = normalizeStatusStageRoutingMetadata(metadata, 'qa_in_progress', 'qa_in_progress', 'lead', { assignedAgentId: 'other' })!
  assert.equal(normalized.assignedAgentId, 'qa')
  assert.equal(normalized.lastQaAgentId, 'qa')
  assert.equal(normalized.lastReviewerAgentId, 'reviewer')
  assert.equal(violatesStageSeparationOfDuties(normalized, 'qa_in_progress', 'reviewer'), 'reviewer_qa')
})

test('QA recovery preserves the actual approval, failed-round exclusion and QA eligibility', () => {
  const metadata = {
    completionPolicy: 'git', evidence: { branch: 'fix/recovery', commit: 'a'.repeat(40) },
    reviewedCandidate: { branch: 'fix/recovery', commit: 'a'.repeat(40), approvedBy: 'reviewer', approvedAt: 'original' },
    lastImplementerAgentId: 'dev', lastReviewerAgentId: 'reviewer', lastReviewerDisplayName: 'Actual Reviewer',
    lastQaAgentId: 'qa', requiredRoles: ['qa'],
    routing: { lastReviewerAgentId: 'reviewer', lastReviewerDisplayName: 'Actual Reviewer', qaFailureCorrection: { qaAgentId: 'qa', reviewerAgentId: 'reviewer' } }
  }
  for (const from of ['blocked', 'ready', 'ready_for_qa'] as const) {
    const routed = normalizeStatusStageRoutingMetadata(metadata, from, 'ready_for_qa', 'qa', undefined, 'QA Recovery Caller')!
    const recovered = applyDeliveryWrite({
      taskId: 'recovery', currentStatus: from, nextStatus: 'ready_for_qa',
      currentMetadata: metadata, nextMetadata: routed, explicitMetadata: undefined,
      actor: { id: 'qa', roles: ['qa', 'reviewer'], isLead: false }, facts: {}, now: 'later'
    }).metadata!
    assert.deepEqual(recovered.reviewedCandidate, metadata.reviewedCandidate)
    assert.equal(recovered.lastReviewerAgentId, 'reviewer')
    assert.equal(recovered.lastReviewerDisplayName, 'Actual Reviewer')
    assert.equal((recovered.routing as Record<string, unknown>).lastReviewerAgentId, 'reviewer')
    assert.equal((recovered.routing as Record<string, unknown>).lastReviewerDisplayName, 'Actual Reviewer')
    assert.deepEqual(readReviewStageSodAgentIds(recovered), { qaAgentId: 'qa', failedReviewerAgentId: 'reviewer' })
    assert.equal(recovered.assignedAgentId, 'qa')
    assert.equal(violatesStageSeparationOfDuties(recovered, 'qa_in_progress', 'qa'), null)
    assert.equal(violatesStageSeparationOfDuties(recovered, 'qa_in_progress', 'reviewer'), 'reviewer_qa')
  }
})

test('actual review approval replaces prior reviewer history and freezes the current candidate', () => {
  const evidence = { branch: 'fix/review', commit: 'b'.repeat(40) }
  const metadata = { evidence, lastReviewerAgentId: 'prior-reviewer', reviewedCandidate: { approvedBy: 'prior-reviewer' } }
  const routed = normalizeStatusStageRoutingMetadata(metadata, 'review_in_progress', 'ready_for_qa', 'new-reviewer', undefined, 'New Reviewer')!
  const approved = applyDeliveryWrite({
    taskId: 'approval', currentStatus: 'review_in_progress', nextStatus: 'ready_for_qa',
    currentMetadata: metadata, nextMetadata: routed, explicitMetadata: undefined,
    actor: { id: 'new-reviewer', roles: ['reviewer'], isLead: false }, facts: {}, now: 'approval-time'
  }).metadata!
  assert.equal(approved.lastReviewerAgentId, 'new-reviewer')
  assert.equal((approved.routing as Record<string, unknown>).lastReviewerAgentId, 'new-reviewer')
  assert.deepEqual(approved.reviewedCandidate, { ...evidence, approvedBy: 'new-reviewer', approvedAt: 'approval-time' })
  assert.equal(violatesStageSeparationOfDuties(approved, 'qa_in_progress', 'new-reviewer'), 'reviewer_qa')
})

test('QA recovery cannot replace or invent Git approval, while legacy non-Git recovery invents no reviewer', () => {
  const evidence = { branch: 'fix/recovery', commit: 'a'.repeat(40) }
  const metadata = { evidence, reviewedCandidate: { ...evidence, approvedBy: 'reviewer' } }
  const recover = (currentMetadata: Record<string, unknown>, nextMetadata = currentMetadata) => applyDeliveryWrite({
    taskId: 'frozen-recovery', currentStatus: 'blocked', nextStatus: 'ready_for_qa',
    currentMetadata, nextMetadata, explicitMetadata: undefined,
    actor: { id: 'qa', roles: ['qa', 'reviewer'], isLead: false }, facts: {}, now: 'later'
  }).metadata!
  assert.throws(() => recover(metadata, { ...metadata, evidence: { ...evidence, commit: 'b'.repeat(40) } }), /is not the review-approved candidate/)
  assert.throws(() => recover(metadata, { ...metadata, evidence: { ...evidence, branch: 'fix/other' } }), /is not the review-approved candidate/)
  assert.throws(() => recover({ evidence }), /review-approved candidate is incomplete/)
  const legacy = { completionPolicy: 'non_git', requiredRoles: ['qa'] }
  const routed = normalizeStatusStageRoutingMetadata(legacy, 'ready', 'ready_for_qa', 'qa', undefined)!
  const recovered = recover(legacy, routed)
  assert.equal(recovered.lastReviewerAgentId, undefined)
  assert.equal(recovered.reviewedCandidate, undefined)
})

test('QA acceptance refuses the approved reviewer despite stale history and preserves the frozen candidate guard', () => {
  const commit = 'a'.repeat(40)
  const metadata = {
    completionPolicy: 'git', evidence: { branch: 'fix/reviewer-binding', commit },
    reviewedCandidate: { branch: 'fix/reviewer-binding', commit, approvedBy: 'reviewer' },
    lastImplementerAgentId: 'dev', lastReviewerAgentId: 'stale'
  }
  const accept = (qaAgentId: string, nextMetadata = metadata) => applyDeliveryWrite({
    taskId: 'binding', currentStatus: 'qa_in_progress', nextStatus: 'tested',
    currentMetadata: metadata, explicitMetadata: undefined, nextMetadata,
    actor: { id: 'qa', roles: ['qa'], isLead: false },
    facts: { roundQaResult: { id: 'pass', agentId: qaAgentId, outcome: 'pass', candidateCommit: commit } },
    now: '2026-11-14T00:00:00.000Z'
  })
  assert.throws(() => accept('reviewer'), /implementer or reviewer; independent QA is required/)
  assert.throws(() => accept('qa', { ...metadata, evidence: { ...metadata.evidence, commit: 'b'.repeat(40) } }), /is not the review-approved candidate/)
  const accepted = accept('qa').metadata!
  assert.equal((accepted.acceptedCandidate as Record<string, unknown>).commit, commit)
  assert.equal((accepted.acceptedCandidate as Record<string, unknown>).qaAgentId, 'qa')
})
