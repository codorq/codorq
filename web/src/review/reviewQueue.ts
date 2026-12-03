import type { TaskNode, TaskStatus } from '../types.js'

export type ReviewQueueStatus =
  | 'ready_for_review'
  | 'review_in_progress'
  | 'ready_for_qa'
  | 'qa_in_progress'

export type ReviewQueueSort = 'recent' | 'priority'

export const REVIEW_QUEUE_DEFINITIONS: Array<{
  status: ReviewQueueStatus
  label: string
  emptyLabel: string
}> = [
  { status: 'ready_for_review', label: 'Awaiting review', emptyLabel: 'No tasks awaiting review.' },
  { status: 'review_in_progress', label: 'Under review', emptyLabel: 'No reviews in progress.' },
  { status: 'ready_for_qa', label: 'Awaiting QA', emptyLabel: 'No tasks awaiting QA.' },
  { status: 'qa_in_progress', label: 'Under QA', emptyLabel: 'No QA runs in progress.' }
]

const REVIEW_QUEUE_STATUS_SET = new Set<string>(
  REVIEW_QUEUE_DEFINITIONS.map((queue) => queue.status)
)

export function isReviewQueueStatus(status: string): status is ReviewQueueStatus {
  return REVIEW_QUEUE_STATUS_SET.has(status)
}

export function matchesReviewQuery(
  task: TaskNode,
  query: string,
  workspaceTitle = ''
): boolean {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return true
  return [task.id, task.title, task.displayRef, workspaceTitle]
    .some((value) => value?.toLowerCase().includes(normalized))
}

export function findTaskById<T extends TaskNode>(tasks: T[], query: string): T | undefined {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return undefined
  const exact = tasks.find((task) => task.id.toLowerCase() === normalized)
  if (exact) return exact
  const prefixMatches = tasks.filter((task) => task.id.toLowerCase().startsWith(normalized))
  return prefixMatches.length === 1 ? prefixMatches[0] : undefined
}

export function compareReviewQueueTasks(
  left: TaskNode,
  right: TaskNode,
  sort: ReviewQueueSort
): number {
  const updatedDifference = Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
  if (sort === 'recent') {
    if (updatedDifference !== 0) return updatedDifference
    return left.priority - right.priority
  }
  if (left.priority !== right.priority) return left.priority - right.priority
  return updatedDifference
}

export type ReviewTaskDispositionType =
  | 'unheld'
  | 'claimed'
  | 'held'
  | 'waiting_human'
  | 'coordination'
  | 'blocked'

export interface TaskQueueDisposition {
  type: ReviewTaskDispositionType
  label: string
  reason: string
  isActionable: boolean
  isHeld: boolean
  isWaitingHuman: boolean
  isCoordination: boolean
  isBlocked: boolean
  isClaimed: boolean
  reasons: string[]
}

export interface ReviewQueueBreakdown {
  total: number
  unheld: number
  claimed: number
  held: number
  waitingHuman: number
  coordination: number
  blocked: number
}

export type ReviewDispositionFilter = 'all' | 'unheld' | 'held' | 'coordination_human'

export const DEFAULT_HELD_REASON = 'Explicit execution hold (releaseExecution: hold)'
export const DEFAULT_COORDINATION_REASON = 'Lead-only coordination container (not an individual worker task)'
export const DEFAULT_WAITING_HUMAN_REASON = 'Awaiting operator approval or input'
export const DEFAULT_UNHELD_REASON =
  'No task-level release hold recorded (broader execution eligibility and pause states remain unverified)'
export const DEFAULT_CLAIMED_REASON = 'Currently claimed and in progress'
export const DEFAULT_BLOCKED_REASON = 'Blocked by unresolved dependencies'

export function readStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

export function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
}

export function readBooleanFlag(value: unknown): boolean | undefined {
  if (value === true) return true
  if (value === false) return false
  if (typeof value === 'string') {
    if (value === 'true') return true
    if (value === 'false') return false
  }
  return undefined
}

export const AGENT_ROLES = [
  'lead',
  'reviewer',
  'qa',
  'maintenance_dev',
  'backend_dev',
  'frontend_dev',
  'docs_dev',
  'dev'
] as const
export type AgentRole = (typeof AGENT_ROLES)[number]

export function isSchedulerWakeStatus(status: TaskStatus | string): boolean {
  return (
    status === 'ready' ||
    status === 'tested' ||
    status === 'ready_for_review' ||
    status === 'ready_for_qa' ||
    status === 'changes_required' ||
    status === 'qa_failed'
  )
}

/**
 * Authoritative mirror of src/core/task-visibility.ts:isTaskWaitingForHuman.
 */
export function isTaskWaitingForHuman(metadata: Record<string, unknown> | undefined): boolean {
  return (
    readStringValue(metadata?.activityState) === 'waiting_for_human' ||
    Boolean(readStringValue(metadata?.waitingForHumanReason) || readStringValue(metadata?.waitingForHumanApprovalId)) ||
    readStringValue(metadata?.requiredActor) === 'operator' ||
    readStringValue(metadata?.blockedReason) === 'awaiting_operator'
  )
}

export function describeHumanWaitReason(metadata: Record<string, unknown> | undefined): string {
  if (!metadata) return DEFAULT_WAITING_HUMAN_REASON
  const reason = readStringValue(metadata.waitingForHumanReason)
  if (reason) return reason
  const approvalId = readStringValue(metadata.waitingForHumanApprovalId)
  if (approvalId) return `Pending operator approval: ${approvalId}`
  if (readStringValue(metadata.activityState) === 'waiting_for_human') return 'Agent is waiting for operator input'
  if (readStringValue(metadata.requiredActor) === 'operator') return 'Requires operator action'
  if (readStringValue(metadata.blockedReason) === 'awaiting_operator') return 'Blocked awaiting operator decision'
  return DEFAULT_WAITING_HUMAN_REASON
}

/**
 * Mirror of src/core/task-metadata-merge.ts:hasCompletedImplementationHandoffEvidence.
 */
function hasCompletedImplementationHandoffEvidence(
  metadata: Record<string, unknown> | undefined
): boolean {
  if (!metadata) return false
  if (readStringValue(metadata.reviewInstructions)) return true
  const handoff = metadata.handoff
  if (handoff && typeof handoff === 'object' && !Array.isArray(handoff)) {
    const record = handoff as Record<string, unknown>
    if (readStringValue(record.completedAt)) return true
    if (readStringValue(record.summary)) return true
    if (Array.isArray(record.changedFiles) && record.changedFiles.length > 0) return true
  }
  return false
}

/**
 * Mirror of src/core/task-visibility.ts:hasOrdinaryExecutionEvidence.
 */
function hasOrdinaryExecutionEvidence(
  task: Pick<TaskNode, 'status' | 'metadata'>
): boolean {
  if (
    task.status === 'ready_for_review' ||
    task.status === 'ready_for_qa' ||
    task.status === 'changes_required' ||
    task.status === 'qa_failed'
  ) {
    return true
  }
  const metadata = task.metadata || {}
  if (readStringValue(metadata.lastImplementerAgentId)) return true
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? (metadata.routing as Record<string, unknown>)
    : {}
  if (readStringValue(routing.lastImplementerAgentId)) return true
  const execution = metadata.execution && typeof metadata.execution === 'object' && !Array.isArray(metadata.execution)
    ? (metadata.execution as Record<string, unknown>)
    : {}
  if (readStringValue(execution.inProgressSince)) return true
  return hasCompletedImplementationHandoffEvidence(metadata)
}

/**
 * Mirror of src/core/task-visibility.ts:isUnapprovedSummaryChildPlan.
 */
function isUnapprovedSummaryChildPlan(task: Pick<TaskNode, 'status' | 'metadata'>): boolean {
  if (task.status !== 'ready') return false
  const metadata = task.metadata || {}
  if (!readStringValue(metadata.parentSummaryTaskId)) return false
  if (readBooleanFlag(metadata.executionReady) === true) return false
  if (readStringValue(metadata.planStatus) === 'approved') return false
  return !hasOrdinaryExecutionEvidence(task)
}

/**
 * Authoritative mirror of src/core/task-visibility.ts:isLeadLaneCoordinationContainer.
 */
export function isLeadLaneCoordinationContainer(
  task: Pick<TaskNode, 'status' | 'metadata' | 'blockedBy'>
): boolean {
  if (!isSchedulerWakeStatus(task.status)) return false
  if ((task.blockedBy || []).length > 0) return false
  const metadata = task.metadata || {}
  if (
    readBooleanFlag(metadata.isSummaryTask) === true ||
    readBooleanFlag(metadata.summaryTask) === true
  ) {
    return true
  }
  if (readBooleanFlag(metadata.executionReady) === false) return true
  if (isUnapprovedSummaryChildPlan(task)) return true

  const backlogDecision = metadata.backlogDecision
  if (backlogDecision && typeof backlogDecision === 'object' && !Array.isArray(backlogDecision)) {
    if (
      readStringValue((backlogDecision as Record<string, unknown>).outcome) === 'held' &&
      !hasOrdinaryExecutionEvidence(task)
    ) {
      return true
    }
  }

  const portfolio = metadata.portfolio
  if (portfolio && typeof portfolio === 'object' && !Array.isArray(portfolio)) {
    const lane = readStringValue((portfolio as Record<string, unknown>).lane)
    if (lane === 'backlog' || lane === 'parked') return true
  }

  const requiredRoles = normalizeStringArray(metadata.requiredRoles)
    .filter((value): value is AgentRole => (AGENT_ROLES as readonly string[]).includes(value))
  if (requiredRoles.length > 0 && requiredRoles.every((role) => role === 'lead')) {
    return readStringValue(metadata.kind) !== 'ready_backlog_checkpoint'
  }
  return false
}

/**
 * Authoritative mirror of releaseClaimPolicy (src/core/task-visibility.ts:243-255):
 * - Release execution mode (planning_only, selective) gates ONLY the initial `ready` claim.
 * - Non-ready waiting statuses (ready_for_review, ready_for_qa) only gate on explicit releaseExecution === 'hold'.
 * - In-progress / claimed statuses are already claimed and never pulled back by a hold.
 */
export function isTaskExecutionHeld(task: TaskNode): { held: boolean; reason?: string } {
  if (task.status === 'review_in_progress' || task.status === 'qa_in_progress') {
    return { held: false }
  }

  if (task.releaseExecution === 'hold') {
    const detail = typeof task.releaseDispatch?.detail === 'string' && task.releaseDispatch.detail.trim()
      ? task.releaseDispatch.detail.trim()
      : undefined
    return {
      held: true,
      reason: detail || DEFAULT_HELD_REASON
    }
  }

  if (task.status === 'ready') {
    if (task.releaseDispatch && !task.releaseDispatch.eligible) {
      return {
        held: true,
        reason: task.releaseDispatch.detail || 'Task execution is held'
      }
    }
    if (task.releaseExecutionMode === 'planning_only' && task.releaseExecution !== 'allow_early') {
      return {
        held: true,
        reason: 'Release is in planning-only mode; execution is held.'
      }
    }
    if (task.releaseExecutionMode === 'selective' && task.releaseExecution !== 'allow_early') {
      return {
        held: true,
        reason: 'Release is in selective mode; task is not marked allow_early.'
      }
    }
  }

  return { held: false }
}

export function getTaskQueueDisposition(task: TaskNode): TaskQueueDisposition {
  if (task.status === 'review_in_progress' || task.status === 'qa_in_progress') {
    return {
      type: 'claimed',
      label: 'Claimed',
      reason: DEFAULT_CLAIMED_REASON,
      isActionable: false,
      isHeld: false,
      isWaitingHuman: false,
      isCoordination: false,
      isBlocked: false,
      isClaimed: true,
      reasons: [DEFAULT_CLAIMED_REASON]
    }
  }

  const held = isTaskExecutionHeld(task)
  const isHeld = held.held
  const heldReason = held.reason || DEFAULT_HELD_REASON

  const isCoordination = task.isSummaryTask === true || isLeadLaneCoordinationContainer(task)
  const coordinationReason = DEFAULT_COORDINATION_REASON

  const isWaitingHuman = isTaskWaitingForHuman(task.metadata)
  const humanReason = describeHumanWaitReason(task.metadata)

  const blockedCount = (task.blockedBy || []).length
  const isBlocked = blockedCount > 0
  const blockedReason = `Blocked by ${blockedCount} unresolved ${blockedCount === 1 ? 'dependency' : 'dependencies'}`

  const labels: string[] = []
  const reasons: string[] = []

  if (isHeld) {
    labels.push('Execution held')
    reasons.push(heldReason)
  }
  if (isCoordination) {
    labels.push('Coordination container')
    reasons.push(coordinationReason)
  }
  if (isWaitingHuman) {
    labels.push('Awaiting human')
    reasons.push(humanReason)
  }
  if (isBlocked) {
    labels.push('Blocked')
    reasons.push(blockedReason)
  }

  if (labels.length > 0) {
    const primaryType: ReviewTaskDispositionType = isHeld
      ? 'held'
      : isCoordination
        ? 'coordination'
        : isWaitingHuman
          ? 'waiting_human'
          : 'blocked'

    return {
      type: primaryType,
      label: labels.join(' · '),
      reason: reasons.join(' · '),
      isActionable: false,
      isHeld,
      isWaitingHuman,
      isCoordination,
      isBlocked,
      isClaimed: false,
      reasons
    }
  }

  return {
    type: 'unheld',
    label: 'No known hold',
    reason: DEFAULT_UNHELD_REASON,
    isActionable: false,
    isHeld: false,
    isWaitingHuman: false,
    isCoordination: false,
    isBlocked: false,
    isClaimed: false,
    reasons: [DEFAULT_UNHELD_REASON]
  }
}

export function computeReviewQueueBreakdown(tasks: TaskNode[]): ReviewQueueBreakdown {
  const breakdown: ReviewQueueBreakdown = {
    total: tasks.length,
    unheld: 0,
    claimed: 0,
    held: 0,
    waitingHuman: 0,
    coordination: 0,
    blocked: 0
  }
  for (const task of tasks) {
    const disp = getTaskQueueDisposition(task)
    if (disp.isClaimed) {
      breakdown.claimed += 1
      continue
    }
    if (disp.type === 'unheld') {
      breakdown.unheld += 1
      continue
    }
    if (disp.isHeld) breakdown.held += 1
    if (disp.isCoordination) breakdown.coordination += 1
    if (disp.isWaitingHuman) breakdown.waitingHuman += 1
    if (disp.isBlocked) breakdown.blocked += 1
  }
  return breakdown
}

export function filterReviewTasksByDisposition<T extends TaskNode>(
  tasks: T[],
  filter: ReviewDispositionFilter
): T[] {
  if (filter === 'all') return tasks
  return tasks.filter((task) => {
    const disp = getTaskQueueDisposition(task)
    if (filter === 'unheld') return disp.type === 'unheld'
    if (filter === 'held') return disp.isHeld
    if (filter === 'coordination_human') return disp.isCoordination || disp.isWaitingHuman
    return true
  })
}

export function formatReviewQueueSubbreakdown(breakdown: ReviewQueueBreakdown): string {
  const parts: string[] = []
  if (breakdown.unheld > 0) parts.push(`${breakdown.unheld} no hold`)
  if (breakdown.claimed > 0) parts.push(`${breakdown.claimed} claimed`)
  if (breakdown.held > 0) parts.push(`${breakdown.held} held`)
  if (breakdown.waitingHuman > 0) parts.push(`${breakdown.waitingHuman} human`)
  if (breakdown.coordination > 0) parts.push(`${breakdown.coordination} container`)
  if (breakdown.blocked > 0) parts.push(`${breakdown.blocked} blocked`)
  return parts.join(' · ')
}

export function resolveReviewQueueEmptyLabel(
  query: string,
  dispositionFilter: ReviewDispositionFilter,
  totalInQueue: number,
  emptyLabel: string
): string {
  return (Boolean(query) || dispositionFilter !== 'all') && totalInQueue > 0
    ? 'No matching tasks in this queue.'
    : emptyLabel
}
