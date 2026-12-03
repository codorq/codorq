import test from 'node:test'
import assert from 'node:assert/strict'
import { TASK_STATUSES } from '../src/tasks/status.js'
import { translateLegacyStatus, type WorkflowPhase } from '../src/tasks/workflow-compatibility.js'
import { buildWorkflowMigrationDryRun, WorkflowMigrationSnapshotSchema } from '../src/tasks/workflow-migration-dry-run.js'

test('the centralized translator covers all 13 legacy statuses using the five development phases', () => {
  const evidence = {
    reviewFindingIds: ['finding-1'], reviewOutcome: 'changes_required' as const,
    qaResultIds: ['qa-1'], qaOutcome: 'failed' as const, deliveryTaskId: 'delivery-1'
  }
  const expected: Record<typeof TASK_STATUSES[number], WorkflowPhase | null> = {
    draft: null, ready: 'ready', in_progress: 'in_progress', blocked: 'review',
    ready_for_review: 'review', review_in_progress: 'review', changes_required: 'in_progress',
    ready_for_qa: 'testing', qa_in_progress: 'testing', qa_failed: 'in_progress',
    tested: 'done', done: 'done', cancelled: null
  }
  assert.equal(TASK_STATUSES.length, 13)
  for (const status of TASK_STATUSES) {
    const result = translateLegacyStatus(status, {
      blockedPhase: status === 'blocked' ? 'review' : undefined,
      outcomeEvidence: status === 'tested'
        ? { qaResultIds: ['qa-pass-1'], qaOutcome: 'passed', candidateId: 'candidate-1', deliveryTaskId: 'delivery-1' }
        : evidence
    })
    assert.equal(result.phase, expected[status], status)
    assert.equal(result.ambiguity, null, status)
  }
})

test('claims, waits, outcomes and delivery stay separate and are never inferred from status', () => {
  const blocked = translateLegacyStatus('blocked', { blockedReason: 'unclear old reason' })
  assert.equal(blocked.phase, null)
  assert.deepEqual(blocked.wait, { reason: 'legacy_unclassified', rawReason: 'unclear old reason' })
  assert.equal(blocked.ambiguity, 'blocked_phase_unproven')

  const active = translateLegacyStatus('in_progress')
  assert.equal(active.phase, 'in_progress')
  assert.equal(active.claim, null)
  assert.equal(active.wait, null)

  const successor = translateLegacyStatus('in_progress', {
    claim: { agentId: 'agent-1', actorSessionId: 'old-session', claimedAt: 't1' },
    activeSessionId: 'new-session',
    terminalBindingId: 'binding-1'
  })
  assert.equal(successor.claim, null)
  assert.deepEqual(successor.sourceClaim, { agentId: 'agent-1', actorSessionId: 'old-session', claimedAt: 't1' })
  assert.equal(successor.claimRecovery, 'explicit_successor_recovery_required')
  assert.equal(successor.terminalOutcome, null)
  assert.equal(translateLegacyStatus('ready', { terminalBindingId: 'binding-1' }).ambiguity, 'terminal_binding_on_nonterminal')
  const missingClaimSession = translateLegacyStatus('in_progress', {
    claim: { agentId: 'agent-2' }, activeSessionId: 'current-session'
  })
  assert.equal(missingClaimSession.claim, null)
  assert.equal(missingClaimSession.claimRecovery, 'explicit_successor_recovery_required')
  assert.equal(missingClaimSession.ambiguity, 'claim_session_provenance_unproven')
  const sameSession = translateLegacyStatus('in_progress', {
    claim: { agentId: 'agent-1', actorSessionId: 'current-session' }, activeSessionId: 'current-session'
  })
  assert.deepEqual(sameSession.claim, { agentId: 'agent-1', actorSessionId: 'current-session' })
  assert.equal(sameSession.claimRecovery, 'none')
  assert.deepEqual(translateLegacyStatus('cancelled', { terminalBindingId: 'binding-1' }).terminalOutcome, {
    kind: 'cancelled', bindingId: 'binding-1'
  })

  assert.equal(translateLegacyStatus('changes_required').ambiguity, 'changes_required_without_review_outcome')
  assert.equal(translateLegacyStatus('qa_failed').ambiguity, 'qa_failed_without_result')
  const unprovenTest = translateLegacyStatus('tested')
  assert.equal(unprovenTest.phase, null)
  assert.equal(unprovenTest.ambiguity, 'tested_qa_evidence_unproven')
  const tested = translateLegacyStatus('tested', { outcomeEvidence: { qaResultIds: ['qa-1'], qaOutcome: 'passed', candidateId: 'candidate-1' } })
  assert.equal(tested.phase, 'done')
  assert.deepEqual(tested.delivery, { required: true, taskId: null, receipts: [] })
  assert.equal(tested.ambiguity, 'tested_delivery_unlinked')
})

test('dry-run is deterministic, keeps phase lanes separate from gated actionable queues', () => {
  const snapshot = {
    sourceId: 'fixture-a', sourceVersion: 'snapshot-3',
    tasks: [
      { id: 'z-blocked', status: 'blocked' as const, blockedPhase: 'review' as const, wait: { reason: 'operator_decision', owner: 'operator' }, queue: 'reviewer' },
      { id: 'a-tested', status: 'tested' as const, queue: 'qa', currentMapping: { phase: 'testing', deliveryTaskId: null }, outcomeEvidence: { qaResultIds: ['result-2'], qaOutcome: 'passed' as const, candidateId: 'candidate-2', deliveryTaskId: 'delivery-2' } },
      { id: 'b-ready', status: 'ready' as const, queue: 'qa', queueContext: { role: 'qa' as const, dispatchable: true } },
      { id: 'c-unproven-claim', status: 'ready' as const, queue: 'implementation', claim: { agentId: 'old-agent' }, activeSessionId: 'new-session', queueContext: { role: 'implementation' as const, dispatchable: true } },
      { id: 'd-no-gate-snapshot', status: 'ready' as const, queue: null }
    ]
  }
  const before = structuredClone(snapshot)
  const first = buildWorkflowMigrationDryRun(snapshot)
  assert.deepEqual(first, buildWorkflowMigrationDryRun(snapshot))
  assert.deepEqual(snapshot, before)
  assert.deepEqual(first.source, { id: 'fixture-a', version: 'snapshot-3' })
  assert.deepEqual(first.rows.map(row => row.id), ['a-tested', 'b-ready', 'c-unproven-claim', 'd-no-gate-snapshot', 'z-blocked'])
  assert.equal(first.rows[0].phaseLane, 'terminal')
  assert.equal(first.rows[0].proposedQueue, null)
  assert.equal(first.rows[0].queueEligibility, 'terminal')
  assert.equal(first.rows[0].proposed.delivery.taskId, 'delivery-2')
  assert.equal(first.rows[1].phaseLane, 'implementation')
  assert.equal(first.rows[1].proposedQueue, null)
  assert.equal(first.rows[1].queueEligibility, 'blocked')
  assert.equal(first.rows[2].queueEligibility, 'recovery_required')
  assert.equal(first.rows[2].proposed.claim, null)
  assert.equal(first.rows[2].proposedQueue, null)
  assert.equal(first.rows[3].queueEligibility, 'unknown')
  assert.equal(first.rows[3].queueChanged, null)
  assert.equal(first.rows[4].phaseLane, 'reviewer')
  assert.equal(first.rows[4].queueEligibility, 'waiting')
  assert.equal(first.rows[4].proposedQueue, null)
  assert.deepEqual(first.ambiguities.map(row => row.id), ['c-unproven-claim'])
  assert.deepEqual(first.differences, { mapping: 1, queue: 3, mappingNotCompared: 4, queueNotCompared: 2 })
})

test('parsed snapshots validate evidence and preserve five-phase mapping details', () => {
  const snapshot = WorkflowMigrationSnapshotSchema.parse({
    sourceId: 'fixture-outcomes', sourceVersion: 'snapshot-4',
    tasks: [{
      id: 'qa-rework', status: 'qa_failed', queueContext: { role: 'implementation', dispatchable: true },
      outcomeEvidence: { qaResultIds: ['qa-1'], qaOutcome: 'failed' }
    }, {
      id: 'unproven-successor', status: 'ready', activeSessionId: 'new-session',
      claim: { agentId: 'old-agent' }, queue: 'implementation',
      queueContext: { role: 'implementation', dispatchable: true }
    }, {
      id: 'waiting-review', status: 'blocked', blockedPhase: 'review',
      wait: { reason: 'operator_decision', owner: 'operator' }, queue: 'reviewer'
    }]
  })
  const report = buildWorkflowMigrationDryRun(snapshot)
  assert.equal(report.rows[0].proposed.phase, 'in_progress')
  assert.equal(report.rows[0].proposedQueue, 'implementation')
  assert.equal(report.rows[0].queueEligibility, 'eligible')
  assert.deepEqual(report.rows[0].proposed.outcomeEvidence, { qaResultIds: ['qa-1'], qaOutcome: 'failed' })
  assert.equal(report.rows[1].queueEligibility, 'recovery_required')
  assert.equal(report.rows[1].proposed.claim, null)
  assert.equal(report.rows[2].phaseLane, 'reviewer')
  assert.equal(report.rows[2].queueEligibility, 'waiting')
  assert.equal(report.rows[2].proposedQueue, null)
  const invalid = WorkflowMigrationSnapshotSchema.safeParse({
    sourceId: 'fixture', sourceVersion: '1', tasks: [{ id: 'bad', status: 'qa_failed', outcomeEvidence: { qaOutcome: 'maybe' } }]
  })
  assert.equal(invalid.success, false)
  const claimBinding = WorkflowMigrationSnapshotSchema.safeParse({
    sourceId: 'fixture', sourceVersion: '1', tasks: [{ id: 'bad-binding', status: 'ready', claim: { agentId: 'a', bindingId: 'b' } }]
  })
  assert.equal(claimBinding.success, false)
})
