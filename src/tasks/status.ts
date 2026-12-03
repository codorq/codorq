import { z } from 'zod'
import type { AgentRole } from '../agents.js'

export const TASK_STATUSES = [
  'draft',
  'ready',
  'in_progress',
  'blocked',
  'ready_for_review',
  'review_in_progress',
  'changes_required',
  'ready_for_qa',
  'qa_in_progress',
  'qa_failed',
  'tested',
  'done',
  'cancelled'
] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]
export const TaskStatusSchema = z.enum(TASK_STATUSES)

export const TASK_STATUS_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  draft: ['ready', 'cancelled'],
  ready: ['in_progress', 'blocked', 'cancelled'],
  in_progress: ['blocked', 'ready_for_review', 'cancelled'],
  // blocked -> tested is not listed: it is admitted only as the QA addendum of a candidate held
  // straight from qa_failed, proven from the durable status history (task 716c7a77).
  blocked: ['ready', 'cancelled'],
  ready_for_review: ['review_in_progress', 'cancelled'],
  review_in_progress: ['changes_required', 'ready_for_qa', 'cancelled'],
  changes_required: ['in_progress', 'blocked', 'cancelled'],
  ready_for_qa: ['qa_in_progress', 'qa_failed', 'cancelled'],
  // QA PASS on Git-delivered work moves to `tested`; `done` straight from QA is reserved for an
  // explicit non-Git completion policy (task f83b1e7b), enforced by the actor guards.
  qa_in_progress: ['qa_failed', 'tested', 'done', 'cancelled'],
  // qa_failed -> tested is only a same-candidate QA addendum: a later independent PASS on the
  // unchanged review-approved candidate, enforced by the delivery guards (task c8ff13fa).
  qa_failed: ['in_progress', 'blocked', 'cancelled', 'tested'],
  // Tested work awaits serial integration: the lead closes it with delivery evidence, or the
  // integration owner reopens it when integration needs a code change.
  tested: ['done', 'in_progress', 'cancelled'],
  done: [],
  cancelled: []
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'done' || status === 'cancelled'
}

export const AGENT_ACTIVE_WORK_STATUSES: readonly TaskStatus[] = [
  'in_progress',
  'review_in_progress',
  'qa_in_progress'
]

export function isAgentActiveWorkStatus(status: TaskStatus): boolean {
  return AGENT_ACTIVE_WORK_STATUSES.includes(status)
}

export function getAllowedTaskTransitions(status: TaskStatus): TaskStatus[] {
  return TASK_STATUS_TRANSITIONS[status]
}

export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  return from === to || TASK_STATUS_TRANSITIONS[from].includes(to)
}

/**
 * Context for a lead/system recovery release of a completed implementation
 * handoff straight to review. See {@link isReviewRecoveryTransition}.
 */
export interface ReviewRecoveryContext {
  isLeadRecovery: boolean
  hasImplementationHandoffEvidence: boolean
}

/**
 * A completed implementation handoff can be stuck in `blocked` (or reopened to
 * `ready`) after the implementer finished but could not hand off. The normal
 * flow only allows `in_progress -> ready_for_review`, so releasing it would
 * otherwise require fake `in_progress` churn or leaving it as generic `ready`
 * work with a reviewer role (wrong lane). This allows a lead/system recovery to
 * release such a task directly to `ready_for_review` when handoff/reviewInstructions
 * evidence is present. Normal `ready` implementation work (no evidence, or no lead
 * recovery) still cannot skip implementation into review.
 */
export function isReviewRecoveryTransition(
  from: TaskStatus,
  to: TaskStatus,
  ctx: ReviewRecoveryContext
): boolean {
  if (to !== 'ready_for_review') return false
  if (from !== 'ready' && from !== 'blocked') return false
  return ctx.isLeadRecovery === true && ctx.hasImplementationHandoffEvidence === true
}

/**
 * A summary task is a coordination container: its children each carry their own
 * separation-of-duties review/QA, so the summary itself is not executed through
 * the dev -> review -> qa lane. When every child is complete a lead closes the
 * summary as a bookkeeping action. The normal lane cannot express that (a summary
 * would otherwise need a distinct reviewer AND QA just to mark the container done,
 * which deadlocks a single-lead workspace), so a lead may close a summary straight
 * to `done` from `ready` or `in_progress`.
 */
export function isSummaryCoordinationCloseTransition(
  from: TaskStatus,
  to: TaskStatus,
  ctx: { isLeadActor: boolean; isSummaryTask: boolean }
): boolean {
  if (to !== 'done') return false
  if (!ctx.isSummaryTask || !ctx.isLeadActor) return false
  return from === 'ready' || from === 'in_progress'
}

export function getInvalidTaskTransitionMessage(from: TaskStatus, to: TaskStatus): string {
  if (from === 'ready_for_qa' && to === 'in_progress') {
    return 'Invalid task status transition: ready_for_qa -> in_progress. QA flow does not use in_progress; run QA checks, record qa_result_add, then transition to qa_failed, tested (Git-delivered work) or done (explicit non-Git completion policy).'
  }
  if (from === 'qa_failed' && to === 'ready_for_qa') {
    return 'Invalid task status transition: qa_failed -> ready_for_qa. Reopen failed QA work with qa_failed -> in_progress, apply the fix, then route to ready_for_review for independent review before it can return to ready_for_qa. Use changes_required instead when handing the issue back to the original implementer is more appropriate.'
  }
  if (to === 'ready_for_review' && (from === 'ready' || from === 'blocked')) {
    return `Invalid task status transition: ${from} -> ready_for_review. In the normal flow a task enters review only from in_progress. Lead/system recovery may release a completed implementation handoff straight to ready_for_review, but that requires an authenticated lead actor AND handoff evidence on the task (metadata.handoff or a non-empty metadata.reviewInstructions).`
  }
  const allowed = getAllowedTaskTransitions(from)
  return `Invalid task status transition: ${from} -> ${to}. Allowed: ${allowed.length ? allowed.join(', ') : 'none (terminal status)'}`
}

/**
 * Returns the implied role required to move a task TO the given status.
 * This is used for transitions-based lookups and role-driven routing.
 * - Review-related targets: 'reviewer'
 * - QA-related targets: 'qa'
 * - Implementation/Planning: null (handled by metadata.requiredRoles)
 */
export function getRequiredRoleForTargetStatus(status: TaskStatus): AgentRole | null {
  switch (status) {
    case 'review_in_progress':
    case 'ready_for_qa':
    case 'changes_required':
      return 'reviewer'
    case 'qa_in_progress':
    case 'tested':
    case 'done':
    case 'qa_failed':
      return 'qa'
    default:
      return null
  }
}

/**
 * Returns the role that should see tasks in this status in their queue.
 * - 'ready_for_review' -> 'reviewer'
 * - 'ready_for_qa' -> 'qa'
 * - 'ready' -> null (dev/specialist role from metadata)
 */
export function getImpliedRoleForReadyStatus(status: TaskStatus): AgentRole | null {
  if (status === 'ready_for_review') return 'reviewer'
  if (status === 'ready_for_qa') return 'qa'
  return null
}

export const IMPLEMENTATION_ROLES: AgentRole[] = [
  'maintenance_dev',
  'docs_dev',
  'backend_dev',
  'frontend_dev',
  'dev'
]

export function isImplementationRole(role: AgentRole): boolean {
  return IMPLEMENTATION_ROLES.includes(role)
}

/**
 * A `changes_required` task is work owed back to an implementer, but it carries the
 * requiredRoles of the review stage that reopened it. When those name no implementation
 * role, the fix is owed by the default dev lane; without this fallback such a task
 * matches no pull queue at all and depends on a lead naming it manually.
 */
export function usesFixOwnerFallbackLane(status: TaskStatus, requiredRoles: AgentRole[]): boolean {
  return status === 'changes_required' && !requiredRoles.some(isImplementationRole)
}

/**
 * Standard mapping of roles to the statuses they pull from, in queue-population order:
 * `ready` work first (specialists before the `dev` generalist), then the review and QA
 * lanes, then `changes_required` — reopened work that an implementation role owes a fix on.
 */
export const ROLE_STATUS_MAP: Array<[AgentRole, TaskStatus]> = [
  ['maintenance_dev', 'ready'],
  ['docs_dev', 'ready'],
  ['backend_dev', 'ready'],
  ['frontend_dev', 'ready'],
  ['dev', 'ready'],
  ['reviewer', 'ready_for_review'],
  ['qa', 'ready_for_qa'],
  ['maintenance_dev', 'changes_required'],
  ['docs_dev', 'changes_required'],
  ['backend_dev', 'changes_required'],
  ['frontend_dev', 'changes_required'],
  ['dev', 'changes_required'],
  // Tested work is owed integration by the implementation lane (task f83b1e7b).
  ['maintenance_dev', 'tested'],
  ['docs_dev', 'tested'],
  ['backend_dev', 'tested'],
  ['frontend_dev', 'tested'],
  ['dev', 'tested']
]
