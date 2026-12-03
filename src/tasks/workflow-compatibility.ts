import type { TaskStatus } from './status.js'

export const WORKFLOW_PHASES = ['ready', 'in_progress', 'review', 'testing', 'done'] as const
export type WorkflowPhase = (typeof WORKFLOW_PHASES)[number]

export interface LegacyOutcomeEvidence {
  reviewFindingIds?: readonly string[]
  qaResultIds?: readonly string[]
  reviewOutcome?: 'changes_required' | 'approved'
  qaOutcome?: 'failed' | 'passed'
  candidateId?: string
  deliveryTaskId?: string
  deliveryReceiptIds?: readonly string[]
  cancellationReason?: string
}

export interface LegacyWorkflowContext {
  /** Historical phase evidence is required to place a legacy blocker. */
  blockedPhase?: WorkflowPhase
  blockedReason?: string
  /** A task-specific typed wait may be retained only when supplied by source evidence. */
  wait?: { reason: string; owner?: string; referenceId?: string; nextAction?: string; since?: string }
  /** Claim fields must be copied from their authoritative source; status alone proves no claim. */
  claim?: { agentId: string; actorSessionId?: string; claimedAt?: string; leaseUntil?: string }
  activeSessionId?: string
  /** Terminal binding evidence is kept separate from stage claims. */
  terminalBindingId?: string
  outcomeEvidence?: LegacyOutcomeEvidence
}

export interface WorkflowTranslation {
  status: TaskStatus
  phase: WorkflowPhase | null
  claim: LegacyWorkflowContext['claim'] | null
  sourceClaim: LegacyWorkflowContext['claim'] | null
  claimRecovery: 'none' | 'explicit_successor_recovery_required'
  wait: (NonNullable<LegacyWorkflowContext['wait']> | { reason: 'legacy_unclassified'; rawReason?: string }) | null
  outcomeEvidence: LegacyOutcomeEvidence
  delivery: { required: boolean; taskId: string | null; receipts: readonly string[] }
  terminalOutcome: { kind: 'cancelled'; reason?: string; bindingId?: string } | null
  ambiguity: string | null
}

function copyEvidence(evidence: LegacyOutcomeEvidence = {}): LegacyOutcomeEvidence {
  return {
    ...evidence,
    ...(evidence.reviewFindingIds ? { reviewFindingIds: [...evidence.reviewFindingIds] } : {}),
    ...(evidence.qaResultIds ? { qaResultIds: [...evidence.qaResultIds] } : {}),
    ...(evidence.deliveryReceiptIds ? { deliveryReceiptIds: [...evidence.deliveryReceiptIds] } : {})
  }
}

/** Translate one legacy status while preserving claims, waits, outcomes and delivery separately. */
export function translateLegacyStatus(status: TaskStatus, context: LegacyWorkflowContext = {}): WorkflowTranslation {
  const outcomeEvidence = copyEvidence(context.outcomeEvidence)
  const base = {
    status,
    claim: context.claim && context.claim.actorSessionId && context.activeSessionId && context.activeSessionId === context.claim.actorSessionId
      ? { ...context.claim }
      : null,
    sourceClaim: context.claim ? { ...context.claim } : null,
    claimRecovery: context.claim && (!context.claim.actorSessionId || !context.activeSessionId || context.claim.actorSessionId !== context.activeSessionId)
      ? 'explicit_successor_recovery_required' as const : 'none' as const,
    wait: context.wait ? { ...context.wait } : null,
    outcomeEvidence,
    delivery: {
      required: status === 'tested' || Boolean(outcomeEvidence.deliveryTaskId || outcomeEvidence.deliveryReceiptIds?.length),
      taskId: outcomeEvidence.deliveryTaskId ?? null,
      receipts: [...(outcomeEvidence.deliveryReceiptIds ?? [])]
    },
    terminalOutcome: null as WorkflowTranslation['terminalOutcome']
  }
  const claimAmbiguity = base.claimRecovery === 'explicit_successor_recovery_required'
    ? 'claim_session_provenance_unproven'
    : status !== 'cancelled' && context.terminalBindingId ? 'terminal_binding_on_nonterminal' : null

  if (status === 'draft') return { ...base, phase: null, ambiguity: claimAmbiguity }
  if (status === 'cancelled') return {
    ...base,
    phase: null,
    terminalOutcome: {
      kind: 'cancelled',
      ...(outcomeEvidence.cancellationReason ? { reason: outcomeEvidence.cancellationReason } : {}),
      ...(context.terminalBindingId ? { bindingId: context.terminalBindingId } : {})
    },
    ambiguity: claimAmbiguity
  }
  if (status === 'blocked') {
    const wait = context.wait ?? { reason: 'legacy_unclassified' as const, ...(context.blockedReason ? { rawReason: context.blockedReason } : {}) }
    const phase = context.blockedPhase ?? null
    return { ...base, wait, phase, ambiguity: phase ? claimAmbiguity : 'blocked_phase_unproven' }
  }
  if (status === 'changes_required') {
    if (outcomeEvidence.reviewOutcome !== 'changes_required' || !outcomeEvidence.reviewFindingIds?.length) {
      return { ...base, phase: 'in_progress', ambiguity: 'changes_required_without_review_outcome' }
    }
    return { ...base, phase: 'in_progress', ambiguity: claimAmbiguity }
  }
  if (status === 'qa_failed') {
    if (outcomeEvidence.qaOutcome !== 'failed' || !outcomeEvidence.qaResultIds?.length) {
      return { ...base, phase: 'in_progress', ambiguity: 'qa_failed_without_result' }
    }
    return { ...base, phase: 'in_progress', ambiguity: claimAmbiguity }
  }

  const phaseByStatus: Partial<Record<TaskStatus, WorkflowPhase>> = {
    ready: 'ready',
    in_progress: 'in_progress',
    ready_for_review: 'review',
    review_in_progress: 'review',
    ready_for_qa: 'testing',
    qa_in_progress: 'testing',
    tested: 'done',
    done: 'done'
  }
  const phase = phaseByStatus[status] ?? null
  if (status === 'tested' && (outcomeEvidence.qaOutcome !== 'passed' || !outcomeEvidence.qaResultIds?.length || !outcomeEvidence.candidateId)) {
    return { ...base, phase: null, ambiguity: 'tested_qa_evidence_unproven' }
  }
  const ambiguity = !phase ? 'legacy_status_unmapped'
    : status === 'tested' && !outcomeEvidence.deliveryTaskId ? 'tested_delivery_unlinked' : claimAmbiguity
  return { ...base, phase, ambiguity }
}
