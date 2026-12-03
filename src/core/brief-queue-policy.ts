import { AGENT_ROLES, agentSatisfiesRequiredRoles, roleSatisfies, type AgentRole } from '../agents.js'
import { FALLBACK_CAPABILITY_TIER, type AgentCapabilityRow } from '../db/capability.js'
import { DEFAULT_TASK_PRIORITY, comparePriority, getPriorityShortLabel } from '../tasks/priority.js'
import { ROLE_STATUS_MAP, getImpliedRoleForReadyStatus, isTerminalTaskStatus, usesFixOwnerFallbackLane } from '../tasks/status.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS } from './agent-liveness.js'
import { computeTaskFitScore, hasLowerTierIdleAgent, type AgentTierEntry } from './capability-router.js'
import { isStaleTimestamp, normalizeStringArray, readBooleanFlag, readStringValue } from './metadata-utils.js'
import { violatesStageSeparationOfDuties } from './task-stage-routing.js'
import { buildActiveSummaryTaskIdSet, buildDependentCountMap, buildTaskCriticalityMap, compareTasksCriticalityRank, describeTaskCriticalityDiagnostic, hasOrdinaryExecutionEvidence, isCriticalPathTask, isReviewOrQaBottleneckStatus, listActionableTasksByStatusFromGraph, occupiedAgentIdsForDispatchFromGraph, sortTasksForPullOrder, type TaskCriticalityDiagnostic, type TaskCriticalityMetrics } from './task-visibility.js'
import { readWorkflowState } from '../shared-workflow-state.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { TaskGraph, TaskGraphNode, TaskRecord } from './task-record-types.js'
import type { MemoryServiceOptions } from './service-options.js'

export type CapabilityPolicyRow = Pick<AgentCapabilityRow, 'family' | 'model' | 'capabilityTier' | 'status'>
export interface BriefQueuePolicy {
  getOptions(): Pick<MemoryServiceOptions, 'agentHeartbeatTtlMs' | 'capabilityDownwardFenceDelta'>
  capabilityTierMapFrom(rows: CapabilityPolicyRow[]): Map<string, number>
  resolveAgentTierFromMap(agent: Pick<AgentInstanceRecord, 'family' | 'model' | 'metadata'>, tiers: Map<string, number>): number
  resolveAgentRoutingScoreFromMap(agent: Pick<AgentInstanceRecord, 'family' | 'model' | 'metadata'>, tiers: Map<string, number>): number
  taskRequiredRolesForCapability(task: Pick<TaskRecord, 'metadata'>): AgentRole[]
}

// Mirrors classifyStaleDirectAssignment: dispatch clears a pin only for an agent that left the roster
// or is no longer active/idle/transport_dead, and holds it otherwise.
export function agentHoldsLanePin(agent: Pick<AgentInstanceRecord, 'status'>): boolean {
  return agent.status === 'active' || agent.status === 'idle' || agent.status === 'transport_dead'
}

export function agentRetainsQueuePin(agent: Pick<AgentInstanceRecord, 'status' | 'isLive' | 'lastHeartbeatAt'>, ttlMs: number): boolean {
  return agent.status === 'active' && (agent.isLive || !isStaleTimestamp(agent.lastHeartbeatAt, ttlMs))
}

// The same queue calculation without I/O, so terminal delivery can load auxiliary
// data first and make a fresh durable task graph its last asynchronous eligibility read.
export function listRoleReadyWorkForAgentWithCapabilities(
  deps: BriefQueuePolicy,
  graph: TaskGraph,
  agent: AgentInstanceRecord,
  agents: AgentInstanceRecord[],
  capabilities: CapabilityPolicyRow[],
  assignedIds: ReadonlySet<string> = new Set()
): Record<string, TaskRecord[]> {
  const seen = new Set<string>()
  const readyForMyRoles: Record<string, TaskRecord[]> = {}
  const queuePinAgentIds = new Set(agents
    .filter((candidate) => agentRetainsQueuePin(candidate, deps.getOptions().agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS))
    .map((candidate) => candidate.id))
  const lanePinHolderAgentIds = new Set(agents.filter(agentHoldsLanePin).map((candidate) => candidate.id))
  const criticalityMap = buildTaskCriticalityMap(graph)

  for (const [role, status] of ROLE_STATUS_MAP) {
    if (!roleSatisfies(role, agent.roles)) continue
    const tasks = rankAndFenceTasksForAgent(
      deps,
      graph,
      listActionableTasksByStatusFromGraph(graph, agent.roles, status, agent.id, 20, queuePinAgentIds, agent.family, lanePinHolderAgentIds),
      agent,
      agents,
      capabilities,
      deps.getOptions().capabilityDownwardFenceDelta ?? 2,
      criticalityMap
    ).filter((task) => {
      if (seen.has(task.id) || assignedIds.has(task.id)) return false
      // A single retained queue pin is not proof that the agent may review their own
      // implementation. Claim-time solo relaxation is recorded explicitly on the task.
      if (violatesStageSeparationOfDuties(task.metadata, status, agent.id)) return false
      const requiredRoles = (task.metadata?.requiredRoles || []) as AgentRole[]
      const matchesRole = requiredRoles.length === 0 || usesFixOwnerFallbackLane(status, requiredRoles)
        ? role === 'dev'
        : agentSatisfiesRequiredRoles([role], requiredRoles)
      if (!matchesRole && getImpliedRoleForReadyStatus(status) !== role) return false
      seen.add(task.id)
      return true
    })
    if (tasks.length > 0) readyForMyRoles[role] = tasks
  }
  return readyForMyRoles
}

export function rankAndFenceTasksForAgent<T extends Pick<TaskRecord, 'id' | 'status' | 'priority' | 'updatedAt' | 'metadata' | 'complexity'>>(
  deps: BriefQueuePolicy,
  graph: TaskGraph,
  tasks: T[],
  agent: AgentInstanceRecord,
  agents: AgentInstanceRecord[],
  capabilities: CapabilityPolicyRow[],
  fenceDelta: number,
  precomputedCriticalityMap?: ReadonlyMap<string, TaskCriticalityMetrics>
): T[] {
  const tierMap = deps.capabilityTierMapFrom(capabilities)
  const agentTier = deps.resolveAgentTierFromMap(agent, tierMap)
  const agentRoutingScore = deps.resolveAgentRoutingScoreFromMap(agent, tierMap)
  const occupiedAgentIds = occupiedAgentIdsForDispatchFromGraph(graph)
  const liveIdleAgents: AgentTierEntry[] = agents
    .filter((candidate) => candidate.id !== agent.id && candidate.status === 'active' && candidate.isLive && !occupiedAgentIds.has(candidate.id))
    .map((candidate) => ({
      id: candidate.id,
      roles: candidate.roles,
      tier: deps.resolveAgentTierFromMap(candidate, tierMap),
      isIdle: true
    }))
  const criticalityByTaskId = precomputedCriticalityMap ?? buildTaskCriticalityMap(graph)
  const activeSummaryTaskIds = buildActiveSummaryTaskIdSet(graph)
  const visible = tasks.filter((task) => {
    const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
    if (assignedAgentId === agent.id) return true
    if (task.status !== 'ready') return true
    // An explicit eligibility.families allowlist is a hard routing constraint: an agent
    // whose family is on the allowlist always sees the task and bypasses the capability
    // downward-fence (which would otherwise route it to a lower-tier idle agent that may
    // not even be eligible). Ineligible families are already filtered out upstream by the
    // task-visibility resolver, so this only ever rescues an eligible agent.
    const eligibleFamilies = normalizeStringArray((task.metadata?.eligibility as Record<string, unknown> | undefined)?.families)
    if (eligibleFamilies.length > 0 && agent.family && eligibleFamilies.includes(agent.family)) return true
    return !hasLowerTierIdleAgent(
      agentTier,
      task.complexity ?? FALLBACK_CAPABILITY_TIER,
      deps.taskRequiredRolesForCapability(task),
      fenceDelta,
      liveIdleAgents
    )
  })
  return visible.sort((left, right) => {
    // 1. Shared pull-order comparison up through priority, milestone, manual override,
    //    computed criticality, duration/slack, depth, direct count, and bottleneck.
    const rankCmp = compareTasksCriticalityRank(left, right, criticalityByTaskId, activeSummaryTaskIds)
    if (rankCmp !== 0) return rankCmp

    // 2. Capability fit score breaks ties between tasks of equal priority, milestone, and criticality.
    const leftMetrics = criticalityByTaskId.get(left.id)
    const rightMetrics = criticalityByTaskId.get(right.id)
    const leftScore = computeTaskFitScore(
      agentRoutingScore,
      left.complexity ?? FALLBACK_CAPABILITY_TIER,
      left.priority ?? DEFAULT_TASK_PRIORITY,
      leftMetrics?.directDependentCount || 0,
      Boolean(leftMetrics?.criticalPath)
    )
    const rightScore = computeTaskFitScore(
      agentRoutingScore,
      right.complexity ?? FALLBACK_CAPABILITY_TIER,
      right.priority ?? DEFAULT_TASK_PRIORITY,
      rightMetrics?.directDependentCount || 0,
      Boolean(rightMetrics?.criticalPath)
    )
    if (leftScore !== rightScore) return rightScore - leftScore

    // 3. Task age tie-breaker
    const leftUpdated = Date.parse(left.updatedAt)
    const rightUpdated = Date.parse(right.updatedAt)
    if (Number.isFinite(leftUpdated) && Number.isFinite(rightUpdated) && leftUpdated !== rightUpdated) {
      return leftUpdated - rightUpdated
    }

    // 4. Deterministic task ID tie-breaker
    return left.id.localeCompare(right.id)
  })
}

export function buildWorkspaceQueueContext(
  graph: TaskGraph,
  task: TaskRecord,
  index: number,
  lane: { claimMode: 'assigned' | 'role_pull'; role?: AgentRole },
  precomputedCriticalityMap?: ReadonlyMap<string, TaskCriticalityMetrics>
): {
  claimMode: 'assigned' | 'role_pull'
  queuePosition: number
  queueReasons: string[]
  visibilityReason: string
  criticality: TaskCriticalityDiagnostic
} {
  const criticalityMap = precomputedCriticalityMap ?? buildTaskCriticalityMap(graph)
  const criticality = describeTaskCriticalityDiagnostic(graph, task, criticalityMap)
  const dependentCount = criticality.directDependentCount
  const reasons = [`priority ${getPriorityShortLabel(task.priority)}`]
  if (criticality.inActiveSummary) reasons.push('active milestone')
  if (criticality.manualCriticalPath) reasons.push('manual critical path')
  else if (criticality.criticalPath) reasons.push('critical path')
  if (criticality.soleBlockerCount > 0) {
    reasons.push(`sole blocker for ${criticality.soleBlockerCount} task${criticality.soleBlockerCount === 1 ? '' : 's'}`)
  }
  if (criticality.downstreamDepth > 1) {
    reasons.push(`remaining chain depth ${criticality.downstreamDepth}`)
  }
  if (dependentCount > 0) reasons.push(`unblocks ${dependentCount} task${dependentCount === 1 ? '' : 's'}`)
  if (criticality.durationModel === 'estimated' && criticality.criticalPathDuration !== null && criticality.durationUnit) {
    reasons.push(`estimated critical path ${criticality.criticalPathDuration} ${criticality.durationUnit} (slack ${criticality.slack ?? 0} ${criticality.durationUnit})`)
  } else if (criticality.criticalPath) {
    reasons.push('duration model: unknown (edge-depth approximation)')
  }
  if (isReviewOrQaBottleneckStatus(task.status)) reasons.push(`${task.status} bottleneck`)
  if (lane.claimMode === 'assigned') reasons.push('direct assignment')
  if (lane.claimMode === 'role_pull' && lane.role) reasons.push(`claimable via ${lane.role}`)

  let visibilityReason = 'Visible because the task is assigned to your agent.'
  if (lane.claimMode === 'role_pull') {
    const impliedRole = getImpliedRoleForReadyStatus(task.status)
    const requiredRoles = normalizeStringArray(task.metadata?.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    if (impliedRole && lane.role) {
      visibilityReason = `Visible in ${lane.role} because status ${task.status} routes to ${impliedRole}.`
    } else if (requiredRoles.length > 0 && lane.role) {
      visibilityReason = `Visible in ${lane.role} because requiredRoles include ${requiredRoles.join(', ')}.`
    } else if (lane.role) {
      visibilityReason = `Visible in ${lane.role} because unassigned ready work defaults to the dev pull lane.`
    } else {
      visibilityReason = 'Visible because the task is claimable for your role.'
    }
  }

  return {
    claimMode: lane.claimMode,
    queuePosition: index + 1,
    queueReasons: reasons,
    visibilityReason,
    criticality
  }
}

export function selectActiveSummaryTask(tasks: TaskGraphNode[]): TaskGraphNode | undefined {
  const summaries = tasks.filter((task) => !readStringValue(task.metadata?.parentTaskId))
  const active = summaries.filter((task) => !isTerminalTaskStatus(task.status))
  const candidates = active.length > 0 ? active : summaries
  const parentTaskIds = new Set(
    tasks
      .map((task) => readStringValue(task.metadata?.parentTaskId))
      .filter((value): value is string => Boolean(value))
  )
  return candidates
    .sort((left, right) => {
      const leftExplicitSummary = left.metadata?.isSummaryTask === true ? 1 : 0
      const rightExplicitSummary = right.metadata?.isSummaryTask === true ? 1 : 0
      if (leftExplicitSummary !== rightExplicitSummary) return rightExplicitSummary - leftExplicitSummary
      const leftParent = parentTaskIds.has(left.id) ? 1 : 0
      const rightParent = parentTaskIds.has(right.id) ? 1 : 0
      if (leftParent !== rightParent) return rightParent - leftParent
      const leftWorkflow = readWorkflowState(left.metadata) ? 1 : 0
      const rightWorkflow = readWorkflowState(right.metadata) ? 1 : 0
      if (leftWorkflow !== rightWorkflow) return rightWorkflow - leftWorkflow
      const leftReady = readWorkflowState(left.metadata)?.executionReady ? 1 : 0
      const rightReady = readWorkflowState(right.metadata)?.executionReady ? 1 : 0
      if (leftReady !== rightReady) return rightReady - leftReady
      if (left.priority !== right.priority) return left.priority - right.priority
      return Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
    })[0]
}

// Brief presentation needs a current source. The general queue selector can fall back to parked
// or completed roots, which can still be useful to other consumers of its historical context.
export function selectWorkspaceBriefSummary(tasks: TaskGraphNode[]): TaskGraphNode | undefined {
  const parentId = (task: TaskGraphNode) => [
    task.metadata?.parentTaskId, task.metadata?.parentSummaryTaskId, task.metadata?.summaryTaskId
  ].map(readStringValue).find(id => id && id !== task.id)
  const isParkedOrArchivedLane = (metadata: Record<string, unknown> | undefined) => {
    const lane = (metadata?.portfolio as { lane?: unknown } | undefined)?.lane
    return lane === 'parked' || lane === 'backlog' || lane === 'archive'
  }
  const rootsWithChildren = new Set<string>()
  const rootsWithOngoingWork = new Set<string>()
  for (const task of tasks) {
    const rootId = parentId(task)
    if (!rootId) continue
    rootsWithChildren.add(rootId)
    if (
      !isTerminalTaskStatus(task.status) &&
      task.status !== 'draft' &&
      task.releaseExecution !== 'hold' &&
      task.releaseState !== 'released' &&
      task.releaseState !== 'cancelled' &&
      !isParkedOrArchivedLane(task.metadata)
    ) {
      rootsWithOngoingWork.add(rootId)
    }
  }
  const candidates = tasks.filter(task => {
    if (parentId(task) || isTerminalTaskStatus(task.status) || task.releaseExecution === 'hold' ||
      task.releaseState === 'released' || task.releaseState === 'cancelled') return false
    const metadata = task.metadata
    if (!rootsWithChildren.has(task.id) && !readBooleanFlag(metadata?.isSummaryTask) &&
      !readBooleanFlag(metadata?.summaryTask) && !metadata?.delivery && !readStringValue(metadata?.workflow)) return false
    if (isParkedOrArchivedLane(metadata)) return false
    const executionReady = task.workflow?.summaryTaskId === task.id
      ? task.workflow.executionReady
      : readBooleanFlag(metadata?.executionReady) === true
    // A released plan can have a draft coordination container in an active release or in a
    // release-less backlog workspace. Keep explicit holds/parks excluded while recognizing
    // execution-ready no-release roots that already carry ongoing child work.
    if (task.status === 'draft') {
      if (!executionReady) return false
      if (task.releaseState === 'active') return true
      const hasNoRelease = !task.releaseId && !task.releaseState
      const planStatus = task.workflow?.summaryTaskId === task.id
        ? task.workflow.planStatus
        : readStringValue(metadata?.planStatus)
      const approvedOrUnset = !planStatus || planStatus === 'approved'
      return hasNoRelease && approvedOrUnset && (rootsWithOngoingWork.has(task.id) || hasOrdinaryExecutionEvidence(task))
    }
    const decision = metadata?.backlogDecision as { outcome?: unknown } | undefined
    return decision?.outcome !== 'held' || executionReady || hasOrdinaryExecutionEvidence(task)
  })
  const activeRelease = candidates.filter(task => task.releaseState === 'active')
  return selectActiveSummaryTask(activeRelease.length ? activeRelease : candidates)
}
