import { AGENT_ROLES, roleSatisfies, agentSatisfiesRequiredRoles, type AgentRole } from '../agents.js'
import { getImpliedRoleForReadyStatus, isImplementationRole, isTerminalTaskStatus, usesFixOwnerFallbackLane, type TaskStatus } from '../tasks/status.js'
import { comparePriority, getPriorityShortLabel } from '../tasks/priority.js'
import { readStringValue, normalizeStringArray, readBooleanFlag } from './metadata-utils.js'
import { isDependencySatisfied } from './dependency-satisfaction.js'
import { satisfiesSeparationOfDuties } from './dispatcher/dispatch.js'
import { allowsSodRelaxation, resolveLanePinnedAgentId, violatesStageSeparationOfDuties } from './task-stage-routing.js'
import { hasCompletedImplementationHandoffEvidence } from './task-metadata-merge.js'
import { evaluateReleaseDispatchPolicy, type ReleaseDispatchPolicyDecision } from './releases.js'
import { hasValidGitCandidateIdentity, isGitCandidateMetadata } from './delivery-receipt.js'
import type { DispatchTaskInput } from './dispatcher/types.js'
import type { TaskRecord, TaskGraph } from './task-record-types.js'
import type { AgentInstanceRecord } from './agents-service.js'

export function occupiedAgentIdsFromGraph(graph: TaskGraph): Set<string> {
  const out = new Set<string>()
  for (const task of graph.tasks) {
    if (task.status !== 'in_progress' && task.status !== 'review_in_progress' && task.status !== 'qa_in_progress') continue
    const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
    if (assignedAgentId) out.add(assignedAgentId)
  }
  return out
}

/** Dispatch availability only: an explicit administrative hold prevents that claim's execution,
 * but does not reserve its actor forever against independent work. Keep the generic occupied
 * view unchanged for recoverable-work/context retention; live terminal and all eligibility
 * guards still run before dispatch. This never clears a claim or releases a hold.
 */
export function occupiedAgentIdsForDispatchFromGraph(graph: TaskGraph): Set<string> {
  return occupiedAgentIdsFromGraph({
    ...graph,
    tasks: graph.tasks.filter((task) => task.releaseExecution !== 'hold')
  })
}

/**
 * Families a task is willing to be executed by, as a hard routing constraint.
 *
 * `metadata.eligibility.families` already gated what an agent could SEE (listActionableTasksByStatusFromGraph
 * below), but nothing consulted it when the scheduler picked an agent for an unassigned ready task. A
 * post-deploy Antigravity smoke was therefore auto-claimed by a live Codex QA agent: the allowlist was on
 * the row, the pull queue honoured it, and idle-wake dispatch did not (task cf8c0779). An empty or absent
 * list means unconstrained, which is the overwhelmingly common case and keeps ordinary role/capacity
 * routing untouched.
 */
export function taskAllowedAgentFamilies(metadata: Record<string, unknown> | undefined): string[] {
  const eligibility = metadata?.eligibility
  if (!eligibility || typeof eligibility !== 'object' || Array.isArray(eligibility)) return []
  return normalizeStringArray((eligibility as Record<string, unknown>).families)
}

/** True when `family` may execute this task. Unconstrained tasks admit every family. */
export function agentFamilyAllowedForTask(
  metadata: Record<string, unknown> | undefined,
  family: string | undefined
): boolean {
  const allowed = taskAllowedAgentFamilies(metadata)
  if (allowed.length === 0) return true
  return Boolean(family) && allowed.includes(family as string)
}

export function readRoutingAssignedAgentId(metadata: Record<string, unknown> | undefined): string | undefined {
  const routing = metadata?.routing
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return undefined
  return readStringValue((routing as Record<string, unknown>).assignedAgentId)
}

export function readRoutingClaimedByStatus(metadata: Record<string, unknown> | undefined): string | undefined {
  const routing = metadata?.routing
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return undefined
  return readStringValue((routing as Record<string, unknown>).claimedByStatus)
}

export function activeAgentIdsFromRoster(agents: Pick<AgentInstanceRecord, 'id' | 'isLive'>[]): Set<string> {
  return new Set(agents.filter((agent) => agent.isLive).map((agent) => agent.id))
}

export function listActionableTasksByStatusFromGraph(
  graph: TaskGraph,
  roles: AgentRole[],
  status: TaskStatus,
  agentId?: string,
  limit = 20,
  activeAgentIds?: Set<string>,
  family?: string,
  lanePinHolderAgentIds?: Set<string>
): TaskRecord[] {
  const isLead = roles.includes('lead')
  return sortTasksForPullOrder(
    graph,
    graph.tasks
      .filter((task) => task.status === status && task.blockedBy.length === 0)
      .filter((task) => {
        const metadata = task.metadata || {}
        if (isLeadLaneCoordinationContainer(task)) return false
        if (!isLead && !isNonLeadExecutableTaskForAssignment(task)) return false
        const directAssignedAgentId = readStringValue(metadata.assignedAgentId)
        const routingAssignedAgentId = readRoutingAssignedAgentId(metadata)
        const assignedAgentId = routingAssignedAgentId || directAssignedAgentId
        // Tested work is offered only to the agent that owns its integration (task 609874bf).
        if (status === 'tested' && !isLead &&
          !(agentId && (assignedAgentId === agentId || resolveLanePinnedAgentId(task) === agentId))) return false
        const allowSingleAgentSodRelaxation = Boolean(
          activeAgentIds &&
          agentId &&
          activeAgentIds.size === 1 &&
          activeAgentIds.has(agentId)
        )
        const allowSodRelaxation = allowsSodRelaxation(metadata) || allowSingleAgentSodRelaxation

        const claimedByStatus = readRoutingClaimedByStatus(metadata)
        const impliedRole = getImpliedRoleForReadyStatus(status)
        const requiredRoles = Array.isArray(metadata.requiredRoles)
          ? (metadata.requiredRoles as string[]).filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
          : []
        if (
          family &&
          !isLead &&
          (status === 'ready_for_review' || status === 'ready_for_qa') &&
          !satisfiesSeparationOfDuties(
            toDispatchTaskInput(task, requiredRoles),
            family,
            status,
            readExecutionHistory(metadata),
            allowSodRelaxation,
            agentId
          )
        ) {
          return false
        }
        if (agentId && !allowSodRelaxation && violatesStageSeparationOfDuties(metadata, status, agentId)) {
          return false
        }

        if (agentId && assignedAgentId && assignedAgentId === agentId) return true
        // The lane pin is what dispatch honours (resolveLanePinnedAgentId): a fix routed back to its
        // implementer often carries only routing.implementationAssignedAgentId. Reading it here too
        // keeps a bystander from pulling it while the pinned agent still holds its pin (task c394bc51).
        const lanePinnedAgentId = resolveLanePinnedAgentId(task)
        if (agentId && lanePinnedAgentId === agentId) return true
        const lanePinHolders = lanePinHolderAgentIds ?? activeAgentIds
        if (lanePinnedAgentId && lanePinHolders && lanePinHolders.has(lanePinnedAgentId)) return false
        const assignedAgentSingleAgentRelaxed = Boolean(
          activeAgentIds &&
          assignedAgentId &&
          activeAgentIds.size === 1 &&
          activeAgentIds.has(assignedAgentId)
        )
        const assignedAgentViolatesStageSod = Boolean(
          assignedAgentId &&
          !assignedAgentSingleAgentRelaxed &&
          !allowsSodRelaxation(metadata) &&
          violatesStageSeparationOfDuties(metadata, status, assignedAgentId)
        )

        const directAssignmentHasCurrentStageRole = Boolean(
          impliedRole && requiredRoles.length > 0 && agentSatisfiesRequiredRoles([impliedRole], requiredRoles)
        )
        const directAssignmentIsPriorExecutionClaim = Boolean(
          directAssignedAgentId &&
          (
            (claimedByStatus && claimedByStatus !== task.status) ||
            (impliedRole && !directAssignmentHasCurrentStageRole)
          ) &&
          (task.status === 'ready_for_review' || task.status === 'ready_for_qa')
        )
        const effectivePinnedAgentId = routingAssignedAgentId ||
          (directAssignmentIsPriorExecutionClaim ? undefined : directAssignedAgentId)
        const stageValidPinnedAgentId = assignedAgentViolatesStageSod ? undefined : effectivePinnedAgentId

        if (stageValidPinnedAgentId && activeAgentIds && activeAgentIds.has(stageValidPinnedAgentId)) {
          return false
        }

        // Same allowlist the scheduler now enforces, read through the shared helper so the two
        // cannot drift. The lead keeps its existing exemption here.
        if (!isLead && family && !agentFamilyAllowedForTask(metadata, family)) return false

        const ownerAgent = typeof metadata.ownerAgent === 'string' ? metadata.ownerAgent : undefined
        if (family && ownerAgent === family) return true

        if (impliedRole) {
          return roleSatisfies(impliedRole, roles) || isLead
        }

        if (requiredRoles.length === 0 || usesFixOwnerFallbackLane(status, requiredRoles)) {
          return roleSatisfies('dev', roles) || isLead
        }
        return agentSatisfiesRequiredRoles(roles, requiredRoles) || isLead
      })
  ).slice(0, limit)
}

export function isTaskWaitingForHuman(metadata: Record<string, unknown> | undefined): boolean {
  return readStringValue(metadata?.activityState) === 'waiting_for_human' ||
    Boolean(readStringValue(metadata?.waitingForHumanReason) || readStringValue(metadata?.waitingForHumanApprovalId)) ||
    readStringValue(metadata?.requiredActor) === 'operator' ||
    readStringValue(metadata?.blockedReason) === 'awaiting_operator'
}

export function isNonLeadExecutableTaskForAssignment(
  task: Pick<TaskRecord, 'status' | 'metadata'> & { blockedBy?: readonly unknown[]; releaseState?: string | null }
): boolean {
  if (!isSchedulerWakeStatus(task.status)) return false
  if (!isReleaseEligibleForNewClaim(task)) return false
  if ((task.blockedBy || []).length > 0) return false
  if (isLeadLaneCoordinationContainer(task)) return false
  const metadata = task.metadata || {}
  if (describeReadyImplementationRoleMismatch(task)) return false
  if (isTaskWaitingForHuman(metadata)) return false
  if (readStringValue(metadata.kind) === 'ready_backlog_checkpoint') return false
  if (task.status === 'ready_for_qa' && isGitCandidateMetadata(metadata) && !hasReviewApprovedCandidate(metadata)) return false

  const requiredRoles = normalizeStringArray(metadata.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
  if (requiredRoles.length > 0 && requiredRoles.every((role) => role === 'lead')) return false
  return true
}

export const READY_IMPLEMENTATION_ROLE_MISMATCH_GUIDANCE =
  'ready is an implementation stage; requiredRoles cannot skip stages. For a standalone read-only review of existing work, record the actual source/artifact and scope in reviewInstructions or a completed handoff, then ask the lead to explicitly move the ready/blocked task to ready_for_review with requiredRoles reviewer and an independent reviewer pin. Do not claim in_progress or add a dev role to perform the review. Planning, release and separation-of-duties gates still apply. For QA of an existing Git candidate, use its reviewed ready_for_qa task.'

export function describeReadyImplementationRoleMismatch(task: Pick<TaskRecord, 'status' | 'metadata'>): string | null {
  const roles = normalizeStringArray(task.metadata?.requiredRoles)
    .filter((role): role is AgentRole => AGENT_ROLES.includes(role as AgentRole))
  const kind = readStringValue(task.metadata?.kind)
  if (kind === 'ready_backlog_checkpoint' && roles.length > 0 && roles.every((role) => role === 'lead')) return null
  if (kind === 'pr_review' && roles.includes('reviewer')) return null
  if (task.status !== 'ready' || roles.length === 0 || roles.some(isImplementationRole)) return null
  return READY_IMPLEMENTATION_ROLE_MISMATCH_GUIDANCE
}

// The QA claim on a Git candidate is refused unless review approval froze exactly the current
// evidence (delivery-guards), so other ready_for_qa work is not dispatchable (task f7ed80c4).
function hasReviewApprovedCandidate(metadata: Record<string, unknown>): boolean {
  const reviewed = metadata.reviewedCandidate
  const evidence = metadata.evidence
  if (!reviewed || typeof reviewed !== 'object' || Array.isArray(reviewed)) return false
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false
  const commit = readStringValue((reviewed as Record<string, unknown>).commit)
  const branch = readStringValue((reviewed as Record<string, unknown>).branch)
  return hasValidGitCandidateIdentity({ commit, branch }) &&
    commit === readStringValue((evidence as Record<string, unknown>).commit) &&
    branch === readStringValue((evidence as Record<string, unknown>).branch)
}

// A release gates only the first implementation claim. Graph nodes resolve these fields once;
// unjoined TaskRecords deliberately keep their existing behavior.
//
// Eligibility reads the release's stored execution mode, never its lifecycle state: a planned
// release running in `selective` dispatches its allow_early tasks, and an active release parked in
// `planning_only` dispatches nothing. Callers apply this in addition to every other gate.
//
// The release execution mode gates only that first claim (task 509ae8be). An explicit task hold
// gates every waiting stage, review, QA and tested included, because each of them is a new claim
// a hold is set to stop (task 609874bf). Work already claimed is never pulled back by a hold.
export function releaseClaimPolicy(
  task: Pick<TaskRecord, 'status'> & { releaseExecutionMode?: string | null; releaseExecution?: string | null }
): ReleaseDispatchPolicyDecision {
  if (task.status === 'ready') {
    return evaluateReleaseDispatchPolicy({
      executionMode: task.releaseExecutionMode ?? null,
      taskReleaseExecution: task.releaseExecution ?? null
    })
  }
  if (!isSchedulerWakeStatus(task.status)) return { eligible: true }
  return evaluateReleaseDispatchPolicy({ executionMode: null, taskReleaseExecution: task.releaseExecution ?? null })
}

export function isReleaseEligibleForNewClaim(
  task: Pick<TaskRecord, 'status'> & { releaseExecutionMode?: string | null; releaseExecution?: string | null }
): boolean {
  return releaseClaimPolicy(task).eligible
}

// A backlogDecision.held stamped by the assigned-not-claimed watchdog's loop
// breaker is a dispatch-history artifact, not a structural coordination
// container. If the task has since been given a fresh assignedAgentId (a
// legitimate reassignment by the lead/reviewer), the hold is stale and should
// be cleared instead of silently re-unassigning the new pin.
export function isStaleAssignedNotClaimedHold(
  task: Pick<TaskRecord, 'metadata'>
): boolean {
  const metadata = task.metadata || {}
  const backlogDecision = metadata.backlogDecision
  const reasonCode = backlogDecision && typeof backlogDecision === 'object' && !Array.isArray(backlogDecision)
    ? readStringValue((backlogDecision as Record<string, unknown>).reasonCode)
    : undefined
  if (reasonCode !== 'assigned_not_claimed_retry_exhausted') return false
  return Boolean(readStringValue(metadata.assignedAgentId))
}

// Post-implementation stages are only reachable through actual execution, and a
// recorded implementer/in_progress transition proves the same for a task sent
// back to ready. Backlog holds (awaiting_lead_checkpoint, lead_lane_decomposition_required,
// assigned_not_claimed loop breaks, ...) describe the moment they were stamped —
// once execution evidence exists they are stale history, not task shape.
export function hasOrdinaryExecutionEvidence(
  task: Pick<TaskRecord, 'status' | 'metadata'>
): boolean {
  if (
    task.status === 'ready_for_review' ||
    task.status === 'ready_for_qa' ||
    task.status === 'changes_required' ||
    task.status === 'qa_failed'
  ) return true
  const metadata = task.metadata || {}
  if (readStringValue(metadata.lastImplementerAgentId)) return true
  const routingImplementer = readStringValue(
    (metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
      ? (metadata.routing as Record<string, unknown>)
      : {}).lastImplementerAgentId
  )
  if (routingImplementer) return true
  const execution = metadata.execution
  if (execution && typeof execution === 'object' && !Array.isArray(execution)) {
    if (readStringValue((execution as Record<string, unknown>).inProgressSince)) return true
  }
  return hasCompletedImplementationHandoffEvidence(metadata)
}

/**
 * A child a summary's planner created as `ready` before the lead approved it (task e342a021). Its
 * workflow row reads planning, but only an explicit `executionReady: false` used to stop dispatch,
 * so 9069d757 was assigned and woken half a second after creation, before its dependencies were
 * attached. Until the lead approves it (executionReady or planStatus approved) it is coordination
 * work for the lead. Standalone tasks and children already in execution are unaffected.
 */
export function isUnapprovedSummaryChildPlan(task: Pick<TaskRecord, 'status' | 'metadata'>): boolean {
  if (task.status !== 'ready') return false
  const metadata = task.metadata || {}
  if (!readStringValue(metadata.parentSummaryTaskId)) return false
  if (readBooleanFlag(metadata.executionReady) === true) return false
  if (readStringValue(metadata.planStatus) === 'approved') return false
  return !hasOrdinaryExecutionEvidence(task)
}

export function isLeadLaneCoordinationContainer(
  task: Pick<TaskRecord, 'status' | 'metadata'> & { blockedBy?: readonly unknown[] }
): boolean {
  if (!isSchedulerWakeStatus(task.status)) return false
  if ((task.blockedBy || []).length > 0) return false
  const metadata = task.metadata || {}
  if (readBooleanFlag(metadata.isSummaryTask) === true || readBooleanFlag(metadata.summaryTask) === true) return true
  if (readBooleanFlag(metadata.executionReady) === false) return true
  if (isUnapprovedSummaryChildPlan(task)) return true

  const backlogDecision = metadata.backlogDecision
  if (backlogDecision && typeof backlogDecision === 'object' && !Array.isArray(backlogDecision)) {
    if (
      readStringValue((backlogDecision as Record<string, unknown>).outcome) === 'held' &&
      !hasOrdinaryExecutionEvidence(task)
    ) return true
  }

  const portfolio = metadata.portfolio
  if (portfolio && typeof portfolio === 'object' && !Array.isArray(portfolio)) {
    const lane = readStringValue((portfolio as Record<string, unknown>).lane)
    if (lane === 'backlog' || lane === 'parked') return true
  }

  const requiredRoles = normalizeStringArray(metadata.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
  if (requiredRoles.length > 0 && requiredRoles.every((role) => role === 'lead')) {
    return readStringValue(metadata.kind) !== 'ready_backlog_checkpoint'
  }
  return false
}

function readExecutionHistory(metadata: Record<string, unknown>): unknown[] {
  const execution = metadata.execution
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return []
  const history = (execution as Record<string, unknown>).history
  return Array.isArray(history) ? history : []
}

function toDispatchTaskInput(
  task: Pick<TaskRecord, 'id' | 'title' | 'status' | 'priority' | 'complexity' | 'updatedAt' | 'ownerAgent' | 'metadata'> & {
    releaseState?: 'planned' | 'active' | 'released' | 'cancelled' | null
    releaseExecutionMode?: 'planning_only' | 'selective' | 'open' | null
    releaseExecution?: 'inherit' | 'allow_early' | 'hold' | null
  },
  requiredRoles: AgentRole[]
): DispatchTaskInput {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    complexity: task.complexity ?? 3,
    updatedAt: task.updatedAt,
    requiredRoles,
    assignedAgentId: readStringValue(task.metadata?.assignedAgentId),
    ownerAgent: task.ownerAgent ?? readStringValue(task.metadata?.ownerAgent),
    criticalPath: readBooleanFlag(task.metadata?.criticalPath) === true,
    dependentCount: 0,
    executionReady: true,
    releaseState: task.releaseState,
    releaseExecutionMode: task.releaseExecutionMode ?? null,
    releaseExecution: task.releaseExecution ?? null,
    metadata: task.metadata
  } as DispatchTaskInput
}

export type TaskDurationUnit = 'minutes' | 'hours' | 'days' | 'points'

export interface TaskCriticalityMetrics {
  taskId: string
  scopeKey: string
  inActiveSummary: boolean
  manualCriticalPath: boolean
  criticalPath: boolean
  /** Count of open in-scope tasks where this task is the ONLY remaining unsatisfied blocker. */
  soleBlockerCount: number
  /** Bounded list (up to 5) of open in-scope task IDs immediately unblocked when this task finishes. */
  soleBlockerOf: string[]
  /** Longest remaining open hard-dependency chain length (in edges) reachable from this task in scope. */
  downstreamDepth: number
  /** Count of open in-scope tasks directly blocked by an unsatisfied hard dependency on this task. */
  directDependentCount: number
  /** Count of open tasks outside this task's active milestone/release scope that depend on it. */
  outOfScopeDependentCount: number
  /**
   * 'estimated' ONLY when every task on the reachable open in-scope chain has a valid positive finite
   * numeric duration estimate and a matching unit. Otherwise 'unknown' (edge-depth approximation with
   * no fabricated critical-time or slack claim).
   */
  durationModel: 'unknown' | 'estimated'
  durationUnit: TaskDurationUnit | null
  criticalPathDuration: number | null
  slack: number | null
}

export interface TaskCriticalityDiagnostic {
  priority: string
  scopeKey: string
  inActiveSummary: boolean
  manualCriticalPath: boolean
  criticalPath: boolean
  soleBlockerCount: number
  soleBlockerOf: string[]
  downstreamDepth: number
  directDependentCount: number
  outOfScopeDependentCount: number
  stageBottleneck: boolean
  durationModel: 'unknown' | 'estimated'
  durationUnit: TaskDurationUnit | null
  criticalPathDuration: number | null
  slack: number | null
  /**
   * Explicit starvation disclosure: age (`updatedAt`) breaks ties only at equal priority and equal
   * dependency criticality. It does NOT guarantee bounded wait time under continuous higher-ranked
   * arrivals, by design to avoid hidden priority overrides or arbitrary decay constants.
   */
  starvationPolicy: 'age_tie_break_only'
  summary: string
}

const MAX_SOLE_BLOCKER_IDS = 5

function hasManualCriticalPathFlag(metadata: Record<string, unknown> | undefined): boolean {
  if (readBooleanFlag(metadata?.criticalPath) === true) return true
  const routing = metadata?.routing
  if (routing && typeof routing === 'object' && !Array.isArray(routing)) {
    if (readBooleanFlag((routing as Record<string, unknown>).criticalPath) === true) return true
  }
  return false
}

function normalizeDurationUnit(raw: unknown): TaskDurationUnit | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'm' || normalized === 'min' || normalized === 'mins' || normalized === 'minute' || normalized === 'minutes') {
    return 'minutes'
  }
  if (normalized === 'h' || normalized === 'hr' || normalized === 'hrs' || normalized === 'hour' || normalized === 'hours') {
    return 'hours'
  }
  if (normalized === 'd' || normalized === 'day' || normalized === 'days') {
    return 'days'
  }
  if (normalized === 'pt' || normalized === 'pts' || normalized === 'point' || normalized === 'points') {
    return 'points'
  }
  return null
}

function readTaskDurationEstimate(
  metadata: Record<string, unknown> | undefined
): { value: number; unit: TaskDurationUnit } | null {
  if (!metadata) return null
  const candidates: Array<{ value: unknown; unit: unknown }> = []
  const directEstimate = metadata.estimatedDuration ?? metadata.durationEstimate
  if (directEstimate && typeof directEstimate === 'object' && !Array.isArray(directEstimate)) {
    const obj = directEstimate as Record<string, unknown>
    candidates.push({ value: obj.value ?? obj.amount ?? obj.duration, unit: obj.unit ?? metadata.durationUnit ?? metadata.estimateUnit })
  } else if (directEstimate !== undefined) {
    candidates.push({ value: directEstimate, unit: metadata.durationUnit ?? metadata.estimateUnit })
  }
  if (metadata.estimatedMinutes !== undefined) {
    candidates.push({ value: metadata.estimatedMinutes, unit: 'minutes' })
  }
  if (metadata.estimatedHours !== undefined) {
    candidates.push({ value: metadata.estimatedHours, unit: 'hours' })
  }
  const routing = metadata.routing
  if (routing && typeof routing === 'object' && !Array.isArray(routing)) {
    const r = routing as Record<string, unknown>
    if (r.estimatedDuration !== undefined) {
      candidates.push({ value: r.estimatedDuration, unit: r.durationUnit ?? metadata.durationUnit })
    }
  }
  for (const candidate of candidates) {
    const num = typeof candidate.value === 'number' ? candidate.value : Number.NaN
    const unit = normalizeDurationUnit(candidate.unit)
    if (Number.isFinite(num) && num > 0 && unit) {
      return { value: num, unit }
    }
  }
  return null
}

export function resolveTaskMilestoneScopeKey(
  task: Pick<TaskRecord, 'metadata' | 'releaseId'>,
  activeSummaryTaskIds: ReadonlySet<string>
): string {
  const metadata = task.metadata || {}
  const summaryId =
    readStringValue(metadata.parentSummaryTaskId) ||
    readStringValue(metadata.summaryTaskId) ||
    readStringValue(metadata.parentTaskId)
  if (summaryId && activeSummaryTaskIds.has(summaryId)) {
    return `summary:${summaryId}`
  }
  const releaseId = readStringValue(task.releaseId) || readStringValue(metadata.releaseId)
  if (releaseId) {
    return `release:${releaseId}`
  }
  return 'global'
}

function isDependentInMilestoneScope(blockerScopeKey: string, dependentScopeKey: string): boolean {
  if (blockerScopeKey === 'global') return true
  return blockerScopeKey === dependentScopeKey
}

/**
 * Compute scoped hard-dependency criticality and unblock impact across `graph`.
 *
 * Domain rules enforced:
 * 1. Only unsatisfied hard dependency edges between existing, non-terminal tasks count
 *    (`!isTerminalTaskStatus(dependent.status)` and `!isDependencySatisfied(dep.depType, blocker)`).
 * 2. In-scope dependents (matching active summary or release scope, or any open dependent when the
 *    blocker is unscoped `'global'`) contribute to `soleBlockerCount`, `downstreamDepth`, and
 *    `directDependentCount`. Cross-scope open dependents are recorded in `outOfScopeDependentCount`
 *    so outside/parked work never inflates active-sprint pull order.
 * 3. Cycles in `graph.dependencies` are identified and condensed deterministically via Tarjan's Strongly
 *    Connected Components (SCC) algorithm. Multi-node cycle components receive `downstreamDepth: 0`, and
 *    upstream acyclic nodes feeding a cycle receive stable, permutation-invariant depth metrics without
 *    traversal truncation.
 * 4. Duration-weighted critical path and total float/slack (`durationModel: 'estimated'`) are computed
 *    using standard textbook Critical Path Method (CPM) forward and backward passes within closed,
 *    single-milestone scopes where all tasks carry valid positive finite duration estimates that normalize
 *    to a common unit (minutes or points). Any task whose reachable in-scope dependencies cross milestone
 *    scope boundaries (e.g. global unscoped blockers of release-scoped or active-summary tasks) is
 *    conservatively downgraded to `durationModel: 'unknown'` (null duration/slack) so cross-boundary chains
 *    never inflate duration confidence without complete cross-milestone estimates.
 */
export function buildTaskCriticalityMap(graph: TaskGraph): Map<string, TaskCriticalityMetrics> {
  const activeSummaryTaskIds = buildActiveSummaryTaskIdSet(graph)
  const taskById = new Map<string, TaskRecord>()
  const scopeByTaskId = new Map<string, string>()
  const inActiveSummaryByTaskId = new Map<string, boolean>()

  for (const task of graph.tasks) {
    taskById.set(task.id, task)
    scopeByTaskId.set(task.id, resolveTaskMilestoneScopeKey(task, activeSummaryTaskIds))
    inActiveSummaryByTaskId.set(task.id, taskBelongsToActiveSummary(task, activeSummaryTaskIds))
  }

  // Track unique unsatisfied open blockers per open dependent task, and outgoing open dependents per blocker.
  const openBlockersByDependentId = new Map<string, Set<string>>()
  const inScopeDependentsByBlockerId = new Map<string, Set<string>>()
  const outOfScopeDependentsByBlockerId = new Map<string, Set<string>>()

  for (const dep of graph.dependencies) {
    const dependentTask = taskById.get(dep.taskId)
    const blockerTask = taskById.get(dep.dependsOnTaskId)
    if (!dependentTask || !blockerTask) continue
    if (dep.taskId === dep.dependsOnTaskId) continue
    if (isTerminalTaskStatus(dependentTask.status)) continue
    if (isTerminalTaskStatus(blockerTask.status)) continue
    if (isDependencySatisfied(dep.depType, blockerTask)) continue

    let blockers = openBlockersByDependentId.get(dep.taskId)
    if (!blockers) {
      blockers = new Set<string>()
      openBlockersByDependentId.set(dep.taskId, blockers)
    }
    blockers.add(dep.dependsOnTaskId)

    const blockerScope = scopeByTaskId.get(dep.dependsOnTaskId) || 'global'
    const dependentScope = scopeByTaskId.get(dep.taskId) || 'global'
    if (isDependentInMilestoneScope(blockerScope, dependentScope)) {
      let inScope = inScopeDependentsByBlockerId.get(dep.dependsOnTaskId)
      if (!inScope) {
        inScope = new Set<string>()
        inScopeDependentsByBlockerId.set(dep.dependsOnTaskId, inScope)
      }
      inScope.add(dep.taskId)
    } else {
      let outScope = outOfScopeDependentsByBlockerId.get(dep.dependsOnTaskId)
      if (!outScope) {
        outScope = new Set<string>()
        outOfScopeDependentsByBlockerId.set(dep.dependsOnTaskId, outScope)
      }
      outScope.add(dep.taskId)
    }
  }

  // 1. Identify all open (non-terminal) task IDs.
  const openTaskIds = new Set<string>()
  for (const task of graph.tasks) {
    if (!isTerminalTaskStatus(task.status)) {
      openTaskIds.add(task.id)
    }
  }

  // 2. Tarjan's Strongly Connected Components (SCC) on inScopeDependentsByBlockerId.
  // Sort node and neighbor iterations lexicographically to guarantee 100% deterministic,
  // permutation-invariant traversal across any input task array order.
  const sortedOpenTaskIds = [...openTaskIds].sort((a, b) => a.localeCompare(b))
  let tarjanIndex = 0
  const indices = new Map<string, number>()
  const lowlinks = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const sccs: string[][] = []

  const strongConnect = (u: string) => {
    indices.set(u, tarjanIndex)
    lowlinks.set(u, tarjanIndex)
    tarjanIndex++
    stack.push(u)
    onStack.add(u)

    const rawDependents = inScopeDependentsByBlockerId.get(u)
    if (rawDependents) {
      const sortedDeps = [...rawDependents].sort((a, b) => a.localeCompare(b))
      for (const v of sortedDeps) {
        if (!indices.has(v)) {
          strongConnect(v)
          const lowU = lowlinks.get(u)!
          const lowV = lowlinks.get(v)!
          if (lowV < lowU) lowlinks.set(u, lowV)
        } else if (onStack.has(v)) {
          const lowU = lowlinks.get(u)!
          const idxV = indices.get(v)!
          if (idxV < lowU) lowlinks.set(u, idxV)
        }
      }
    }

    if (lowlinks.get(u) === indices.get(u)) {
      const scc: string[] = []
      while (true) {
        const w = stack.pop()!
        onStack.delete(w)
        scc.push(w)
        if (w === u) break
      }
      sccs.push(scc)
    }
  }

  for (const taskId of sortedOpenTaskIds) {
    if (!indices.has(taskId)) {
      strongConnect(taskId)
    }
  }

  // 3. Classify cycle components and compute downstream depth in the condensed DAG.
  // Tarjan's sccs list is in reverse topological order (leaves/downstream components first).
  // Cycle members are marked with downstreamDepth: 0, preventing partial traversal memoization.
  const inCycleTaskIds = new Set<string>()
  const downstreamDepthByTaskId = new Map<string, number>()

  for (const scc of sccs) {
    const isCycle = scc.length > 1 || (scc.length === 1 && (inScopeDependentsByBlockerId.get(scc[0])?.has(scc[0]) ?? false))
    if (isCycle) {
      for (const taskId of scc) {
        inCycleTaskIds.add(taskId)
        downstreamDepthByTaskId.set(taskId, 0)
      }
    } else {
      const taskId = scc[0]
      const dependents = inScopeDependentsByBlockerId.get(taskId)
      if (!dependents || dependents.size === 0) {
        downstreamDepthByTaskId.set(taskId, 0)
      } else {
        let maxChildDepth = -1
        for (const depId of dependents) {
          const childDepth = downstreamDepthByTaskId.get(depId) ?? 0
          if (childDepth > maxChildDepth) {
            maxChildDepth = childDepth
          }
        }
        downstreamDepthByTaskId.set(taskId, maxChildDepth >= 0 ? 1 + maxChildDepth : 0)
      }
    }
  }

  // 4. Group open tasks by milestone scope and evaluate Critical Path Method (CPM) timing.
  // For each scope:
  // - A scope has valid estimated durations ONLY if:
  //   a) None of its open tasks participate in any cycle (inCycleTaskIds), AND
  //   b) None of its open tasks have boundary-crossing dependencies across milestone scopes (crossScopeTaskIds), AND
  //   c) Every open task in that scope has a valid positive finite duration estimate, AND
  //   d) All estimates in that scope can be normalized to a common unit ('minutes' or 'points').
  // When valid, standard forward and backward CPM passes compute earliest/latest start/finish,
  // exact total slack (LF - EF = LS - ES), and the duration of the critical path passing through each task.
  //
  // Identify tasks whose reachable in-scope dependencies cross milestone scope boundaries.
  // When an unscoped ('global') task blocks a scoped task (e.g. in a release or active summary),
  // the counted dependency metrics span across scopes. Because CPM requires every task in the
  // reachable chain to carry valid estimates in the same unit, boundary-crossing timing cannot
  // be evaluated as a closed single-scope milestone and is conservatively downgraded to unknown.
  const crossScopeTaskIds = new Set<string>()
  for (const [blockerId, inScopeDeps] of inScopeDependentsByBlockerId.entries()) {
    const bScope = scopeByTaskId.get(blockerId) || 'global'
    for (const depId of inScopeDeps) {
      const dScope = scopeByTaskId.get(depId) || 'global'
      if (bScope !== dScope) {
        crossScopeTaskIds.add(blockerId)
        crossScopeTaskIds.add(depId)
      }
    }
  }

  if (crossScopeTaskIds.size > 0) {
    const queue = [...crossScopeTaskIds]
    while (queue.length > 0) {
      const curr = queue.pop()!
      const deps = inScopeDependentsByBlockerId.get(curr)
      if (deps) {
        for (const depId of deps) {
          if (!crossScopeTaskIds.has(depId)) {
            crossScopeTaskIds.add(depId)
            queue.push(depId)
          }
        }
      }
      const blockers = openBlockersByDependentId.get(curr)
      if (blockers) {
        for (const blockerId of blockers) {
          if (!crossScopeTaskIds.has(blockerId)) {
            crossScopeTaskIds.add(blockerId)
            queue.push(blockerId)
          }
        }
      }
    }
  }

  const tasksByScope = new Map<string, string[]>()
  for (const task of graph.tasks) {
    if (isTerminalTaskStatus(task.status)) continue
    const scopeKey = scopeByTaskId.get(task.id) || 'global'
    let list = tasksByScope.get(scopeKey)
    if (!list) {
      list = []
      tasksByScope.set(scopeKey, list)
    }
    list.push(task.id)
  }

  const rawEstimateByTaskId = new Map<string, { value: number; unit: TaskDurationUnit } | null>()
  for (const task of graph.tasks) {
    rawEstimateByTaskId.set(task.id, readTaskDurationEstimate(task.metadata))
  }

  interface CpmTaskResult {
    criticalPathDuration: number
    slack: number
    durationUnit: TaskDurationUnit
  }
  const cpmByTaskId = new Map<string, CpmTaskResult>()

  for (const [scopeKey, memberIds] of tasksByScope.entries()) {
    if (memberIds.length === 0) continue

    if (memberIds.some((id) => inCycleTaskIds.has(id) || crossScopeTaskIds.has(id))) continue

    let targetUnit: TaskDurationUnit | null = null
    let canNormalize = true
    const normalizedDurations = new Map<string, number>()

    for (const memberId of memberIds) {
      const est = rawEstimateByTaskId.get(memberId)
      if (!est || !Number.isFinite(est.value) || est.value <= 0) {
        canNormalize = false
        break
      }
      if (est.unit === 'points') {
        if (targetUnit !== null && targetUnit !== 'points') {
          canNormalize = false
          break
        }
        targetUnit = 'points'
        normalizedDurations.set(memberId, est.value)
      } else {
        if (targetUnit !== null && targetUnit !== 'minutes') {
          canNormalize = false
          break
        }
        targetUnit = 'minutes'
        const mins = est.unit === 'hours' ? est.value * 60 : (est.unit === 'days' ? est.value * 1440 : est.value)
        normalizedDurations.set(memberId, mins)
      }
    }

    if (!canNormalize || !targetUnit) continue

    const memberIdSet = new Set(memberIds)
    const topoMembers = sccs
      .slice()
      .reverse()
      .flat()
      .filter((id) => memberIdSet.has(id))

    // Forward pass: Earliest Start (ES) and Earliest Finish (EF)
    const earliestStart = new Map<string, number>()
    const earliestFinish = new Map<string, number>()
    let milestoneDuration = 0

    for (const taskId of topoMembers) {
      const dur = normalizedDurations.get(taskId)!
      const blockers = openBlockersByDependentId.get(taskId)
      let maxBlockerEF = 0
      if (blockers) {
        for (const blockerId of blockers) {
          if (memberIdSet.has(blockerId)) {
            const bEF = earliestFinish.get(blockerId) ?? 0
            if (bEF > maxBlockerEF) maxBlockerEF = bEF
          }
        }
      }
      earliestStart.set(taskId, maxBlockerEF)
      const ef = maxBlockerEF + dur
      earliestFinish.set(taskId, ef)
      if (ef > milestoneDuration) {
        milestoneDuration = ef
      }
    }

    // Backward pass: Latest Finish (LF) and Latest Start (LS)
    const latestFinish = new Map<string, number>()
    const latestStart = new Map<string, number>()

    for (let i = topoMembers.length - 1; i >= 0; i--) {
      const taskId = topoMembers[i]
      const dur = normalizedDurations.get(taskId)!
      const dependents = inScopeDependentsByBlockerId.get(taskId)
      let minDepLS = milestoneDuration
      if (dependents) {
        for (const depId of dependents) {
          if (memberIdSet.has(depId)) {
            const dLS = latestStart.get(depId) ?? milestoneDuration
            if (dLS < minDepLS) minDepLS = dLS
          }
        }
      }
      latestFinish.set(taskId, minDepLS)
      latestStart.set(taskId, minDepLS - dur)
    }

    // Exact Total Slack (Float) and criticalPathDuration (milestone duration - slack)
    for (const taskId of topoMembers) {
      const es = earliestStart.get(taskId)!
      const ls = latestStart.get(taskId)!
      const slack = Math.max(0, ls - es)
      const criticalPathDuration = Math.max(0, milestoneDuration - slack)
      cpmByTaskId.set(taskId, {
        criticalPathDuration,
        slack,
        durationUnit: targetUnit
      })
    }
  }

  const metricsByTaskId = new Map<string, TaskCriticalityMetrics>()
  for (const task of graph.tasks) {
    const scopeKey = scopeByTaskId.get(task.id) || 'global'
    const inActiveSummary = inActiveSummaryByTaskId.get(task.id) === true
    const manualCriticalPath = hasManualCriticalPathFlag(task.metadata)
    const inScopeDependents = inScopeDependentsByBlockerId.get(task.id)
    const outOfScopeDependents = outOfScopeDependentsByBlockerId.get(task.id)
    const directDependentCount = inScopeDependents ? inScopeDependents.size : 0
    const outOfScopeDependentCount = outOfScopeDependents ? outOfScopeDependents.size : 0

    const soleBlockerAll: string[] = []
    if (inScopeDependents) {
      for (const depTaskId of inScopeDependents) {
        const blockers = openBlockersByDependentId.get(depTaskId)
        if (blockers && blockers.size === 1 && blockers.has(task.id)) {
          soleBlockerAll.push(depTaskId)
        }
      }
      soleBlockerAll.sort((a, b) => a.localeCompare(b))
    }
    const soleBlockerCount = soleBlockerAll.length
    const soleBlockerOf = soleBlockerAll.slice(0, MAX_SOLE_BLOCKER_IDS)
    const downstreamDepth = downstreamDepthByTaskId.get(task.id) ?? 0
    const criticalPath =
      manualCriticalPath ||
      soleBlockerCount > 0 ||
      downstreamDepth > 0 ||
      directDependentCount > 0

    const cpm = cpmByTaskId.get(task.id)

    metricsByTaskId.set(task.id, {
      taskId: task.id,
      scopeKey,
      inActiveSummary,
      manualCriticalPath,
      criticalPath,
      soleBlockerCount,
      soleBlockerOf,
      downstreamDepth,
      directDependentCount,
      outOfScopeDependentCount,
      durationModel: cpm ? 'estimated' : 'unknown',
      durationUnit: cpm ? cpm.durationUnit : null,
      criticalPathDuration: cpm ? cpm.criticalPathDuration : null,
      slack: cpm ? cpm.slack : null
    })
  }

  return metricsByTaskId
}

export function describeTaskCriticalityDiagnostic(
  graph: TaskGraph,
  task: Pick<TaskRecord, 'id' | 'status' | 'priority' | 'updatedAt' | 'metadata' | 'releaseId'>,
  precomputedMap?: ReadonlyMap<string, TaskCriticalityMetrics>
): TaskCriticalityDiagnostic {
  const criticalityMap = precomputedMap ?? buildTaskCriticalityMap(graph)
  const activeSummaryTaskIds = buildActiveSummaryTaskIdSet(graph)
  const metrics = criticalityMap.get(task.id) ?? {
    taskId: task.id,
    scopeKey: resolveTaskMilestoneScopeKey(task, activeSummaryTaskIds),
    inActiveSummary: taskBelongsToActiveSummary(task, activeSummaryTaskIds),
    manualCriticalPath: hasManualCriticalPathFlag(task.metadata),
    criticalPath: hasManualCriticalPathFlag(task.metadata),
    soleBlockerCount: 0,
    soleBlockerOf: [],
    downstreamDepth: 0,
    directDependentCount: 0,
    outOfScopeDependentCount: 0,
    durationModel: 'unknown' as const,
    durationUnit: null,
    criticalPathDuration: null,
    slack: null
  }
  const priorityLabel = getPriorityShortLabel(task.priority)
  const stageBottleneck = isReviewOrQaBottleneckStatus(task.status)
  const parts: string[] = [`priority ${priorityLabel}`]
  if (metrics.inActiveSummary) parts.push(`active milestone (${metrics.scopeKey})`)
  else if (metrics.scopeKey !== 'global') parts.push(`scope ${metrics.scopeKey}`)
  if (metrics.manualCriticalPath) parts.push('manual critical-path override')
  if (metrics.soleBlockerCount > 0) {
    parts.push(`sole open blocker for ${metrics.soleBlockerCount} task${metrics.soleBlockerCount === 1 ? '' : 's'} (${metrics.soleBlockerOf.join(', ')})`)
  }
  if (metrics.downstreamDepth > 0) {
    parts.push(`remaining open chain depth ${metrics.downstreamDepth}`)
  }
  if (metrics.directDependentCount > 0) {
    parts.push(`direct open dependents ${metrics.directDependentCount}`)
  }
  if (stageBottleneck) {
    parts.push(`${task.status} bottleneck`)
  }
  if (metrics.durationModel === 'estimated' && metrics.criticalPathDuration !== null && metrics.durationUnit) {
    parts.push(`duration model: estimated (${metrics.criticalPathDuration} ${metrics.durationUnit}, slack ${metrics.slack ?? 0} ${metrics.durationUnit})`)
  } else {
    parts.push('duration model: unknown (edge-depth approximation; no critical-time/slack claimed)')
  }

  return {
    priority: priorityLabel,
    scopeKey: metrics.scopeKey,
    inActiveSummary: metrics.inActiveSummary,
    manualCriticalPath: metrics.manualCriticalPath,
    criticalPath: metrics.criticalPath,
    soleBlockerCount: metrics.soleBlockerCount,
    soleBlockerOf: metrics.soleBlockerOf,
    downstreamDepth: metrics.downstreamDepth,
    directDependentCount: metrics.directDependentCount,
    outOfScopeDependentCount: metrics.outOfScopeDependentCount,
    stageBottleneck,
    durationModel: metrics.durationModel,
    durationUnit: metrics.durationUnit,
    criticalPathDuration: metrics.criticalPathDuration,
    slack: metrics.slack,
    starvationPolicy: 'age_tie_break_only',
    summary: parts.join('; ')
  }
}

export function buildDependentCountMap(
  graph: TaskGraph,
  precomputedCriticalityMap?: ReadonlyMap<string, TaskCriticalityMetrics>
): Map<string, number> {
  const dependentCountByTaskId = new Map<string, number>()
  // When callers pass a dependency-only stub graph with no task rows (legacy unit test shape),
  // count raw edges directly. When task rows are present, count only open in-scope unsatisfied
  // hard dependency edges so completed/cancelled/missing tasks never inflate unblock counts.
  if (graph.tasks.length === 0) {
    for (const dependency of graph.dependencies) {
      dependentCountByTaskId.set(
        dependency.dependsOnTaskId,
        (dependentCountByTaskId.get(dependency.dependsOnTaskId) || 0) + 1
      )
    }
    return dependentCountByTaskId
  }

  const criticalityByTaskId = precomputedCriticalityMap ?? buildTaskCriticalityMap(graph)
  for (const [taskId, metrics] of criticalityByTaskId.entries()) {
    if (metrics.directDependentCount > 0) {
      dependentCountByTaskId.set(taskId, metrics.directDependentCount)
    }
  }
  return dependentCountByTaskId
}

export function isReviewOrQaBottleneckStatus(status: TaskStatus): boolean {
  return status === 'ready_for_review' || status === 'ready_for_qa'
}

/**
 * Summary/sprint tasks that are still active (present in the graph as a summary
 * task and not done/cancelled). Child tasks pointing at one of these are current
 * sprint work; child tasks whose summary is closed, or with no summary link, are
 * older generic backlog.
 */
export function buildActiveSummaryTaskIdSet(graph: TaskGraph): Set<string> {
  const active = new Set<string>()
  for (const task of graph.tasks) {
    const metadata = task.metadata || {}
    const isSummary = readBooleanFlag(metadata.isSummaryTask) === true || readBooleanFlag(metadata.summaryTask) === true
    if (!isSummary) continue
    if (task.status === 'done' || task.status === 'cancelled') continue
    active.add(task.id)
  }
  return active
}

export function taskBelongsToActiveSummary(
  task: Pick<TaskRecord, 'metadata'>,
  activeSummaryTaskIds: ReadonlySet<string>
): boolean {
  if (activeSummaryTaskIds.size === 0) return false
  const metadata = task.metadata || {}
  const summaryId =
    readStringValue(metadata.parentSummaryTaskId) ||
    readStringValue(metadata.summaryTaskId) ||
    readStringValue(metadata.parentTaskId)
  return summaryId ? activeSummaryTaskIds.has(summaryId) : false
}

export function isCriticalPathTask(
  task: Pick<TaskRecord, 'id' | 'metadata'>,
  dependentCountByTaskId: Map<string, number>
): boolean {
  if (hasManualCriticalPathFlag(task.metadata)) return true
  return (dependentCountByTaskId.get(task.id) || 0) > 0
}

/**
 * Shared pull-order criticality comparator comparing two tasks up to the bottleneck tier.
 *
 * Ordering hierarchy:
 * 1. Operator priority (`P0` .. `P4`).
 * 2. Active summary / current milestone membership (`taskBelongsToActiveSummary`).
 * 3. Documented manual critical-path override (`metadata.criticalPath` / `routing.criticalPath`).
 * 4. Dependency criticality presence (`criticalPath`: manual override or open in-scope dependents).
 * 5. Immediate unblock impact (`soleBlockerCount`: tasks that are the sole remaining open blocker
 *    for downstream in-scope work rank ahead of tasks whose dependents remain blocked by others).
 * 6. Critical-path duration and slack via a globally consistent scalar rank:
 *    - Tier 2: Valid time-based estimate (normalized to minutes in CPM) - longer criticalPathDuration first, then smaller slack.
 *    - Tier 1: Valid points-based estimate - higher points first, then smaller slack.
 *    - Tier 0: Unknown duration.
 *    By comparing a consistent scalar tuple for every task, model switching by pair is avoided,
 *    guaranteeing strict mathematical transitivity across all scopes.
 * 7. Remaining open chain depth in edges (`downstreamDepth`).
 * 8. Direct open in-scope dependent count (`directDependentCount`).
 * 9. Stage bottleneck status (`ready_for_review` / `ready_for_qa`).
 *
 * Returns negative if left ranks ahead of right, positive if right ranks ahead of left, 0 if tied.
 */
export function compareTasksCriticalityRank(
  left: Pick<TaskRecord, 'id' | 'status' | 'priority' | 'metadata'>,
  right: Pick<TaskRecord, 'id' | 'status' | 'priority' | 'metadata'>,
  criticalityMap: ReadonlyMap<string, TaskCriticalityMetrics>,
  activeSummaryTaskIds: ReadonlySet<string>
): number {
  const priority = comparePriority(left.priority, right.priority)
  if (priority !== 0) return priority

  const leftSprint = taskBelongsToActiveSummary(left, activeSummaryTaskIds) ? 1 : 0
  const rightSprint = taskBelongsToActiveSummary(right, activeSummaryTaskIds) ? 1 : 0
  if (rightSprint !== leftSprint) return rightSprint - leftSprint

  const leftMetrics = criticalityMap.get(left.id)
  const rightMetrics = criticalityMap.get(right.id)

  const leftManualCritical = leftMetrics ? (leftMetrics.manualCriticalPath ? 1 : 0) : (hasManualCriticalPathFlag(left.metadata) ? 1 : 0)
  const rightManualCritical = rightMetrics ? (rightMetrics.manualCriticalPath ? 1 : 0) : (hasManualCriticalPathFlag(right.metadata) ? 1 : 0)
  if (rightManualCritical !== leftManualCritical) return rightManualCritical - leftManualCritical

  const leftDirect = leftMetrics ? leftMetrics.directDependentCount : 0
  const rightDirect = rightMetrics ? rightMetrics.directDependentCount : 0

  const leftCritical = leftMetrics
    ? (leftMetrics.criticalPath ? 1 : 0)
    : (leftManualCritical || leftDirect > 0 ? 1 : 0)
  const rightCritical = rightMetrics
    ? (rightMetrics.criticalPath ? 1 : 0)
    : (rightManualCritical || rightDirect > 0 ? 1 : 0)
  if (rightCritical !== leftCritical) return rightCritical - leftCritical

  const leftSole = leftMetrics?.soleBlockerCount ?? 0
  const rightSole = rightMetrics?.soleBlockerCount ?? 0
  if (rightSole !== leftSole) return rightSole - leftSole

  const getDurationRank = (m: TaskCriticalityMetrics | undefined) => {
    if (!m || m.durationModel !== 'estimated' || m.criticalPathDuration === null || !m.durationUnit) {
      return { tier: 0, duration: 0, slack: 0 }
    }
    if (m.durationUnit === 'points') {
      return { tier: 1, duration: m.criticalPathDuration, slack: m.slack ?? 0 }
    }
    return { tier: 2, duration: m.criticalPathDuration, slack: m.slack ?? 0 }
  }

  const leftDur = getDurationRank(leftMetrics)
  const rightDur = getDurationRank(rightMetrics)

  if (rightDur.tier !== leftDur.tier) {
    return rightDur.tier - leftDur.tier
  }
  if (leftDur.tier > 0) {
    if (rightDur.duration !== leftDur.duration) {
      return rightDur.duration - leftDur.duration
    }
    if (leftDur.slack !== rightDur.slack) {
      return leftDur.slack - rightDur.slack
    }
  }

  const leftDepth = leftMetrics ? leftMetrics.downstreamDepth : (leftDirect > 0 ? 1 : 0)
  const rightDepth = rightMetrics ? rightMetrics.downstreamDepth : (rightDirect > 0 ? 1 : 0)
  if (rightDepth !== leftDepth) return rightDepth - leftDepth

  if (rightDirect !== leftDirect) return rightDirect - leftDirect

  const leftBottleneck = isReviewOrQaBottleneckStatus(left.status) ? 1 : 0
  const rightBottleneck = isReviewOrQaBottleneckStatus(right.status) ? 1 : 0
  if (rightBottleneck !== leftBottleneck) return rightBottleneck - leftBottleneck

  return 0
}

export function compareTasksForPullOrder<T extends Pick<TaskRecord, 'id' | 'status' | 'priority' | 'updatedAt' | 'metadata'>>(
  left: T,
  right: T,
  criticalityMap: ReadonlyMap<string, TaskCriticalityMetrics>,
  activeSummaryTaskIds: ReadonlySet<string>
): number {
  const rankCmp = compareTasksCriticalityRank(left, right, criticalityMap, activeSummaryTaskIds)
  if (rankCmp !== 0) return rankCmp

  const leftUpdated = Date.parse(left.updatedAt)
  const rightUpdated = Date.parse(right.updatedAt)
  if (Number.isFinite(leftUpdated) && Number.isFinite(rightUpdated) && leftUpdated !== rightUpdated) {
    return leftUpdated - rightUpdated
  }

  return left.id.localeCompare(right.id)
}

/**
 * Rank already-eligible tasks for pull queues and idle/role-ready scheduler dispatch.
 *
 * Ordering hierarchy:
 * 1. Operator priority (`P0` .. `P4`).
 * 2. Active summary / current milestone membership (`taskBelongsToActiveSummary`).
 * 3. Documented manual critical-path override (`metadata.criticalPath` / `routing.criticalPath`).
 * 4. Dependency criticality presence (`criticalPath`: manual override or open in-scope dependents).
 * 5. Immediate unblock impact (`soleBlockerCount`: tasks that are the sole remaining open blocker
 *    for downstream in-scope work rank ahead of tasks whose dependents remain blocked by others).
 * 6. Critical-path length:
 *    - Valid estimated durations: longer `criticalPathDuration` first, then smaller `slack` first.
 *    - Valid points: higher points first, then smaller slack.
 *    - Unknown duration: downstream edge depth.
 * 7. Remaining open chain depth in edges (`downstreamDepth`).
 * 8. Direct open in-scope dependent count (`directDependentCount`).
 * 9. Stage bottleneck status (`ready_for_review` / `ready_for_qa`).
 * 10. Task age (`updatedAt` ascending, older first). Note on starvation: age is strictly a tie-breaker
 *    at equal priority and criticality. Under continuous arrivals of higher-priority or more-critical
 *    blocker work, lower-criticality leaf tasks can wait indefinitely unless promoted by operator
 *    priority (`priority`) or manual `criticalPath: true`. No implicit decay or hidden priority
 *    override is introduced.
 * 11. Deterministic task ID tie-break (`id.localeCompare`).
 */
export function sortTasksForPullOrder<T extends Pick<TaskRecord, 'id' | 'status' | 'priority' | 'updatedAt' | 'metadata'>>(
  graph: TaskGraph,
  tasks: T[],
  precomputedCriticalityMap?: ReadonlyMap<string, TaskCriticalityMetrics>
): T[] {
  const criticalityByTaskId = precomputedCriticalityMap ?? buildTaskCriticalityMap(graph)
  const activeSummaryTaskIds = buildActiveSummaryTaskIdSet(graph)
  return [...tasks].sort((left, right) =>
    compareTasksForPullOrder(left, right, criticalityByTaskId, activeSummaryTaskIds)
  )
}

// Tested work is owed integration by its owner, so it wakes that owner and its stale assignment is
// recovered like any other waiting stage (task f83b1e7b, finding 7f2d04f4).
export function isSchedulerWakeStatus(status: TaskStatus): boolean {
  return status === 'ready' ||
    status === 'tested' ||
    status === 'ready_for_review' ||
    status === 'ready_for_qa' ||
    status === 'changes_required' ||
    status === 'qa_failed'
}
