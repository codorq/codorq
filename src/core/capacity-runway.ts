// Ready runway: does the live fleet have enough dispatchable work, lane by lane, and if not, what
// exactly is missing? The runtime only proposes here. It never promotes a draft, changes a role or
// creates an agent; it names the gap and the smallest lead action that would close it, and the
// fingerprint lets the caller wake the lead once per distinct picture instead of every tick.
//
// Pure and deterministic: the idle scan, the queue-empty check-in path, the idle report and the
// lead view all share one definition of "the runway is short".

import { AGENT_ROLES, agentSatisfiesRequiredRoles, roleSatisfies, type AgentRole } from '../agents.js'
import { getImpliedRoleForReadyStatus, type TaskStatus } from '../tasks/status.js'
import type { DeliveryPhase } from '../tasks/delivery.js'
import type { AgentInstanceRecord } from './agents-service.js'
import { normalizeStringArray, readStringValue } from './metadata-utils.js'
import type { TaskGraph, TaskGraphNode } from './task-record-types.js'
import { getBacklogPromotionHold } from './task-graph-portfolio.js'
import { isActiveTaskStatus, isSummaryTaskMetadata, resolveLanePinnedAgentId } from './task-stage-routing.js'
import { isNonLeadExecutableTaskForAssignment, isTaskWaitingForHuman } from './task-visibility.js'
import { readOpenExecutionRunStatus } from './task-execution-tracking.js'
import { DEFAULT_WORK_CONSERVATION_GRACE_MS, readWorkConservationProgressAt } from './work-conservation.js'

export type RunwayLane = 'dev' | 'review' | 'qa'
export type RunwayRecommendationKind = 'add-agent' | 'expand-role' | 'repair-routing' | 'promote-spec' | 'no-action'

export interface RunwayTaskRef {
  id: string
  title: string
  status: TaskStatus
  requiredRoles: AgentRole[]
}

export interface RunwayLaneReport {
  lane: RunwayLane
  role: AgentRole
  /** Unblocked, executable tasks this lane's agents could pull right now. */
  readyCount: number
  idleAgentIds: string[]
  busyAgentIds: string[]
  /** Ready work the lane should hold: at least one task per live worker, never below the floor. */
  runwayThreshold: number
  /** The lane has live agents and less ready work than the threshold. */
  belowRunway: boolean
  /** Ready work exists for this lane but no live agent carries its role. */
  uncoveredRole: boolean
  /** Ready tasks whose requiredRoles no live agent satisfies (routing/spec problem, not capacity). */
  noCandidateTasks: RunwayTaskRef[]
}

export interface RunwayRecommendation {
  lane: RunwayLane
  kind: RunwayRecommendationKind
  detail: string
  role?: AgentRole
  taskIds?: string[]
  agentIds?: string[]
}

export interface CapacityRunwayScope {
  kind: 'release' | 'backlog'
  summaryTaskId?: string
  summaryTitle?: string
  phaseId?: string
  phaseTitle?: string
  /** True when the active release could not restore its own runway and the backlog was consulted. */
  releaseRunwayNotRestorable?: boolean
}

export interface CapacityRunwayReport {
  computedAt: string
  scope: CapacityRunwayScope
  lanes: RunwayLaneReport[]
  /** Idle now, not idle at the previous evaluation. */
  newlyIdleAgentIds: string[]
  /** Dispatchable at the previous evaluation, not dispatchable now. */
  newlyUnavailableAgentIds: string[]
  /** Blocked actionable tasks whose every blocker is already in flight or in a handoff stage. */
  nearReadyTasks: RunwayTaskRef[]
  /** Drafts with a complete spec: the lead only has to promote them. */
  promotableDrafts: RunwayTaskRef[]
  /** Drafts in scope still missing acceptance criteria, a test plan or required roles. */
  draftExceptions: RunwayTaskRef[]
  recommendations: RunwayRecommendation[]
  /** Something a lead should look at: a short lane, an uncovered role or unroutable ready work. */
  attention: boolean
  /** Stable across ticks while the picture is unchanged; a change is what justifies a new wake. */
  fingerprint: string
}

export interface CapacityRunwayInput {
  graph: TaskGraph
  dispatchableAgents: ReadonlyArray<Pick<AgentInstanceRecord, 'id' | 'roles'>>
  occupiedAgentIds: ReadonlySet<string>
  leadAgentId?: string
  /** Floor for ready work per lane while the lane has any live agent. */
  minReadyPerLane: number
  previousIdleAgentIds?: ReadonlySet<string>
  previousDispatchableAgentIds?: ReadonlySet<string>
  now?: number
}

/** A concrete release action, independent of the broader capacity report. */
export function selectiveReleaseRunwayReason(
  input: Omit<CapacityRunwayInput, 'minReadyPerLane'>,
  graceMs = DEFAULT_WORK_CONSERVATION_GRACE_MS
): string | undefined {
  const { graph, leadAgentId, dispatchableAgents, occupiedAgentIds, now = Date.now() } = input
  if (!leadAgentId) return undefined
  const release = (graph.releases ?? Object.values(graph.releasesById ?? {}))
    .find(entry => entry.state === 'active' && entry.executionMode === 'selective')
  if (!release) return undefined

  const idle = dispatchableAgents.filter(agent => agent.id !== leadAgentId && !occupiedAgentIds.has(agent.id))
  if (idle.length === 0) return undefined
  const members = graph.tasks.filter(task => task.releaseId === release.id && !isSummaryTaskMetadata(task.metadata))
  if (members.some(task => {
    // A recorded run still counts as active during a hold. A held row without a run
    // does not hide independent work, but an unheld claim with unknown progress does.
    if (readOpenExecutionRunStatus(task.metadata, task.status)) return true
    if (task.status === 'draft' || task.releaseExecution === 'hold' || isTaskWaitingForHuman(task.metadata)) return false
    if (isActiveTaskStatus(task.status)) return true
    const progressAt = readWorkConservationProgressAt(task, now)
    return Boolean(progressAt && now - Date.parse(progressAt) < graceMs)
  })) return undefined
  if (members.some(isNonLeadExecutableTaskForAssignment)) return undefined

  const candidate = members
    .filter(task => {
      if (task.status !== 'draft' || task.releaseExecution !== 'allow_early' || isTaskWaitingForHuman(task.metadata)) return false
      const parentId = readStringValue(task.metadata?.parentTaskId)
      const parent = graph.tasks.find(entry => entry.id === parentId && entry.releaseId === release.id)
      if (!parent || !isSummaryTaskMetadata(parent.metadata) || parent.status === 'done' || parent.status === 'cancelled') return false
      if (isTaskWaitingForHuman(parent.metadata) || parent.releaseExecution === 'hold' || getBacklogPromotionHold(task, graph)) return false
      const owner = readStringValue(task.metadata?.ownerAgent)
      if (owner === 'human') return false
      const prospective = { ...task, status: 'ready' as const, releaseExecutionMode: release.executionMode }
      const assigned = readStringValue(task.metadata?.assignedAgentId)
      const pinned = resolveLanePinnedAgentId(prospective)
      return isNonLeadExecutableTaskForAssignment(prospective) && idle.some(agent =>
        (!assigned || assigned === agent.id) && (!pinned || pinned === agent.id) &&
        agentCanPull(prospective, 'dev', agent.roles))
    })
    .sort((left, right) => left.priority - right.priority || left.id.localeCompare(right.id))[0]
  if (!candidate) return undefined
  return `Selective release ${release.name} (${release.id}) has no executable worker task. Lead ${leadAgentId}: review and promote ${candidate.title} (${candidate.id}) through the existing release and workflow gates.`
}

const LANES: ReadonlyArray<{ lane: RunwayLane; role: AgentRole }> = [
  { lane: 'dev', role: 'dev' },
  { lane: 'review', role: 'reviewer' },
  { lane: 'qa', role: 'qa' }
]

const IN_FLIGHT_OR_HANDOFF: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'in_progress', 'review_in_progress', 'qa_in_progress', 'ready_for_review', 'ready_for_qa'
])

const ACTIONABLE_WHEN_UNBLOCKED: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'ready', 'ready_for_review', 'ready_for_qa', 'changes_required', 'qa_failed'
])

function requiredRolesOf(task: Pick<TaskGraphNode, 'metadata'>): AgentRole[] {
  return normalizeStringArray(task.metadata?.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
}

function toRef(task: TaskGraphNode): RunwayTaskRef {
  return { id: task.id, title: task.title, status: task.status, requiredRoles: requiredRolesOf(task) }
}

// Which lane pulls this task. Review and QA are implied by status; everything else is the
// implementation lane, whatever specialist dev role the task names.
function laneOfTask(task: Pick<TaskGraphNode, 'status'>): RunwayLane | null {
  const implied = getImpliedRoleForReadyStatus(task.status)
  if (implied === 'reviewer') return 'review'
  if (implied === 'qa') return 'qa'
  if (task.status === 'ready' || task.status === 'changes_required' || task.status === 'qa_failed') return 'dev'
  return null
}

function agentCanPull(task: TaskGraphNode, lane: RunwayLane, roles: readonly AgentRole[]): boolean {
  const laneRole = LANES.find((entry) => entry.lane === lane)!.role
  if (!roleSatisfies(laneRole, roles)) return false
  if (lane !== 'dev') return true
  const required = requiredRolesOf(task)
  return required.length === 0 || agentSatisfiesRequiredRoles(roles, required)
}

function hasCompleteSpec(task: TaskGraphNode): boolean {
  const metadata = task.metadata || {}
  return normalizeStringArray(metadata.acceptanceCriteria).length > 0
    && normalizeStringArray(metadata.testPlan).length > 0
    && (requiredRolesOf(task).length > 0 || Boolean(readStringValue(metadata.assignedAgentId)) || Boolean(readStringValue(metadata.ownerAgent)))
}

interface ActiveRelease {
  summary: TaskGraphNode
  phase: DeliveryPhase
  memberIds: Set<string>
}

// The active release is the summary task whose delivery block has a phase in status 'active'. Its
// members are that phase's children plus every task that names the summary as parent; a
// workspace can carry several deliveries, the first active one wins deterministically by title.
function findActiveRelease(graph: TaskGraph): ActiveRelease | null {
  const candidates: ActiveRelease[] = []
  for (const task of graph.tasks) {
    if (task.status === 'done' || task.status === 'cancelled') continue
    const delivery = task.metadata?.delivery
    if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) continue
    const phases = (delivery as { phases?: unknown }).phases
    if (!Array.isArray(phases)) continue
    const active = phases.find((phase) => phase && typeof phase === 'object' && (phase as DeliveryPhase).status === 'active') as DeliveryPhase | undefined
    if (!active) continue
    const memberIds = new Set<string>(Array.isArray(active.childTaskIds) ? active.childTaskIds : [])
    for (const child of graph.tasks) {
      if (readStringValue(child.metadata?.summaryTaskId) === task.id || readStringValue(child.metadata?.parentTaskId) === task.id) {
        memberIds.add(child.id)
      }
    }
    candidates.push({ summary: task, phase: active, memberIds })
  }
  candidates.sort((a, b) => a.summary.title.localeCompare(b.summary.title))
  return candidates[0] ?? null
}

interface LaneComputation {
  lanes: RunwayLaneReport[]
  nearReadyTasks: RunwayTaskRef[]
  promotableDrafts: RunwayTaskRef[]
  draftExceptions: RunwayTaskRef[]
  idleAgentIds: Set<string>
}

function computeLanes(
  input: CapacityRunwayInput,
  inScope: (task: TaskGraphNode) => boolean
): LaneComputation {
  const { graph, dispatchableAgents, occupiedAgentIds, leadAgentId } = input
  const actors = dispatchableAgents.filter((agent) => agent.id !== leadAgentId)
  const byId = new Map(graph.tasks.map((task) => [task.id, task] as const))
  const minReady = Math.max(0, Math.floor(input.minReadyPerLane))

  const lanes: RunwayLaneReport[] = LANES.map(({ lane, role }) => {
    const laneAgents = actors.filter((agent) => roleSatisfies(role, agent.roles))
    const idleAgentIds = laneAgents.filter((agent) => !occupiedAgentIds.has(agent.id)).map((agent) => agent.id).sort()
    const busyAgentIds = laneAgents.filter((agent) => occupiedAgentIds.has(agent.id)).map((agent) => agent.id).sort()
    const laneTasks = graph.tasks.filter((task) =>
      inScope(task) && laneOfTask(task) === lane && isNonLeadExecutableTaskForAssignment(task)
    )
    const noCandidateTasks = laneTasks
      .filter((task) => laneAgents.length > 0 && !laneAgents.some((agent) => agentCanPull(task, lane, agent.roles)))
      .map(toRef)
    const readyCount = laneTasks.length - noCandidateTasks.length
    // Keep enough work for the whole live lane, not only agents already idle. Otherwise a lane
    // with every worker busy and one ready task looks healthy until its next queue is empty.
    const runwayThreshold = Math.max(minReady, idleAgentIds.length + busyAgentIds.length)
    return {
      lane,
      role,
      readyCount,
      idleAgentIds,
      busyAgentIds,
      runwayThreshold,
      belowRunway: laneAgents.length > 0 && readyCount < runwayThreshold,
      uncoveredRole: laneAgents.length === 0 && laneTasks.length > 0,
      noCandidateTasks
    }
  })

  const nearReadyTasks: RunwayTaskRef[] = []
  const promotableDrafts: RunwayTaskRef[] = []
  const draftExceptions: RunwayTaskRef[] = []
  for (const task of graph.tasks) {
    if (!inScope(task)) continue
    if (task.status === 'draft') {
      if (hasCompleteSpec(task)) promotableDrafts.push(toRef(task))
      else draftExceptions.push(toRef(task))
      continue
    }
    if (!ACTIONABLE_WHEN_UNBLOCKED.has(task.status) || task.blockedBy.length === 0) continue
    const blockersClose = task.blockedBy.every((blockerId) => {
      const blocker = byId.get(blockerId)
      return blocker ? IN_FLIGHT_OR_HANDOFF.has(blocker.status) : false
    })
    if (blockersClose) nearReadyTasks.push(toRef(task))
  }

  const idleAgentIds = new Set<string>(lanes.flatMap((lane) => lane.idleAgentIds))
  return { lanes, nearReadyTasks, promotableDrafts, draftExceptions, idleAgentIds }
}

function recommend(computation: LaneComputation, actors: ReadonlyArray<Pick<AgentInstanceRecord, 'id' | 'roles'>>, occupied: ReadonlySet<string>): RunwayRecommendation[] {
  const idleAnyRole = actors.filter((agent) => !occupied.has(agent.id)).map((agent) => agent.id).sort()
  const recommendations: RunwayRecommendation[] = []
  for (const lane of computation.lanes) {
    if (lane.uncoveredRole) {
      if (idleAnyRole.length > 0) {
        recommendations.push({
          lane: lane.lane,
          kind: 'expand-role',
          role: lane.role,
          agentIds: idleAnyRole,
          detail: `${lane.readyCount + lane.noCandidateTasks.length} ${lane.lane} task(s) are ready but no live agent carries the ${lane.role} role; an idle agent could take it on with agent_update.`
        })
      } else {
        recommendations.push({
          lane: lane.lane,
          kind: 'add-agent',
          role: lane.role,
          detail: `${lane.readyCount + lane.noCandidateTasks.length} ${lane.lane} task(s) are ready and nobody live carries the ${lane.role} role; launch or bind a ${lane.role}.`
        })
      }
      continue
    }
    if (lane.noCandidateTasks.length > 0) {
      recommendations.push({
        lane: lane.lane,
        kind: 'repair-routing',
        taskIds: lane.noCandidateTasks.map((task) => task.id),
        detail: `${lane.noCandidateTasks.length} ready ${lane.lane} task(s) name requiredRoles no live agent satisfies; fix requiredRoles or expand a role.`
      })
    }
    if (lane.belowRunway) {
      const promotable = computation.promotableDrafts.map((task) => task.id)
      const nearReady = computation.nearReadyTasks.map((task) => task.id)
      const exceptions = computation.draftExceptions.map((task) => task.id)
      if (promotable.length > 0 || nearReady.length > 0) {
        recommendations.push({
          lane: lane.lane,
          kind: 'promote-spec',
          taskIds: [...promotable, ...nearReady],
          detail: `${lane.idleAgentIds.length} idle ${lane.role} agent(s) and ${lane.readyCount} ready task(s) (runway ${lane.runwayThreshold}); ${promotable.length} draft(s) have a complete spec and ${nearReady.length} task(s) are one blocker from ready.`
        })
      } else if (exceptions.length > 0) {
        recommendations.push({
          lane: lane.lane,
          kind: 'promote-spec',
          taskIds: exceptions,
          detail: `${lane.idleAgentIds.length} idle ${lane.role} agent(s) and no promotable backlog; ${exceptions.length} draft(s) need acceptance criteria, a test plan or required roles before they can be released.`
        })
      } else {
        const busyDetail = lane.busyAgentIds.length > 0
          ? `${lane.busyAgentIds.length} busy ${lane.role} worker(s) have ${lane.readyCount} ready next task(s) (runway ${lane.runwayThreshold}); prepare the next executable slice before active work finishes.`
          : `${lane.idleAgentIds.length} idle ${lane.role} agent(s) and no backlog to promote; capacity exceeds planned work.`
        recommendations.push({
          lane: lane.lane,
          kind: 'no-action',
          detail: busyDetail
        })
      }
    }
  }
  return recommendations
}

function fingerprintOf(scope: CapacityRunwayScope, lanes: RunwayLaneReport[], recommendations: RunwayRecommendation[]): string {
  return JSON.stringify({
    scope: [scope.kind, scope.summaryTaskId ?? '', scope.phaseId ?? ''],
    lanes: lanes.map((lane) => [lane.lane, lane.belowRunway, lane.uncoveredRole, lane.idleAgentIds, lane.noCandidateTasks.map((task) => task.id)]),
    recommendations: recommendations.map((entry) => [entry.lane, entry.kind, entry.role ?? '', entry.taskIds ?? [], entry.agentIds ?? []])
  })
}

export function evaluateCapacityRunway(input: CapacityRunwayInput): CapacityRunwayReport {
  const actors = input.dispatchableAgents.filter((agent) => agent.id !== input.leadAgentId)
  const release = findActiveRelease(input.graph)

  let scope: CapacityRunwayScope = { kind: 'backlog' }
  let computation: LaneComputation
  if (release) {
    scope = {
      kind: 'release',
      summaryTaskId: release.summary.id,
      summaryTitle: release.summary.title,
      phaseId: release.phase.id,
      phaseTitle: release.phase.title
    }
    computation = computeLanes(input, (task) => release.memberIds.has(task.id))
    const shortLane = computation.lanes.some((lane) => lane.belowRunway)
    const releaseCanRestore = computation.promotableDrafts.length > 0 || computation.nearReadyTasks.length > 0 || computation.draftExceptions.length > 0
    // The release is the lead's focus; the wider backlog is consulted only when the release itself
    // holds nothing that could refill the runway.
    if (shortLane && !releaseCanRestore) {
      computation = computeLanes(input, () => true)
      scope = { ...scope, kind: 'backlog', releaseRunwayNotRestorable: true }
    }
  } else {
    computation = computeLanes(input, () => true)
  }

  const recommendations = recommend(computation, actors, input.occupiedAgentIds)
  // The first evaluation is a baseline, not a delta: without a previous picture nobody is "newly"
  // anything.
  const previousIdle = input.previousIdleAgentIds
  const previousDispatchable = input.previousDispatchableAgentIds
  const dispatchableIds = new Set(input.dispatchableAgents.map((agent) => agent.id))
  const newlyIdleAgentIds = previousIdle
    ? [...computation.idleAgentIds].filter((id) => !previousIdle.has(id)).sort()
    : []
  const newlyUnavailableAgentIds = previousDispatchable
    ? [...previousDispatchable].filter((id) => !dispatchableIds.has(id)).sort()
    : []
  const attention = computation.lanes.some((lane) => lane.belowRunway || lane.uncoveredRole || lane.noCandidateTasks.length > 0)

  return {
    computedAt: new Date(input.now ?? Date.now()).toISOString(),
    scope,
    lanes: computation.lanes,
    newlyIdleAgentIds,
    newlyUnavailableAgentIds,
    nearReadyTasks: computation.nearReadyTasks,
    promotableDrafts: computation.promotableDrafts,
    draftExceptions: computation.draftExceptions,
    recommendations,
    attention,
    fingerprint: fingerprintOf(scope, computation.lanes, recommendations)
  }
}

/** One line for the lead wake and the channel post; the structured report travels in metadata. */
export function summarizeCapacityRunway(report: CapacityRunwayReport): string {
  const parts: string[] = []
  for (const lane of report.lanes) {
    if (lane.uncoveredRole) parts.push(`${lane.lane}: no live ${lane.role} for ${lane.readyCount + lane.noCandidateTasks.length} ready task(s)`)
    else if (lane.belowRunway) {
      const busy = lane.busyAgentIds.length > 0 ? ` + ${lane.busyAgentIds.length} busy` : ''
      const nextQueue = lane.busyAgentIds.length > lane.readyCount
        ? '; prepare the next executable slice before active work finishes'
        : ''
      parts.push(`${lane.lane}: ${lane.readyCount} ready for ${lane.idleAgentIds.length} idle${busy} (runway ${lane.runwayThreshold})${nextQueue}`)
    }
    if (lane.noCandidateTasks.length > 0) parts.push(`${lane.lane}: ${lane.noCandidateTasks.length} ready task(s) with no eligible agent`)
  }
  if (report.newlyIdleAgentIds.length > 0) parts.push(`newly idle: ${report.newlyIdleAgentIds.join(', ')}`)
  if (report.newlyUnavailableAgentIds.length > 0) parts.push(`newly unavailable: ${report.newlyUnavailableAgentIds.join(', ')}`)
  const kinds = [...new Set(report.recommendations.map((entry) => entry.kind))].filter((kind) => kind !== 'no-action')
  if (kinds.length > 0) parts.push(`recommend: ${kinds.join(', ')}`)
  const scope = report.scope.kind === 'release'
    ? `release "${report.scope.summaryTitle}"${report.scope.phaseTitle ? ` / ${report.scope.phaseTitle}` : ''}`
    : report.scope.releaseRunwayNotRestorable ? 'backlog (release runway not restorable from the release itself)' : 'backlog'
  return `Capacity runway [${scope}]: ${parts.join('; ') || 'healthy'}`
}
