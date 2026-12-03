import { isReviewFindingNonBlocking } from '../core/finding-routing.js'
import type { ReviewFindingRecord } from '../core/findings.js'
import { isSummaryTaskMetadata } from '../core/task-stage-routing.js'
import { TASK_STATUSES, type TaskStatus } from './status.js'
import { translateLegacyStatus, type LegacyOutcomeEvidence, type LegacyWorkflowContext, type WorkflowPhase, type WorkflowTranslation } from './workflow-compatibility.js'

// Upgrade of existing installations to the accepted five-phase model (design
// docs/architecture/TASK_WORKFLOW_SIMPLIFICATION.md). Planning is pure: it reads one task row and
// its durable finding/QA evidence and never infers acceptance, a claim or delivery from status.
export const TASK_WORKFLOW_MAPPING_VERSION = 'five-phase-v1'

export type TaskWorkflowMappingState = 'mapped' | 'claim_recovery_required' | 'held' | 'summary_excluded'

export interface UpgradeSourceTask {
  id: string
  listId: string
  status: string
  updatedAt: string
  metadata: Record<string, unknown>
}

export interface UpgradeSourceEvidence {
  findings: readonly Pick<ReviewFindingRecord, 'id' | 'status' | 'blocking' | 'severity' | 'category' | 'title' | 'detail' | 'proposedFix'>[]
  qaResults: readonly { id: string; outcome: string; candidateCommit: string | null; createdAt: string }[]
}

/** What a linked delivery task must reference; it is created only by the upgrade writer. */
export interface PlannedDeliveryRequest {
  candidateCommit: string
  qaResultId: string
  integrationOwnerAgentId: string | null
  /** Names of delivery evidence already on the task row; copied as references, never interpreted. */
  existingReceiptKeys: string[]
}

export interface PlannedTaskWorkflowMapping {
  taskId: string
  workspaceId: string | null
  sourceStatus: string
  sourceUpdatedAt: string
  state: TaskWorkflowMappingState
  phase: WorkflowPhase | null
  translation: WorkflowTranslation | null
  ambiguity: string | null
  /** Present when a proven tested Git row still needs its linked delivery task. */
  deliveryRequest: PlannedDeliveryRequest | null
}

const ACTIVE_CLAIM_STATUSES: readonly string[] = ['in_progress', 'review_in_progress', 'qa_in_progress']
const PHASE_BEFORE_BLOCK: Readonly<Record<string, WorkflowPhase>> = {
  ready: 'ready',
  in_progress: 'in_progress',
  changes_required: 'in_progress',
  qa_failed: 'in_progress',
  ready_for_review: 'review',
  review_in_progress: 'review',
  ready_for_qa: 'testing',
  qa_in_progress: 'testing'
}
const DELIVERY_EVIDENCE_KEYS = ['deliveryReceipt', 'sourceIntegration', 'integrationLane', 'integrationOwnerAgentId'] as const
const PENDING_DELIVERY_KEYS = ['deliveryReceipt', 'integrationLane'] as const

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

export function upgradeTaskWorkspaceId(task: Pick<UpgradeSourceTask, 'listId' | 'metadata'>): string | null {
  const fromMetadata = text(task.metadata.workspaceId)
  if (fromMetadata) return fromMetadata
  const marker = task.listId.indexOf('::workspace-')
  return marker > 0 ? task.listId.slice(marker + '::workspace-'.length) || null : null
}

function lastTransition(metadata: Record<string, unknown>): { from: string | null; to: string | null; at: string | null } {
  const transition = record(record(metadata.execution)?.lastTransition)
  return { from: text(transition?.from), to: text(transition?.to), at: text(transition?.at) }
}

function plannedResult(task: UpgradeSourceTask, fields: Omit<PlannedTaskWorkflowMapping, 'taskId' | 'workspaceId' | 'sourceStatus' | 'sourceUpdatedAt'>): PlannedTaskWorkflowMapping {
  return { taskId: task.id, workspaceId: upgradeTaskWorkspaceId(task), sourceStatus: task.status, sourceUpdatedAt: task.updatedAt, ...fields }
}

/** Plan one task's five-phase mapping from its row and durable evidence. Performs no I/O. */
export function planTaskWorkflowMapping(
  task: UpgradeSourceTask,
  evidence: UpgradeSourceEvidence,
  links: { deliveryTaskId?: string | null } = {}
): PlannedTaskWorkflowMapping {
  const metadata = task.metadata
  // Summary tasks are coordination containers with their own workflow.phase; they get no leaf phase.
  if (isSummaryTaskMetadata(metadata)) {
    return plannedResult(task, { state: 'summary_excluded', phase: null, translation: null, ambiguity: null, deliveryRequest: null })
  }
  if (!(TASK_STATUSES as readonly string[]).includes(task.status)) {
    return plannedResult(task, { state: 'held', phase: null, translation: null, ambiguity: 'legacy_status_unknown', deliveryRequest: null })
  }
  const status = task.status as TaskStatus
  const transition = lastTransition(metadata)
  const context: LegacyWorkflowContext = {}
  const outcomeEvidence: LegacyOutcomeEvidence = {}

  const assignee = text(metadata.assignedAgentId)
  if (ACTIVE_CLAIM_STATUSES.includes(status) && assignee) {
    // The assignee is the only durable claim evidence. No session is proven, so the translator
    // keeps it as source evidence that needs explicit recovery; it is never transferred.
    context.claim = { agentId: assignee, ...(transition.to === status && transition.at ? { claimedAt: transition.at } : {}) }
  }
  if (status === 'blocked') {
    const reason = text(metadata.blockedReason)
    if (reason) context.blockedReason = reason
    const priorPhase = transition.to === 'blocked' && transition.from ? PHASE_BEFORE_BLOCK[transition.from] : undefined
    if (priorPhase) context.blockedPhase = priorPhase
  }
  if (status === 'changes_required') {
    const blocking = evidence.findings.filter(finding => finding.status === 'open' && !isReviewFindingNonBlocking(finding as ReviewFindingRecord))
    if (blocking.length) {
      outcomeEvidence.reviewOutcome = 'changes_required'
      outcomeEvidence.reviewFindingIds = blocking.map(finding => finding.id).sort()
    }
  }
  if (status === 'qa_failed') {
    const latest = [...evidence.qaResults].sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))[0]
    if (latest?.outcome === 'fail') {
      outcomeEvidence.qaOutcome = 'failed'
      outcomeEvidence.qaResultIds = [latest.id]
    }
  }
  let deliveryRequest: PlannedDeliveryRequest | null = null
  if (status === 'tested') {
    const accepted = record(metadata.acceptedCandidate)
    const candidateCommit = text(accepted?.commit)
    const qaResultId = text(accepted?.qaResultId)
    if (metadata.completionPolicy === 'non_git') return planNonGitTested(task, context, evidence, candidateCommit, qaResultId)
    const qaResult = qaResultId ? evidence.qaResults.find(result => result.id === qaResultId) : undefined
    if (candidateCommit && qaResult?.outcome === 'pass') {
      if (qaResult.candidateCommit && qaResult.candidateCommit !== candidateCommit) {
        return plannedResult(task, { state: 'held', phase: null, translation: null, ambiguity: 'tested_qa_candidate_mismatch', deliveryRequest: null })
      }
      outcomeEvidence.qaOutcome = 'passed'
      outcomeEvidence.qaResultIds = [qaResult.id]
      outcomeEvidence.candidateId = candidateCommit
      if (links.deliveryTaskId) {
        outcomeEvidence.deliveryTaskId = links.deliveryTaskId
      } else {
        deliveryRequest = {
          candidateCommit,
          qaResultId: qaResult.id,
          integrationOwnerAgentId: text(metadata.integrationOwnerAgentId),
          existingReceiptKeys: DELIVERY_EVIDENCE_KEYS.filter(key => metadata[key] !== undefined && metadata[key] !== null)
        }
      }
    }
  }
  if (status === 'cancelled') {
    const reason = text(metadata.cancelReason)
    if (reason) outcomeEvidence.cancellationReason = reason
  }
  context.outcomeEvidence = outcomeEvidence

  const translation = translateLegacyStatus(status, context)
  if (translation.ambiguity === 'claim_session_provenance_unproven' && translation.phase) {
    return plannedResult(task, { state: 'claim_recovery_required', phase: translation.phase, translation, ambiguity: translation.ambiguity, deliveryRequest: null })
  }
  if (translation.ambiguity) {
    // A tested row stays held until the writer links its delivery task; the translator, not this
    // planner, then resolves tested_delivery_unlinked from that task id.
    // A held tested row never records phase done: development completion needs its linked delivery.
    const phase = translation.ambiguity === 'tested_delivery_unlinked' ? null : translation.phase
    return plannedResult(task, { state: 'held', phase, translation, ambiguity: translation.ambiguity, deliveryRequest })
  }
  return plannedResult(task, { state: 'mapped', phase: translation.phase, translation, ambiguity: null, deliveryRequest: null })
}

/**
 * A non-Git task completes on its policy-compliant QA PASS; no separate delivery exists for it
 * (design: 'qa_in_progress -> tested or explicit non-Git done'). It maps to done only with a passing
 * QA result referenced by the task, and stays held while Git delivery evidence is pending on it.
 */
function planNonGitTested(
  task: UpgradeSourceTask,
  context: LegacyWorkflowContext,
  evidence: UpgradeSourceEvidence,
  candidateCommit: string | null,
  acceptedQaResultId: string | null
): PlannedTaskWorkflowMapping {
  const metadata = task.metadata
  const resultRef = record(metadata.nonGitResultRef)
  const resultId = acceptedQaResultId ?? (resultRef?.kind === 'qa_result' ? text(resultRef.id) : null)
  const result = resultId ? evidence.qaResults.find(entry => entry.id === resultId) : undefined
  if (result?.outcome !== 'pass') {
    return plannedResult(task, { state: 'held', phase: null, translation: null, ambiguity: 'tested_qa_evidence_unproven', deliveryRequest: null })
  }
  if (PENDING_DELIVERY_KEYS.some(key => metadata[key] !== undefined && metadata[key] !== null)) {
    return plannedResult(task, { state: 'held', phase: null, translation: null, ambiguity: 'non_git_delivery_pending', deliveryRequest: null })
  }
  const completed = translateLegacyStatus('done', {
    ...context,
    outcomeEvidence: { qaOutcome: 'passed', qaResultIds: [result.id], ...(candidateCommit ? { candidateId: candidateCommit } : {}) }
  })
  const translation: WorkflowTranslation = { ...completed, status: 'tested', delivery: { required: false, taskId: null, receipts: [] } }
  return plannedResult(task, {
    state: completed.ambiguity ? 'held' : 'mapped', phase: 'done', translation, ambiguity: completed.ambiguity, deliveryRequest: null
  })
}

const NEXT_ACTIONS: Readonly<Record<string, string>> = {
  legacy_status_unknown: 'Reconcile the unknown legacy status through the supported task tools.',
  blocked_phase_unproven: 'Record the blocker cause and its phase through the existing task tools, then re-run task-workflow-upgrade.',
  changes_required_without_review_outcome: 'Link or record the blocking review finding, or route the task through its existing rework path.',
  qa_failed_without_result: 'Record the failed QA result for this task, then re-run task-workflow-upgrade.',
  tested_qa_evidence_unproven: 'Record the accepted candidate and its passing QA result through the normal QA path; the task stays tested.',
  tested_qa_candidate_mismatch: 'The accepted candidate and the commit its QA result executed differ; re-run QA on the accepted candidate.',
  tested_delivery_unlinked: 'No linked delivery task could be represented: the workspace or list could not be resolved, or the derived delivery task id belongs to another list. It stays tested; reconcile it, then re-run task-workflow-upgrade.',
  non_git_delivery_pending: 'This non-Git task still carries Git delivery state (a delivery receipt or integration lane); reconcile that state, then re-run task-workflow-upgrade.',
  claim_session_provenance_unproven: 'The active assignee is preserved but not bound to a proven session; it must recover or reacquire the claim explicitly.',
  terminal_binding_on_nonterminal: 'Reconcile the terminal binding recorded on a non-terminal task.'
}

export function nextActionForAmbiguity(ambiguity: string): string {
  return NEXT_ACTIONS[ambiguity] ?? 'Reconcile this task through the supported task tools, then re-run task-workflow-upgrade.'
}
