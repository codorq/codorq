import { wakeTargetScopeKey, type WakeTargetObservations } from './wake-target-observation.js'
import { sodExceptionFor } from './sod-exception.js'
import { EXCEPTIONAL_USE_MIN_TASK_COMPLEXITY, FALLBACK_CAPABILITY_TIER, isExceptionalUseModel } from '../db/capability.js'
import { authorizeExceptionalUsePrReviewer } from './pr-reviewer-authorization.js'
import { requiredRolesSpecificity, AGENT_ROLES, agentSatisfiesRequiredRoles, roleSatisfies, type AgentRole } from '../agents.js'
import { DEFAULT_TASK_PRIORITY } from '../tasks/priority.js'
import { getImpliedRoleForReadyStatus, isAgentActiveWorkStatus, ROLE_STATUS_MAP, usesFixOwnerFallbackLane, type TaskStatus } from '../tasks/status.js'
import { computeTaskFitScore, evaluateCapabilityFloor } from './capability-router.js'
import { readStringValue } from './metadata-utils.js'
import { describeWorkspaceHold, resolveWorkspaceHold } from './operator-holds.js'
import {
  allowsSodRelaxation,
  classifyStageSodConflict,
  readSourceSodActors,
  resolveLanePinnedAgentId,
  resolveLastActingAgentId,
  violatesStageSeparationOfDuties
} from './task-stage-routing.js'
import {
  activeSodSourceFallbackAuthorization,
  SOD_SOURCE_FALLBACK_UNCLAIMED_SELECTION_TTL_MS,
  readSodSourceFallbackSelection,
  sodFallbackStageForStatus,
  sodSourceFallbackScopeRefusal,
  sodSourceFallbackSelectionLapsed,
  withoutSodSourceFallbackSelection,
  type SodSourceFallbackAuthorization,
  type SodSourceFallbackSelection
} from './sod-source-fallback.js'

export { resolveLanePinnedAgentId }
import {
  agentFamilyAllowedForTask,
  buildDependentCountMap,
  describeReadyImplementationRoleMismatch,
  READY_IMPLEMENTATION_ROLE_MISMATCH_GUIDANCE,
  isCriticalPathTask,
  isLeadLaneCoordinationContainer,
  isNonLeadExecutableTaskForAssignment,
  isReleaseEligibleForNewClaim,
  releaseClaimPolicy,
  isSchedulerWakeStatus,
  listActionableTasksByStatusFromGraph,
  occupiedAgentIdsFromGraph,
  readRoutingAssignedAgentId
} from './task-visibility.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { WorkspaceRecord } from './workspaces.js'
import type { TaskGraph, TaskRecord } from './task-record-types.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'
import type { WorkspaceIdleReportDiagnostic } from './workspace-view-types.js'

// The suppression gates sit ahead of every other wake gate, so an explicit lead/operator push
// reaches them too and their reasons surface to the lead. Exported as a list so the refusal
// taxonomy's coverage test can assert over the literals themselves instead of a hand-curated copy
// that silently drifts when a gate is added here.
export const SCHEDULER_WAKE_SUPPRESSION_REASONS = [
  'workspace_paused_or_draining',
  'agent_waiting_for_human',
  'opencode_native_tui_attention_only'
] as const

export type SchedulerWakeSuppressionReason = (typeof SCHEDULER_WAKE_SUPPRESSION_REASONS)[number]

export type SchedulerWakeSuppression = {
  reason: SchedulerWakeSuppressionReason
  detail: string
  /** Set by an operator drain: a wake that continues work the agent already owns may still pass. */
  allowsOwnedContinuation?: boolean
}

export interface SchedulerWakeCandidate {
  agent: AgentInstanceRecord
  binding: TerminalBindingRecord | undefined
  target: string | undefined
  score: number
  // Set only when no independent agent was eligible and a lead-authorized source-provenance
  // fallback chose this one; the assignment write stores it as the audit of that choice.
  sodSourceFallbackSelection?: SodSourceFallbackSelection
  // Set when an exceptional-use model bypassed the cost fence via durable operator PR-reviewer authorization.
  exceptionalUseAuthorizationReason?: string
}

export type SchedulerWakeBindingReachability =
  | { ok: true; target: string }
  | { ok: false; reason: 'missing_binding' | 'stale_binding' | 'ambiguous_binding' }

export function buildTerminalBindingWakeTarget(binding: Pick<TerminalBindingRecord, 'tmuxSessionName' | 'tmuxWindowIndex' | 'tmuxPaneIndex'>): string | null {
  if (!binding.tmuxSessionName || binding.tmuxPaneIndex == null) return null
  if (binding.tmuxWindowIndex != null) {
    return `${binding.tmuxSessionName}:${binding.tmuxWindowIndex}.${binding.tmuxPaneIndex}`
  }
  return `${binding.tmuxSessionName}:.${binding.tmuxPaneIndex}`
}

export function classifyWakeBindingReachability(
  binding: Pick<TerminalBindingRecord, 'status' | 'tmuxSessionName' | 'tmuxWindowIndex' | 'tmuxPaneIndex'>
): SchedulerWakeBindingReachability {
  if (binding.status === 'replaced') return { ok: false, reason: 'missing_binding' }
  if (binding.status === 'transport_dead') return { ok: false, reason: 'stale_binding' }
  const target = buildTerminalBindingWakeTarget(binding)
  if (!target) return { ok: false, reason: 'ambiguous_binding' }
  return { ok: true, target }
}

export function classifyWorkspaceWakeSuppression(
  workspace: Pick<WorkspaceRecord, 'status' | 'operatorHolds'> | null | undefined,
  family?: string
): SchedulerWakeSuppression | null {
  const hold = resolveWorkspaceHold(workspace, family)
  if (!hold) return null
  return {
    reason: 'workspace_paused_or_draining',
    detail: hold.workspaceStatus && hold.holds.length === 0
      ? `workspace ${hold.workspaceStatus}: automated wake suppressed`
      : `${describeWorkspaceHold(hold)}: automated wake suppressed`,
    ...(hold.allowsOwnedContinuation ? { allowsOwnedContinuation: true } : {})
  }
}

/**
 * A native OpenCode TUI identity is one Codorq did not launch through the linear adapter. Without
 * a live pane binding it is headless and attention-only; with one, the bound pane is a wake target
 * whose screen state gates injection (see isHeadlessOpenCodeAgent). The mode is a durable agent-metadata marker,
 * `openCodeTerminalMode`, stamped `linear` by the adapter at registration and on every status
 * publish, and `native-tui` by the launch route. It is deliberately independent of transport
 * health (`adapterTransportStatus`), and an OpenCode identity without the marker fails safe to
 * native (task f92bab70, finding 4219c9c8).
 */
export const OPENCODE_TERMINAL_MODE_METADATA_KEY = 'openCodeTerminalMode'

export function isNativeOpenCodeTuiAgent(
  agent: Pick<AgentInstanceRecord, 'family' | 'metadata'>
): boolean {
  return agent.family === 'opencode' && agent.metadata?.[OPENCODE_TERMINAL_MODE_METADATA_KEY] !== 'linear'
}

// A native TUI identity is only attention-only while it is headless. With a live pane binding the
// TUI is a terminal-backed target like any other agent CLI and goes through the ordinary wake gates
// plus the OpenCode-specific pane-state check in sendWakeToBindingAsync (task a2587cfa).
export function isHeadlessOpenCodeAgent(
  agent: Pick<AgentInstanceRecord, 'family' | 'metadata'>,
  hasLiveBinding: boolean
): boolean {
  return isNativeOpenCodeTuiAgent(agent) && !hasLiveBinding
}

export function hasLiveBindingFor(agentId: string, bindings: ReadonlyArray<Pick<TerminalBindingRecord, 'agentId' | 'status'>>): boolean {
  return bindings.some((binding) => binding.agentId === agentId && binding.status === 'live')
}

/**
 * Why a directly-assigned task cannot be delivered to its pinned agent, and what may safely be done
 * about it.
 *
 * A stale pin is invisible to both scheduler loops: the assigned-agent pass iterates live terminal
 * bindings, so an expired agent is never visited, and the role fan-out excludes any task that has an
 * assignedAgentId at all. The task therefore sits in a ready state with no wake and no diagnostic
 * until a human looks (task ef403aaa).
 *
 * `clear_pin` never means "give the work to whoever now occupies that pane" — it means drop the dead
 * pin so ordinary role routing can choose again with every eligibility guard applied. A pin is held
 * rather than cleared whenever the assignee is expected back (paused, or a binding that can be
 * re-established), so a temporary condition does not reshuffle ownership.
 */
export type StaleDirectAssignmentReason =
  | 'assignee_not_in_roster'
  | 'assignee_expired'
  | 'assignee_transport_dead'
  | 'assignee_paused'
  | 'assignee_family_paused'
  | 'assignee_no_live_binding'

export type StaleDirectAssignment = {
  assignedAgentId: string
  reason: StaleDirectAssignmentReason
  disposition: 'clear_pin' | 'hold_pin'
  detail: string
}

export function classifyStaleDirectAssignment(input: {
  task: Pick<TaskRecord, 'status' | 'metadata'>
  agents: ReadonlyArray<AgentInstanceRecord>
  bindings: ReadonlyArray<Pick<TerminalBindingRecord, 'agentId' | 'status'>>
  pausedFamilies?: ReadonlySet<string>
}): StaleDirectAssignment | null {
  if (!isSchedulerWakeStatus(input.task.status)) return null
  const assignedAgentId = readStringValue(input.task.metadata?.assignedAgentId)
  if (!assignedAgentId) return null

  const agent = input.agents.find((candidate) => candidate.id === assignedAgentId)
  if (!agent) {
    return {
      assignedAgentId,
      reason: 'assignee_not_in_roster',
      disposition: 'clear_pin',
      detail: `Assigned agent ${assignedAgentId} is not in the workspace roster.`
    }
  }
  // transport_dead is a transport observation, not a liveness verdict: OPERATOR_COCKPIT_UX_AUDIT D1
  // records a binding reported transport_dead while that same agent held a 39-second heartbeat and
  // the correct current task. Clearing a directed pin on that signal would reshuffle in-flight
  // review/QA ownership on a false negative, so it holds. A genuinely gone agent reaches 'expired'
  // through the ordinary reaper and is cleared then.
  if (agent.status === 'transport_dead') {
    return {
      assignedAgentId,
      reason: 'assignee_transport_dead',
      disposition: 'hold_pin',
      detail: `Assigned agent ${agent.displayName || agent.id} has a dead transport; holding the pin until it recovers or expires.`
    }
  }
  if (agent.status !== 'active' && agent.status !== 'idle') {
    return {
      assignedAgentId,
      reason: 'assignee_expired',
      disposition: 'clear_pin',
      detail: `Assigned agent ${agent.displayName || agent.id} is ${agent.status}.`
    }
  }
  if (agent.metadata?.paused === true) {
    return {
      assignedAgentId,
      reason: 'assignee_paused',
      disposition: 'hold_pin',
      detail: `Assigned agent ${agent.displayName || agent.id} is paused; holding the pin until it resumes.`
    }
  }
  if (input.pausedFamilies?.has(agent.family)) {
    return {
      assignedAgentId,
      reason: 'assignee_family_paused',
      disposition: 'hold_pin',
      detail: `Family ${agent.family} is paused; holding the pin on ${agent.displayName || agent.id}.`
    }
  }

  // A headless or non-terminal identity is reachable without a pane, so absence of a binding is not
  // staleness for it — only a terminal-bound agent needs one.
  const nonTerminal =
    agent.family === 'human' ||
    agent.metadata?.nonTerminal === true ||
    agent.metadata?.terminalMode === 'manual' ||
    agent.metadata?.terminalMode === 'none' ||
    isHeadlessOpenCodeAgent(agent, hasLiveBindingFor(agent.id, input.bindings))
  if (!nonTerminal && !hasLiveBindingFor(agent.id, input.bindings)) {
    return {
      assignedAgentId,
      reason: 'assignee_no_live_binding',
      disposition: 'hold_pin',
      detail: `Assigned agent ${agent.displayName || agent.id} has no live pane binding; holding the pin until it re-registers.`
    }
  }
  return null
}

export function classifyAgentWakeSuppression(
  agent: Pick<AgentInstanceRecord, 'family' | 'metadata'>,
  evidence: { hasLiveBinding: boolean } = { hasLiveBinding: false }
): SchedulerWakeSuppression | null {
  if (isHeadlessOpenCodeAgent(agent, evidence.hasLiveBinding)) {
    return {
      reason: 'opencode_native_tui_attention_only',
      detail: 'headless native OpenCode TUI (no live pane binding) is attention-only: automated wake suppressed'
    }
  }
  if (agent.metadata?.activityState !== 'waiting_for_human') return null
  return {
    reason: 'agent_waiting_for_human',
    detail: 'agent waiting_for_human: automated wake suppressed'
  }
}

export function agentHasConcreteAutomatedWakeWork(
  graph: TaskGraph,
  agentId: string,
  taskId?: string
): boolean {
  return graph.tasks.some((task) => {
    if (taskId && task.id !== taskId) return false
    if (task.blockedBy.length > 0) return false
    const assignedId = readStringValue(task.metadata?.assignedAgentId)
    if (assignedId !== agentId) return false
    return isSchedulerWakeStatus(task.status)
  })
}

export function agentHasActionableWakeWork(
  graph: TaskGraph,
  agent: Pick<AgentInstanceRecord, 'id' | 'roles' | 'family'>,
  occupiedAgentIds: ReadonlySet<string>,
  activeAgentIds: Set<string> = new Set()
): boolean {
  if (occupiedAgentIds.has(agent.id)) return false
  // A role broadcast should point to a claimable queue row. In particular, qa_failed is
  // recoverable only by its assigned fix owner; it is not a role-pull QA lane.
  const assignedFix = agentHasAssignedFixOwnerWakeWork(graph, agent, occupiedAgentIds)
  if (assignedFix) return true

  return ROLE_STATUS_MAP.some(([role, status]) => {
    if (!roleSatisfies(role, agent.roles)) return false
    const visible = listActionableTasksByStatusFromGraph(
      graph, agent.roles, status, agent.id, graph.tasks.length, activeAgentIds, agent.family
    )
    return visible.some((task) => {
      if (violatesStageSeparationOfDuties(task.metadata, status, agent.id)) return false
      const requiredRoles = schedulerWakeRequiredRoles(task.metadata)
      const matchesRole = requiredRoles.length === 0 || usesFixOwnerFallbackLane(status, requiredRoles)
        ? role === 'dev'
        : agentSatisfiesRequiredRoles([role], requiredRoles)
      return matchesRole || getImpliedRoleForReadyStatus(status) === role
    })
  })
}

export function agentHasAssignedFixOwnerWakeWork(
  graph: TaskGraph,
  agent: Pick<AgentInstanceRecord, 'id' | 'roles' | 'family'>,
  occupiedAgentIds: ReadonlySet<string>
): boolean {
  if (occupiedAgentIds.has(agent.id)) return false
  return graph.tasks.some((task) => {
    if (task.status !== 'qa_failed') return false
    if (readStringValue(task.metadata?.assignedAgentId) !== agent.id &&
        resolveLanePinnedAgentId(task) !== agent.id) return false
    if (!roleSatisfies('dev', agent.roles)) return false
    return isActionableWakeTaskForAgent(task, agent)
  })
}

/**
 * A role-topic post is a broadcast, so it may page only a role holder that already owns durably
 * assigned actionable work — the same ownership workspace_my_work reports as assignedToMe.
 * Unassigned role work reaches exactly one agent through scheduler dispatch, which picks it with
 * selectRoleReadyWakeCandidate and writes the assignment before waking it; counting that work
 * here paged every idle role holder to an empty queue (task eea0907e).
 */
export function agentHasAssignedActionableWakeWork(
  graph: TaskGraph,
  agent: Pick<AgentInstanceRecord, 'id' | 'roles' | 'family'>,
  occupiedAgentIds: ReadonlySet<string>
): boolean {
  if (occupiedAgentIds.has(agent.id)) return false
  return graph.tasks.some((task) => {
    const ownerId = readStringValue(task.metadata?.assignedAgentId) || readRoutingAssignedAgentId(task.metadata)
    return ownerId === agent.id && isActionableWakeTaskForAgent(task, agent)
  })
}

export function isLifecycleHandoffStatus(status: TaskStatus): boolean {
  return status === 'ready_for_review' ||
    status === 'ready_for_qa' ||
    status === 'changes_required' ||
    status === 'qa_failed'
}

const objectValue = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/**
 * A tested task wakes only its integration owner, and only while delivery is still owed. The lead's
 * integrationOwnerAgentId outranks a stale assignee such as the historical implementer, and a
 * recorded integration (a target commit, or a released lane) leaves only the lead's close, which
 * lead attention carries. The task stays tested either way (task 90065f8e).
 */
export function testedWakeRefusal(
  task: { status: TaskStatus; metadata?: Record<string, unknown> },
  agentId: string
): 'tested_delivery_not_owned' | 'tested_already_integrated' | null {
  if (task.status !== 'tested') return null
  const owner = readStringValue(task.metadata?.integrationOwnerAgentId)
  if (owner && owner !== agentId) return 'tested_delivery_not_owned'
  const integration = objectValue(objectValue(task.metadata?.deliveryReceipt)?.integration)
  if (readStringValue(integration?.targetCommit) || integration?.state === 'released') return 'tested_already_integrated'
  return null
}

export function findAssignedSchedulerWakeTask(
  graph: TaskGraph,
  agent: Pick<AgentInstanceRecord, 'id' | 'family'>,
  options: { nowMs?: number; cooldownMs?: number } = {}
): TaskGraph['tasks'][number] | null {
  if (isQuotaExhaustedSchedulerFamily(agent.family)) return null
  const matches = graph.tasks.filter((task) => {
    if (!isSchedulerWakeStatus(task.status)) return false
    if (task.blockedBy.length > 0) return false
    if (isLeadLaneCoordinationContainer(task)) return false
    if (!isReleaseEligibleForNewClaim(task)) return false
    if (hasRecentAssignedClaimSuppression(task.metadata, { ...options, status: task.status })) return false
    if (testedWakeRefusal(task, agent.id)) return false
    return readStringValue(task.metadata?.assignedAgentId) === agent.id
  })
  if (matches.length === 0) return null
  // AC10: in-flight lifecycle handoffs outrank fresh ready backlog of equal/lower
  // priority so already-started work flows through dev/review/QA instead of stalling.
  matches.sort((left, right) => {
    const handoffDelta = Number(isLifecycleHandoffStatus(right.status)) - Number(isLifecycleHandoffStatus(left.status))
    if (handoffDelta !== 0) return handoffDelta
    return (left.priority ?? DEFAULT_TASK_PRIORITY) - (right.priority ?? DEFAULT_TASK_PRIORITY)
  })
  return matches[0]
}

/**
 * An unassigned review or QA handoff that is lane-pinned to the agent. A pin only routes: it never
 * makes the agent eligible, so the caller must still send the handoff through the guarded
 * role-ready selection. It is used to let that selection run before a tested delivery reservation.
 */
export function agentHasPinnedLifecycleHandoff(graph: TaskGraph, agentId: string): boolean {
  return graph.tasks.some((task) =>
    (task.status === 'ready_for_review' || task.status === 'ready_for_qa') &&
    task.blockedBy.length === 0 &&
    !readStringValue(task.metadata?.assignedAgentId) &&
    resolveLanePinnedAgentId(task) === agentId)
}

/**
 * Agents whose pane is worth rescuing from a hard context-limit stall (task 1d28bd50).
 *
 * The occupied set alone is wrong: it covers only `in_progress` / `review_in_progress` /
 * `qa_in_progress`, so an implementer actively reworking a `changes_required` (or `qa_failed`)
 * task fails the assigned-work gate — and that is exactly the state the observed live stall
 * happened in (finding dbfe822a). Rework lanes therefore count, resolved through the same
 * lane pin dispatch honors, because a task routed back to its implementer frequently carries
 * only `routing.implementationAssignedAgentId` and no top-level `assignedAgentId`.
 *
 * The stage the agent just HANDED OFF counts too (task c89926ca). The second live stall was
 * observed on a pane whose agent had moved its task to `ready_for_review` minutes earlier: the
 * task is now assigned to the reviewer, nothing of the agent's own is `in_progress`, and the
 * gate resolved to `no_assigned_work` — the tick returned before it even captured the pane. The
 * handoff is not the end of that agent's involvement; it still has to answer the review outcome,
 * and until the wall is cleared its pane cannot accept any prompt at all, so no later dispatch
 * can reach it either. Only the stage's IMMEDIATE predecessor is added (implementer for
 * `ready_for_review`, reviewer for `ready_for_qa`) — the agent that just finished a turn there.
 *
 * Deliberately NOT broadened to `ready` / `blocked` backlog: nobody is mid-turn on those, and
 * driving /compact into such a pane would be the noise AC4 forbids.
 */
const RECOVERABLE_REWORK_STATUSES: TaskStatus[] = ['changes_required', 'qa_failed']
const RECOVERABLE_HANDOFF_STATUSES: TaskStatus[] = ['ready_for_review', 'ready_for_qa']

function resolveHandoffPredecessorAgentId(
  task: Pick<TaskRecord, 'status' | 'metadata'>
): string | undefined {
  return resolveLastActingAgentId(task.status, task.metadata)
}

export function agentIdsHoldingRecoverableWorkFromGraph(graph: TaskGraph): Set<string> {
  const out = occupiedAgentIdsFromGraph(graph)
  for (const task of graph.tasks) {
    if (RECOVERABLE_HANDOFF_STATUSES.includes(task.status)) {
      const predecessorAgentId = resolveHandoffPredecessorAgentId(task)
      if (predecessorAgentId) out.add(predecessorAgentId)
      continue
    }
    if (!RECOVERABLE_REWORK_STATUSES.includes(task.status)) continue
    // Lane pin first: it names the implementation owner specifically, while a top-level
    // assignedAgentId can still carry a reviewer/QA id left over from the previous lane.
    const ownerAgentId = resolveLanePinnedAgentId(task) || readStringValue(task.metadata?.assignedAgentId)
    if (ownerAgentId) out.add(ownerAgentId)
  }
  return out
}

export function schedulerWakeAttentionRole(
  status: TaskStatus,
  requiredRoles: AgentRole[]
): AgentRole | null {
  const impliedRole = getImpliedRoleForReadyStatus(status)
  if (impliedRole) return impliedRole
  if (requiredRoles[0]) return requiredRoles[0]
  if (status === 'changes_required' || status === 'qa_failed') return 'dev'
  return null
}

/**
 * Stage-handoff statuses whose unblocked backlog needs a non-lead actor to make
 * progress. If such work has no live eligible owner and no available actor, the lead
 * must open/route/reassign it; otherwise the workspace stalls with everyone idle.
 * Plain `ready` supply is intentionally excluded: it is driven by the dedicated
 * ready-backlog checkpoint path, and unassigned role-ready work is a worker pull
 * queue, not lead-event work.
 */
export const LEAD_ACTION_STALL_STATUSES: readonly TaskStatus[] = [
  'ready_for_review',
  'ready_for_qa',
  'changes_required',
  'qa_failed'
]

function stallActorRole(status: TaskStatus): AgentRole {
  if (status === 'ready_for_review') return 'reviewer'
  if (status === 'ready_for_qa') return 'qa'
  return 'dev'
}

export interface LeadActionStallInput {
  graph: TaskGraph
  dispatchableAgents: ReadonlyArray<Pick<AgentInstanceRecord, 'id' | 'roles'>>
  occupiedAgentIds: ReadonlySet<string>
  leadAgentId?: string
  openActionableFindings?: ReadonlyArray<{ taskId: string }>
}

export interface LeadActionStall {
  stalled: boolean
  reasons: string[]
}

/**
 * An open finding is lead work only while nobody is already carrying it. Once it sits
 * on an active task owned by a live, eligible, non-lead agent, that agent is the one
 * who must act; counting it as a lead stall wakes the lead on every scan for work it
 * cannot advance. A finding whose task is absent from the graph cannot be shown to be
 * routed, so it stays lead work rather than being silently dropped.
 */
function countFindingsAwaitingLeadRouting(
  findings: ReadonlyArray<{ taskId: string }>,
  graph: TaskGraph,
  dispatchableById: ReadonlyMap<string, Pick<AgentInstanceRecord, 'id' | 'roles'>>,
  leadAgentId?: string
): number {
  if (findings.length === 0) return 0
  const tasksById = new Map(graph.tasks.map((task) => [task.id, task]))
  let awaiting = 0
  for (const finding of findings) {
    const task = tasksById.get(finding.taskId)
    if (!task) {
      awaiting += 1
      continue
    }
    // Lane pin first: on rework statuses it names the implementation owner, while a
    // top-level assignedAgentId can still carry the previous lane's reviewer/QA id.
    const ownerAgentId = resolveLanePinnedAgentId(task) || readStringValue(task.metadata?.assignedAgentId)
    if (!ownerAgentId || ownerAgentId === leadAgentId) {
      awaiting += 1
      continue
    }
    const owner = dispatchableById.get(ownerAgentId)
    if (!owner) {
      awaiting += 1
      continue
    }
    const role = schedulerWakeAttentionRole(task.status, schedulerWakeRequiredRoles(task.metadata))
    if (role && !roleSatisfies(role, owner.roles)) awaiting += 1
  }
  return awaiting
}

export function isNonLeadExecutableSchedulerWakeTask(
  task: Pick<TaskRecord, 'status' | 'metadata'> & { blockedBy: readonly string[] }
): boolean {
  return isNonLeadExecutableTaskForAssignment(task)
}

/**
 * Detect workspace stalls that require lead action: unblocked actionable backlog
 * (per stage) with no live eligible owner and no available (idle, dispatchable,
 * non-lead) actor to pick it up, plus actionable open findings awaiting routing.
 * Pure and deterministic so the idle scan, lead-wake gate, and idle report share
 * one definition of "the lead needs to act".
 */
export function detectLeadActionStall(input: LeadActionStallInput): LeadActionStall {
  const { graph, dispatchableAgents, occupiedAgentIds, leadAgentId } = input
  const dispatchableById = new Map(dispatchableAgents.map((agent) => [agent.id, agent]))
  const availableActors = dispatchableAgents.filter(
    (agent) => agent.id !== leadAgentId && !occupiedAgentIds.has(agent.id)
  )

  const stalledByStatus = new Map<TaskStatus, number>()
  for (const task of graph.tasks) {
    if (task.blockedBy.length > 0) continue
    if (!LEAD_ACTION_STALL_STATUSES.includes(task.status)) continue
    const role = stallActorRole(task.status)

    const assignedId = readStringValue(task.metadata?.assignedAgentId)
    // Lead-owned coordination work (e.g. the ready-backlog checkpoint) is driven by
    // the lead's own event/checkpoint path, not the non-lead-actor stall escalation.
    if (assignedId && assignedId === leadAgentId) continue
    const owner = assignedId ? dispatchableById.get(assignedId) : undefined
    const ownedByLiveEligibleActor = Boolean(owner && owner.id !== leadAgentId && roleSatisfies(role, owner.roles))
    if (ownedByLiveEligibleActor) continue

    const hasAvailableActor = availableActors.some((agent) => roleSatisfies(role, agent.roles))
    if (!hasAvailableActor) {
      stalledByStatus.set(task.status, (stalledByStatus.get(task.status) ?? 0) + 1)
    }
  }

  const reasons: string[] = []
  for (const status of LEAD_ACTION_STALL_STATUSES) {
    const count = stalledByStatus.get(status) ?? 0
    if (count > 0) {
      reasons.push(`${status} stalled: ${count} task(s) with no available ${stallActorRole(status)}`)
    }
  }

  const unroutedFindingCount = countFindingsAwaitingLeadRouting(
    input.openActionableFindings ?? [],
    graph,
    dispatchableById,
    leadAgentId
  )
  if (unroutedFindingCount > 0) {
    reasons.push(`open findings stalled: ${unroutedFindingCount} actionable finding(s) awaiting lead routing`)
  }

  const idleNonLeadCount = availableActors.length
  const hasExecutableNonLeadWork = graph.tasks.some((task) => {
    if (!isNonLeadExecutableSchedulerWakeTask(task)) return false
    const requiredRoles = schedulerWakeRequiredRoles(task.metadata)
    return availableActors.some((agent) => roleMatchesSchedulerWakeStatus(task.status, requiredRoles, agent.roles))
  })
  if (idleNonLeadCount > 0 && !hasExecutableNonLeadWork) {
    reasons.push(`executable backlog depleted: ${idleNonLeadCount} idle non-lead agent(s) but no executable scheduler-wake task`)
  }

  return { stalled: reasons.length > 0, reasons }
}

export function schedulerWakeRequiredRoles(metadata: Record<string, unknown> | undefined): AgentRole[] {
  return Array.isArray(metadata?.requiredRoles)
    ? (metadata.requiredRoles as string[]).filter((role): role is AgentRole => AGENT_ROLES.includes(role as AgentRole))
    : []
}

function roleMatchesSchedulerWakeStatus(
  status: TaskStatus,
  requiredRoles: AgentRole[],
  agentRoles: AgentRole[] | readonly AgentRole[]
): boolean {
  const impliedRole = getImpliedRoleForReadyStatus(status)
  if (impliedRole) return roleSatisfies(impliedRole, agentRoles)
  if (requiredRoles.length > 0) return agentSatisfiesRequiredRoles(agentRoles, requiredRoles)
  if (status === 'changes_required' || status === 'qa_failed' || status === 'ready') {
    return roleSatisfies('dev', agentRoles)
  }
  return false
}

/**
 * Families that must not be woken to review/QA a task when the task only has
 * legacy family-level provenance. Newer tasks carry agent-level SoD evidence,
 * which is enforced by `violatesStageSeparationOfDuties`; in that case another
 * agent from the same family remains eligible.
 */
export function resolveSodExcludedFamilies(
  task: Pick<TaskRecord, 'status' | 'metadata'>,
  agents: Pick<AgentInstanceRecord, 'id' | 'family'>[]
): ReadonlySet<string> {
  const excluded = new Set<string>()
  if (task.status !== 'ready_for_review' && task.status !== 'ready_for_qa') return excluded
  if (allowsSodRelaxation(task.metadata)) return excluded

  const metadata = task.metadata || {}
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? (metadata.routing as Record<string, unknown>)
    : {}
  const implementerAgentId =
    readStringValue(metadata.lastImplementerAgentId) ||
    readStringValue(routing.lastImplementerAgentId) ||
    readStringValue(metadata.implementationAssignedAgentId) ||
    readStringValue(routing.implementationAssignedAgentId)

  if (!implementerAgentId) {
    const implementerFamily =
      readStringValue(routing.implementerFamily) ||
      readStringValue(metadata.implementerFamily)
    if (implementerFamily) excluded.add(implementerFamily)
  }

  if (task.status === 'ready_for_qa') {
    const reviewerAgentId =
      readStringValue(metadata.lastReviewerAgentId) ||
      readStringValue(routing.lastReviewerAgentId) ||
      readStringValue(metadata.reviewAssignedAgentId) ||
      readStringValue(routing.reviewAssignedAgentId)
    if (!reviewerAgentId) {
      const reviewerFamily =
        readStringValue(routing.reviewerFamily) ||
        readStringValue(metadata.reviewerFamily)
      if (reviewerFamily) excluded.add(reviewerFamily)
    }
  }

  return excluded
}

export type RoleReadyWakeInput = {
  task: Pick<TaskRecord, 'id' | 'status' | 'priority' | 'complexity' | 'metadata'>
  graph: TaskGraph
  workspace: Pick<WorkspaceRecord, 'leadAgentId'> | null | undefined
  bindings: TerminalBindingRecord[]
  agents: AgentInstanceRecord[]
  agentRoutingScores: ReadonlyMap<string, number>
  occupiedAgentIds: ReadonlySet<string>
  pausedFamilies?: ReadonlySet<string>
  dispatchDiagnostics?: ReadonlyMap<string, Pick<WorkspaceIdleReportDiagnostic, 'reason' | 'details'>>
  nowMs?: number
  cooldownMs?: number
  wakeTargetObservations?: WakeTargetObservations
  // Filled with agentId -> refusal reason when supplied. Without it a no-candidate
  // result is indistinguishable from "no agents existed", which is how ready_for_qa
  // work sat silently unrouted (task bc779c10).
  refusals?: Map<string, string>
}

// Enumerate eligible scopes without reading panes or mutating refusal diagnostics.
export function roleReadyWakeObservationCandidates(input: RoleReadyWakeInput): SchedulerWakeCandidate[] {
  const probe = { ...input, wakeTargetObservations: undefined, refusals: undefined }
  const primary = collectRoleReadyWakeCandidates(probe, null)
  const authorization = sodFallbackStageForStatus(input.task.status)
    ? activeSodSourceFallbackAuthorization(input.task.metadata, input.nowMs ?? Date.now()) : null
  return authorization ? [...primary, ...collectRoleReadyWakeCandidates(probe, authorization)] : primary
}

export function selectRoleReadyWakeCandidate(input: RoleReadyWakeInput): SchedulerWakeCandidate | null {
  const primary = collectRoleReadyWakeCandidates(input, null)[0]
  if (primary) return primary
  return selectSourceProvenanceFallbackCandidate(input)
}

function collectRoleReadyWakeCandidates(input: RoleReadyWakeInput, sourceFallback: SodSourceFallbackAuthorization | null): SchedulerWakeCandidate[] {
  const refuse = (agentId: string, reason: string): null => {
    input.refusals?.set(agentId, reason)
    return null
  }
  if (hasRecentAssignedClaimSuppression(input.task.metadata, { ...input, status: input.task.status })) {
    input.refusals?.set('*', 'recent_assigned_claim_suppression')
    return []
  }
  // Tested work is owed integration by its owner or the lead, never a role-ready claim, and a held
  // task takes no new claim at any waiting stage (task 609874bf).
  if (input.task.status === 'tested') {
    input.refusals?.set('*', 'tested_integration_owner_only')
    return []
  }
  const releasePolicy = releaseClaimPolicy(input.task)
  if (!releasePolicy.eligible) {
    input.refusals?.set('*', releasePolicy.reasonCode ?? 'release_policy_ineligible')
    return []
  }
  // The same executability the pull queue applies: a coordination container, waiting-for-human
  // work or QA without a review-approved candidate is not assigned to anyone (task f7ed80c4).
  if (!isNonLeadExecutableTaskForAssignment(input.task)) {
    input.refusals?.set('*', describeReadyImplementationRoleMismatch(input.task)
      ? 'ready_implementation_role_mismatch'
      : 'not_executable_for_assignment')
    return []
  }
  const requiredRoles = schedulerWakeRequiredRoles(input.task.metadata)
  const sodExcludedFamilies = resolveSodExcludedFamilies(input.task, input.agents)
  const dependentCountByTaskId = buildDependentCountMap(input.graph)

  // Double-dispatch guard (af18c7d4): a task pinned to a specific agent for its lane
  // must only ever wake that agent, never a role-eligible bystander. Restrict the
  // candidate pool to the pinned agent; unassigned tasks keep full role fan-out.
  const pinnedAgentId = resolveLanePinnedAgentId(input.task)
  const releasedWakeAgentId = readStringValue(
    input.task.metadata?.wakeSubmissionRecovery && typeof input.task.metadata.wakeSubmissionRecovery === 'object'
      ? (input.task.metadata.wakeSubmissionRecovery as Record<string, unknown>).releasedAgentId
      : undefined
  )
  const eligibleAgents = pinnedAgentId
    ? input.agents.filter((agent) => agent.id === pinnedAgentId)
    : input.agents

  const candidates = eligibleAgents
    .map((agent) => {
      if (agent.status !== 'active' && agent.status !== 'idle') return refuse(agent.id, `agent_status_${agent.status}`)
      if (agent.metadata?.paused === true) return refuse(agent.id, 'agent_paused')
      // Hard family constraint (task cf8c0779). A task whose acceptance depends on observing one
      // CLI family must never be auto-claimed by another: the Antigravity post-deploy smoke was
      // taken by a live Codex QA agent because the allowlist gated only what an agent could SEE.
      // Placed with the other absolute disqualifiers, ahead of scoring, because it is not a
      // preference the fit score may outweigh.
      if (!agentFamilyAllowedForTask(input.task.metadata, agent.family)) return refuse(agent.id, 'agent_family_not_allowed')
      if (input.pausedFamilies?.has(agent.family)) return refuse(agent.id, `agent_family_paused:${agent.family}`)
      if (input.dispatchDiagnostics?.has(agent.id)) {
        return refuse(agent.id, `not_dispatchable_${input.dispatchDiagnostics.get(agent.id)?.reason ?? 'unknown'}`)
      }
      if (input.workspace?.leadAgentId && agent.id === input.workspace.leadAgentId) return refuse(agent.id, 'lead_pane_excluded')
      if (isAgentQuotaBlocked(agent)) return refuse(agent.id, 'agent_quota_blocked')
      if (input.occupiedAgentIds.has(agent.id)) return refuse(agent.id, 'agent_occupied')
      // AC6: a submitted wake that reached its claim deadline has already exhausted this pane.
      // Reassigning it in the same role-ready sweep would immediately wake the same agent again,
      // defeating the release and converting a bounded recovery into a loop.
      if (agent.id === releasedWakeAgentId) return refuse(agent.id, 'wake_submission_recovery_released_agent')
      const roleMatch = roleMatchesSchedulerWakeStatus(input.task.status, requiredRoles, agent.roles)
      if (!roleMatch) return refuse(agent.id, 'role_mismatch')
      // Cost fence: an exceptional-use model is many times the price of the next lane down,
      // so routine automatic routing must never reach for it. Only the hardest work, a
      // lead/operator pin that already narrowed the pool above, or an operator-designated
      // PR-review aspect reviewer in the same workspace gets past this.
      let exceptionalUseAuthorizationReason: string | undefined
      if (
        !pinnedAgentId &&
        isExceptionalUseModel(agent.family, agent.model) &&
        (input.task.complexity ?? FALLBACK_CAPABILITY_TIER) < EXCEPTIONAL_USE_MIN_TASK_COMPLEXITY
      ) {
        const prAuth = authorizeExceptionalUsePrReviewer(input.task, agent, input.workspace)
        if (!prAuth) return refuse(agent.id, 'exceptional_use_model_cost_fence')
        exceptionalUseAuthorizationReason = prAuth.reason
      }
      if (!allowsSodRelaxation(input.task.metadata) && violatesStageSeparationOfDuties(input.task.metadata, input.task.status, agent.id)) {
        // The fallback pass reaches only agents excluded solely by the source tasks' actors; the
        // current task's own implementer, reviewer and QA history is never relaxed.
        const sourceOnly = sourceFallback !== null &&
          classifyStageSodConflict(input.task.metadata, input.task.status, agent.id) === 'source_only'
        if (!sourceOnly) return refuse(agent.id, 'separation_of_duties')
        const scopeRefusal = sodSourceFallbackScopeRefusal(input.task.metadata, sourceFallback, agent.id)
        if (scopeRefusal) return refuse(agent.id, scopeRefusal)
      }
      if (sodExcludedFamilies.has(agent.family) && !sodExceptionFor(input.task.metadata, input.task.status, agent.id)) return refuse(agent.id, `separation_of_duties_family_${agent.family}`)
      // Capability floor (tasks c920f735, 545f9b3e): no stage is routed to an agent below the task
      // complexity. A lane pin is routine routing, not an exception; only an explicit
      // capabilityFloorOverride naming this agent lets it through.
      const tier = input.agentRoutingScores.get(agent.id) ?? FALLBACK_CAPABILITY_TIER
      const floor = evaluateCapabilityFloor({
        agentId: agent.id,
        agentFamily: agent.family,
        agentScore: tier,
        taskComplexity: input.task.complexity,
        taskMetadata: input.task.metadata
      })
      if (!floor.eligible) return refuse(agent.id, floor.reason)

      // Check if it is manual/non-tmux
      const isNonTerminal =
        agent.family === 'human' ||
        agent.metadata?.nonTerminal === true ||
        agent.metadata?.terminalMode === 'manual' ||
        agent.metadata?.terminalMode === 'none' ||
        isHeadlessOpenCodeAgent(agent, hasLiveBindingFor(agent.id, input.bindings))

      let binding: TerminalBindingRecord | undefined
      let target: string | undefined

      if (!isNonTerminal) {
        // Tmux-bound agents require a live pane binding
        binding = input.bindings.find((b) => b.agentId === agent.id && b.status === 'live')
        if (!binding) return refuse(agent.id, 'no_live_terminal_binding')
        const t = buildTerminalBindingWakeTarget(binding)
        if (!t) return refuse(agent.id, 'binding_missing_wake_target')
        target = t
        const observations = input.wakeTargetObservations
        if (observations) {
          if ((input.nowMs ?? Date.now()) >= observations.expiresAt) return refuse(agent.id, 'wake_target_pass_expired')
          const key = wakeTargetScopeKey(agent, binding, target)
          if (!observations.byScope.has(key)) return refuse(agent.id, 'wake_target_state_unobserved')
          const terminalRefusal = observations.byScope.get(key)
          if (terminalRefusal) return refuse(agent.id, terminalRefusal)
        }
      }

      const score = computeTaskFitScore(
        tier,
        input.task.complexity ?? FALLBACK_CAPABILITY_TIER,
        input.task.priority ?? DEFAULT_TASK_PRIORITY,
        dependentCountByTaskId.get(input.task.id) ?? 0,
        isCriticalPathTask(input.task, dependentCountByTaskId)
      ) + (binding && binding.status === 'live' ? 0.5 : 0)

      // Specialisation outranks everything else among eligible candidates: a live
      // specialist must win the specialised task so the dev umbrella (eligibility)
      // cannot redirect cheap upkeep to expensive generalists (task 87c39fef).
      const specificity = requiredRolesSpecificity(agent.roles, requiredRoles)

      return {
        agent,
        binding,
        target,
        score,
        specificity,
        tier,
        ...(exceptionalUseAuthorizationReason ? { exceptionalUseAuthorizationReason } : {})
      }
    })
    .filter((entry): entry is SchedulerWakeCandidate & { specificity: number; tier: number } => Boolean(entry))
    // The general routing rule (task c920f735, finding bbc82e6c): every remaining candidate is
    // capable, and the lowest tier wins because tier tracks cost, so a more expensive capable
    // agent is the fallback when no cheaper one is eligible, never a peer of it.
    .sort((left, right) =>
      right.specificity - left.specificity ||
      left.tier - right.tier ||
      right.score - left.score ||
      left.agent.registeredAt.localeCompare(right.agent.registeredAt)
    )
    .map(({ tier: _tier, ...candidate }) => candidate)

  return candidates
}

/**
 * Why an unclaimed fallback selection should be retired, or null while it still stands. A selection
 * is a last resort, so it ends when its time is up or when an independent agent has become
 * eligible: the task is then routed independently on the next scan. `input.task` is the stored
 * task; the pin and the selection are lifted for the independent check so the selected agent's own
 * source-provenance exclusion and lane pin cannot hide other candidates.
 */
export function unclaimedSodFallbackRetirementReason(
  input: RoleReadyWakeInput
): 'selection_lapsed' | 'independent_candidate_available' | null {
  const selection = readSodSourceFallbackSelection(input.task.metadata)
  if (!selection || !sodFallbackStageForStatus(input.task.status)) return null
  if (input.task.status !== 'ready_for_review' && input.task.status !== 'ready_for_qa') return null
  if (sodSourceFallbackSelectionLapsed(selection, input.nowMs ?? Date.now())) return 'selection_lapsed'
  const probe = unclaimedSodFallbackObservationInput(input)
  return collectRoleReadyWakeCandidates(probe, null).length > 0 ? 'independent_candidate_available' : null
}

export function unclaimedSodFallbackObservationInput(input: RoleReadyWakeInput): RoleReadyWakeInput {
  const metadata = { ...withoutSodSourceFallbackSelection(input.task.metadata || {}) }
  delete metadata.assignedAgentId
  delete metadata.assignedDisplayName
  delete metadata.assignedClaim
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? { ...(metadata.routing as Record<string, unknown>) }
    : undefined
  if (routing) {
    delete routing.assignedAgentId
    delete routing.assignedDisplayName
    metadata.routing = routing
  }
  return { ...input, task: { ...input.task, metadata }, refusals: undefined }
}

/**
 * Lead-authorized fallback for a review or QA task that no independent agent can take. It runs
 * only after the normal pass found nobody, so an independent candidate always wins, and it admits
 * only agents excluded solely by the source tasks' actors. The returned candidate carries the
 * selection the assignment write stores as the durable audit of the choice.
 */
function selectSourceProvenanceFallbackCandidate(input: RoleReadyWakeInput): SchedulerWakeCandidate | null {
  const stage = sodFallbackStageForStatus(input.task.status)
  if (!stage) return null
  const nowMs = input.nowMs ?? Date.now()
  const authorization = activeSodSourceFallbackAuthorization(input.task.metadata, nowMs)
  if (!authorization) return null

  const fallbackRefusals = new Map<string, string>()
  const candidates = collectRoleReadyWakeCandidates({ ...input, refusals: fallbackRefusals }, authorization)
  const selected = candidates[0]
  if (!selected) return null

  const sourceActors = readSourceSodActors(input.task.metadata)
  const sourceTaskIds = Array.isArray(input.task.metadata?.sourceTaskIds)
    ? input.task.metadata.sourceTaskIds.filter((value): value is string => typeof value === 'string')
    : []
  const hard = [...fallbackRefusals.entries()].filter(([, reason]) => reason === 'separation_of_duties').map(([id]) => id)
  const refused = Object.fromEntries(
    [...fallbackRefusals.entries()].filter(([, reason]) => reason !== 'separation_of_duties').slice(0, 20)
  )
  const assessedAt = new Date(nowMs).toISOString()
  return {
    ...selected,
    sodSourceFallbackSelection: {
      selectedAgentId: selected.agent.id,
      stage,
      authorizedBy: authorization.authorizedBy,
      reason: authorization.reason,
      assessedAt,
      expiresAt: new Date(nowMs + SOD_SOURCE_FALLBACK_UNCLAIMED_SELECTION_TTL_MS).toISOString(),
      candidateAssessment: {
        independent: [],
        sourceOnly: candidates.map((candidate) => candidate.agent.id),
        hard,
        refused
      },
      priorParticipation: {
        sourceTaskIds,
        implementedSource: sourceActors.implementers.includes(selected.agent.id),
        reviewedSource: sourceActors.reviewers.includes(selected.agent.id)
      }
    }
  }
}

/**
 * Collapse per-agent refusals into one reason code for the task-level record. A single
 * shared cause (every candidate paused, every candidate excluded by SoD) is the actionable
 * signal; a mixed set is reported as such rather than picking an arbitrary winner.
 */
export function summarizeWakeRefusalReason(refusals: ReadonlyMap<string, string>): string {
  if (refusals.size === 0) return 'no_agents_in_scan'
  const distinct = new Set(refusals.values())
  if (distinct.size === 1) return [...distinct][0]
  return 'mixed_refusals'
}

export function formatWakeRefusalNotes(refusals: ReadonlyMap<string, string>): string {
  if (refusals.size === 0) {
    return 'No agent reached role matching for this task; the dispatchable scan set was empty.'
  }
  const entries = [...refusals.entries()]
    .slice(0, 8)
    .map(([agentId, reason]) => reason === 'ready_implementation_role_mismatch'
      ? `${agentId}: ${reason}. ${READY_IMPLEMENTATION_ROLE_MISMATCH_GUIDANCE}`
      : `${agentId}: ${reason}`)
    .join('; ')
  const omitted = refusals.size > 8 ? ` (+${refusals.size - 8} more)` : ''
  return `No eligible agent for this task. ${entries}${omitted}`
}

export function hasRecentAssignedClaimSuppression(
  metadata: Record<string, unknown> | undefined,
  options: { nowMs?: number; cooldownMs?: number; status?: string } = {}
): boolean {
  const cooldownMs = options.cooldownMs ?? 120_000
  if (cooldownMs <= 0) return false
  const nowMs = options.nowMs ?? Date.now()
  const assignedClaim = metadata?.assignedClaim && typeof metadata.assignedClaim === 'object'
    ? (metadata.assignedClaim as Record<string, unknown>)
    : null
  // A claim only protects the lane it was recorded for: once the task has moved to another stage
  // or its pin has moved to another agent, a leftover claim must not delay the next stage's wake.
  const claimStatus = readStringValue(assignedClaim?.status)
  const claimAgentId = readStringValue(assignedClaim?.agentId)
  const lanePinnedAgentId = options.status
    ? resolveLanePinnedAgentId({ status: options.status as TaskStatus, metadata: metadata ?? null })
    : undefined
  const claimInScope = Boolean(assignedClaim)
    && !(claimStatus && options.status && claimStatus !== options.status)
    && !(claimAgentId && claimAgentId !== readStringValue(metadata?.assignedAgentId) && claimAgentId !== lanePinnedAgentId)
  if (assignedClaim && claimInScope) {
    const state = readStringValue(assignedClaim.state)
    const deadlineAt = readStringValue(assignedClaim.deadlineAt)
    if (state === 'tracking' && deadlineAt) {
      const deadlineMs = Date.parse(deadlineAt)
      if (!Number.isNaN(deadlineMs) && nowMs < deadlineMs) return true
    }
    const lastActionAt = readStringValue(assignedClaim.lastActionAt)
    if ((state === 'waking' || state === 'unassigned') && lastActionAt) {
      const lastActionMs = Date.parse(lastActionAt)
      if (!Number.isNaN(lastActionMs)) {
        const wakeBackoff = metadata?.wakeBackoff && typeof metadata.wakeBackoff === 'object'
          ? (metadata.wakeBackoff as Record<string, unknown>)
          : null
        const consecutiveNoOpCount = typeof wakeBackoff?.consecutiveNoOpCount === 'number'
          ? wakeBackoff.consecutiveNoOpCount
          : 0
        const multiplier = Math.min(Math.pow(2, Math.max(0, consecutiveNoOpCount - 1)), 30)
        const effectiveCooldown = cooldownMs * multiplier
        if (nowMs - lastActionMs < effectiveCooldown) return true
      }
    }
  }

  const recoveredAt = readStringValue(metadata?.assignmentRecoveredAt)
  if (recoveredAt && metadata?.assignedNotClaimed && typeof metadata.assignedNotClaimed === 'object') {
    const recoveredMs = Date.parse(recoveredAt)
    if (!Number.isNaN(recoveredMs) && nowMs - recoveredMs < cooldownMs) return true
  }

  return false
}

export function isActionableWakeTaskForAgent(
  task: TaskRecord & { blockedBy?: readonly string[] },
  agent: Pick<AgentInstanceRecord, 'id' | 'roles' | 'family'>
): boolean {
  if (!isNonLeadExecutableTaskForAssignment(task)) return false
  // Work this agent's family may not execute is not actionable work for it, so it must not keep
  // the agent out of presence mode or count toward capacity (task cf8c0779).
  if (!agentFamilyAllowedForTask(task.metadata, agent.family)) return false
  const directOwner = readStringValue(task.metadata?.assignedAgentId)
  const routingOwner = readRoutingAssignedAgentId(task.metadata)
  if (directOwner && routingOwner && directOwner !== routingOwner) return false
  const assignedId = readStringValue(task.metadata?.assignedAgentId) ||
    readRoutingAssignedAgentId(task.metadata) ||
    (task.status === 'qa_failed' ? resolveLanePinnedAgentId(task) : undefined)
  if (assignedId) {
    if (assignedId !== agent.id) return false
  } else if (task.status === 'qa_failed') {
    return false
  }
  if (task.status === 'changes_required' || task.status === 'qa_failed') {
    if (!roleSatisfies('dev', agent.roles)) return false
  } else {
    const requiredRoles = schedulerWakeRequiredRoles(task.metadata)
    if (!roleMatchesSchedulerWakeStatus(task.status, requiredRoles, agent.roles)) return false
  }
  // Separation of duties check
  if (!allowsSodRelaxation(task.metadata) && violatesStageSeparationOfDuties(task.metadata, task.status, agent.id)) {
    return false
  }
  return true
}

export function isLeadPaneActiveRecently(
  binding: Pick<TerminalBindingRecord, 'lastHeartbeatAt' | 'updatedAt'> | null | undefined,
  windowMs: number,
  nowMs: number = Date.now()
): boolean {
  if (!binding) return false
  const ref = binding.lastHeartbeatAt || binding.updatedAt
  if (!ref) return false
  const refMs = Date.parse(ref)
  return !Number.isNaN(refMs) && nowMs - refMs < windowMs
}

export function isLeadActiveRecently(
  _binding: Pick<TerminalBindingRecord, 'lastHeartbeatAt' | 'updatedAt'> | null | undefined,
  leadAgent: Pick<AgentInstanceRecord, 'lastHeartbeatAt' | 'metadata'> | null | undefined,
  _bindingWindowMs: number,
  agentWindowMs: number,
  nowMs: number = Date.now()
): boolean {
  // Transport maintenance refreshes both binding and session heartbeats. Only a bound
  // non-lifecycle MCP call supplies work evidence; pane/turn guards cover long quiet tools.
  const workAt = leadAgent?.metadata?.lastWorkActivityAt
  if (typeof workAt !== 'string') return false
  const workAtMs = Date.parse(workAt)
  return Number.isFinite(workAtMs) && nowMs >= workAtMs && nowMs - workAtMs < agentWindowMs
}


/**
 * Family-level quota-exhausted defaults are time-varying and account-specific, so
 * they are not hardcoded here. Operators configure `CODORQ_QUOTA_EXHAUSTED_FAMILIES`
 * (comma-separated family names) when a family is known to be quota-exhausted by
 * default; unset means no family starts quota-blocked. The explicit per-agent
 * `metadata.quotaBlocked` override (see isAgentQuotaBlocked) always wins over this.
 */
export function isQuotaExhaustedSchedulerFamily(family: string): boolean {
  const raw = process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES
  if (!raw) return false
  return raw.split(',').some((entry) => entry.trim() === family)
}

/**
 * Per-agent quota gate (AC5). An explicit `metadata.quotaBlocked` flag wins so
 * quota is model/bucket aware rather than blanket family-level: an Antigravity
 * agent whose model bucket still has quota can be marked `quotaBlocked: false`
 * and stays dispatchable even though the family is family-level exhausted, and
 * any agent can be marked `quotaBlocked: true`. With no explicit flag it falls
 * back to the family-level default.
 */
export function isAgentQuotaBlocked(
  agent: Pick<AgentInstanceRecord, 'family' | 'metadata'>
): boolean {
  const explicit = agent.metadata?.quotaBlocked
  if (explicit === true) return true
  if (explicit === false) return false
  return isQuotaExhaustedSchedulerFamily(agent.family)
}
