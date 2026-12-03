import { AGENT_ROLES, agentSatisfiesRequiredRoles, roleSatisfies, type AgentRole } from '../agents.js'
import { getImpliedRoleForReadyStatus, type TaskStatus } from '../tasks/status.js'
import { isSummaryTaskMetadata } from './task-stage-routing.js'
import { readTaskActivityAt } from './task-activity-clock.js'
import { readStringValue } from './metadata-utils.js'
import { readOpenExecutionRunStatus, readTaskStageEntryAt } from './task-execution-tracking.js'
import { isLeadLaneCoordinationContainer, isReleaseEligibleForNewClaim, isNonLeadExecutableTaskForAssignment } from './task-visibility.js'

/**
 * Statuses that represent unfinished executable work. Broader than
 * `LEAD_ACTION_STALL_STATUSES` in `scheduler-wake.ts` by exactly one entry:
 * plain `ready`.
 *
 * The stage-handoff stall predicate excludes `ready` on the grounds that it is a
 * worker pull queue driven by the ready-backlog checkpoint path. That reasoning
 * holds only while at least one worker is alive to pull. With zero live non-lead
 * actors nobody pulls, the checkpoint path mints a lead-owned coordination task
 * that is itself excluded from non-lead dispatch, and the workspace goes silent
 * until the operator types `c`. Work conservation is the guarantee that this
 * cannot happen, so it must see `ready`.
 */
export const WORK_CONSERVATION_STATUSES: readonly TaskStatus[] = [
  'ready',
  'ready_for_review',
  'ready_for_qa',
  'changes_required',
  'qa_failed'
]

/**
 * How long an eligible idle actor is allowed to convert a dispatch into genuine
 * activity before its mere availability stops counting as progress.
 *
 * The window exists because "an eligible agent exists" and "work is moving" are
 * different claims, and the scheduler previously conflated them. An agent can be
 * dispatchable and still never claim: its pane can be a dead shell, the wake can
 * be refused, the injection can land in a busy pane and be dropped, or the agent
 * can read the prompt and do nothing. Each of those looks identical to health at
 * the instant of the check and only becomes visible over time.
 */
export const DEFAULT_WORK_CONSERVATION_GRACE_MS = 90_000

/** Keep wake payloads and diagnostics bounded; the lead needs a handle, not a dump. */
export const DEFAULT_WORK_CONSERVATION_TASK_LIMIT = 10

export type WorkConservationCause =
  /** Executable work exists and no live, eligible, non-lead actor exists at all. */
  | 'no_eligible_actor'
  /**
   * An eligible actor existed and was dispatched to, but the grace window elapsed
   * with the task still unclaimed. Nominal availability that never converted.
   */
  | 'dispatch_not_converted'
  | 'occupied_without_progress'
  | 'progress_unknown'

export interface WorkConservationTaskView {
  id: string
  status: TaskStatus
  blockedBy?: readonly unknown[]
  metadata?: Record<string, unknown> | null
  updatedAt?: string
  createdAt?: string
  title?: string
}

/**
 * Statuses whose presence on a task means somebody actually moved it, as opposed to
 * it merely sitting in a queue. Used only to date the last genuine progress; a task
 * being queued is not progress no matter how recently the row was touched.
 */
const GENUINE_PROGRESS_STATUSES: readonly TaskStatus[] = [
  'in_progress',
  'review_in_progress',
  'qa_in_progress',
  'tested',
  'done'
]

const ACTIVE_WORK_STATUSES: readonly TaskStatus[] = ['in_progress', 'review_in_progress', 'qa_in_progress']
export const DEFAULT_RECENT_TASK_ACTIVITY_WINDOW_MS = 90_000

export interface WorkConservationActor {
  id: string
  roles: readonly AgentRole[] | AgentRole[]
}

export type WorkerProgressObservation = 'busy' | 'idle' | 'unknown' | 'held'

export interface WorkConservationInput {
  tasks: readonly WorkConservationTaskView[]
  dispatchableAgents: readonly WorkConservationActor[]
  occupiedAgentIds: ReadonlySet<string>
  leadAgentId?: string | null
  /** `paused` and `draining` suppress the watchdog entirely (AC6). */
  workspaceStatus?: string | null
  /**
   * Every durable scheduler dispatch attempt per task, oldest first. The predicate,
   * not the caller, decides which of them belong to the CURRENT stage run, because
   * only it knows when the task entered its present status.
   *
   * Keying by `taskId::status` was not enough (finding d8f4ca81): it protects a move
   * to a DIFFERENT status but not re-entry into the SAME one, and review/fix loops
   * re-enter `ready_for_review` routinely. After
   * ready_for_review -> review_in_progress -> changes_required -> in_progress ->
   * ready_for_review, the stale first attempt was reused and the fresh handoff was
   * classified past grace the moment it arrived. Attempts are now filtered against
   * the task's stage-entry time instead.
   */
  dispatchAttemptsByTaskId?: ReadonlyMap<string, readonly WorkConservationDispatchAttempt[]>
  /** Current read-only observations; absence preserves the legacy queue-only projection. */
  workerObservations?: ReadonlyMap<string, WorkerProgressObservation>
  now: number
  graceMs?: number
  taskLimit?: number
}

export interface WorkConservationDispatchAttempt extends WorkConservationDispatchOutcome {
  /** Parsed epoch ms of `at`, so the predicate does not re-parse on every task. */
  atMs: number
}

export interface WorkConservationDispatchOutcome {
  /** Scheduler wake kind: sent, deduped, retried, escalated, skipped, held, ... */
  outcome: string
  at: string
  reason?: string
  target?: string
  agentDisplayName?: string
}

export interface WorkConservationStalledTask {
  taskId: string
  status: TaskStatus
  role: AgentRole
  cause: WorkConservationCause
  /** Durable round identity; absent when older task provenance has no valid transition. */
  stageEntryAt?: string
  /** Absent means the scheduler never attempted this task at its current stage. */
  lastDispatch?: WorkConservationDispatchOutcome
  ownerAgentId?: string
  lastProgressAt?: string
  observation?: WorkerProgressObservation
}

export interface WorkConservationStall {
  stalled: boolean
  /** Deterministic, cause-scoped summary. Safe to use as a backoff fingerprint. */
  reasons: string[]
  /** Bounded, sorted concrete task ids for the lead wake payload. */
  taskIds: string[]
  /** Bounded per-task detail for `workspace_idle_report`. */
  stalledTasks: WorkConservationStalledTask[]
  /** Unbounded count, so the bounded lists above never hide the real size. */
  totalStalledCount: number
  /**
   * Tasks inside their grace window right now: dispatched to an eligible actor
   * that has not claimed yet. Not a stall, but the reason the report can say
   * "waiting" instead of "healthy".
   */
  pendingDispatchTaskIds: string[]
  /** Same per-task dispatch detail for the tasks currently inside their grace window. */
  pendingDispatch: WorkConservationStalledTask[]
  /**
   * When any task was last in a status that only execution can produce. Null when
   * nothing in the workspace has ever moved. This is the number that makes the rest
   * of the block actionable: a stall reported ten seconds after real progress is a
   * scheduling hiccup, the same stall reported nine hours after it is a dead fleet,
   * and the two need different responses from whoever reads the report.
   */
  lastGenuineProgressAt: string | null
}

function readLastGenuineProgressAt(tasks: readonly WorkConservationTaskView[], now: number): string | null {
  let newest: string | null = null
  for (const task of tasks) {
    if (!GENUINE_PROGRESS_STATUSES.includes(task.status)) continue
    // Completed rows date the completion/integration commit, not the old claim's
    // creation or first-work epoch. The bounded graph retains the newest done row
    // by this same timestamp; unfinished work keeps the stricter progress clock.
    const updatedAt = task.status === 'done' || task.status === 'tested'
      ? task.updatedAt
      : readWorkConservationProgressAt(task, now)
    if (!updatedAt || !Number.isFinite(Date.parse(updatedAt))) continue
    if (!newest || Date.parse(updatedAt) > Date.parse(newest)) newest = updatedAt
  }
  return newest
}

/**
 * When the task entered its CURRENT status. `execution.lastTransition` is stamped on
 * every status change, so when its `to` matches the task's present status it is
 * exactly the stage-entry epoch. Falling back to `updatedAt` is conservative in the
 * safe direction: a later boundary can only discard attempts and grant a fresh grace
 * window, never fabricate a stall.
 */
function readStageEnteredAtMs(task: WorkConservationTaskView): number {
  const stageEntryAt = readTaskStageEntryAt(task.metadata, task.status)
  if (stageEntryAt) return Date.parse(stageEntryAt)
  const updatedAt = task.updatedAt ? Date.parse(task.updatedAt) : Number.NaN
  return Number.isFinite(updatedAt) ? updatedAt : 0
}

/**
 * An active task row is not by itself evidence that a non-lead worker is still
 * making progress. Count only recent, task-linked evidence for a currently
 * dispatchable non-lead owner. This lets transition-triggered lead attention
 * ignore an old execution row while leaving uncertain/live workers to their
 * task activity or pane evidence.
 */
export function hasRecentNonLeadTaskActivity(input: {
  tasks: readonly WorkConservationTaskView[]
  dispatchableAgentIds: ReadonlySet<string>
  leadAgentId?: string | null
  now: number
  windowMs?: number
}): boolean {
  const windowMs = input.windowMs ?? DEFAULT_RECENT_TASK_ACTIVITY_WINDOW_MS
  for (const task of input.tasks) {
    if (!ACTIVE_WORK_STATUSES.includes(task.status)) continue
    const metadata = task.metadata ?? undefined
    const assignedAgentId = readStringValue(metadata?.assignedAgentId)
    if (!assignedAgentId || assignedAgentId === input.leadAgentId || !input.dispatchableAgentIds.has(assignedAgentId)) continue

    const execution = metadata?.execution
    if (!execution || typeof execution !== 'object' || Array.isArray(execution)) continue
    const executionRecord = execution as Record<string, unknown>
    const stageEntryAt = readTaskStageEntryAt(metadata, task.status)
    if (!stageEntryAt) continue
    const stageEntryMs = Date.parse(stageEntryAt)
    if (!Number.isFinite(stageEntryMs)) continue

    const transition = executionRecord.lastTransition
    const transitionRecord = transition && typeof transition === 'object' && !Array.isArray(transition)
      ? transition as Record<string, unknown>
      : undefined
    const transitionActor = readStringValue(transitionRecord?.actorAgentId)
    const activityActor = readStringValue(executionRecord.lastActivityActorAgentId)
    const evidenceTimes = [
      transitionRecord?.to === task.status && (!transitionActor || transitionActor === assignedAgentId)
        ? readStringValue(transitionRecord.at)
        : undefined,
      activityActor && activityActor !== assignedAgentId
        ? undefined
        : readStringValue(executionRecord.lastActivityAt),
      readStringValue(executionRecord.firstWorkEvidenceAt)
    ]
    if (evidenceTimes.some((value) => {
      if (!value) return false
      const at = Date.parse(value)
      return Number.isFinite(at) && at >= stageEntryMs && at <= input.now && input.now - at < windowMs
    })) return true
  }
  return false
}

/**
 * The attempts belonging to the task's current stage run: the earliest one starts the
 * grace window (re-stamping on every tick would slide it forward forever and the stall
 * could never mature), the latest one is the outcome worth reporting.
 */
function readCurrentRunDispatch(
  task: WorkConservationTaskView,
  attempts: readonly WorkConservationDispatchAttempt[] | undefined
): { startedAtMs?: number; last?: WorkConservationDispatchOutcome } {
  if (!attempts || attempts.length === 0) return {}
  const stageEnteredAtMs = readStageEnteredAtMs(task)
  const inRun = attempts.filter((attempt) => attempt.atMs >= stageEnteredAtMs)
  if (inRun.length === 0) return {}
  const last = inRun[inRun.length - 1]
  return {
    startedAtMs: inRun[0].atMs,
    last: { outcome: last.outcome, at: last.at, reason: last.reason, target: last.target, agentDisplayName: last.agentDisplayName }
  }
}

function normalizeRequiredRoles(metadata: Record<string, unknown> | null | undefined): AgentRole[] {
  const raw = metadata?.requiredRoles
  if (!Array.isArray(raw)) return []
  return raw.filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
}

/**
 * Which role has to act next, for reporting. Handoff statuses imply their stage
 * role; plain `ready` and the rework statuses fall back to the task's own
 * requiredRoles, then to `dev`.
 *
 * This is the LABEL shown to the lead, not the eligibility test — see
 * `actorSatisfiesTask`. Collapsing requiredRoles to its first element for the
 * eligibility check was a real defect (finding f2dc2f6e): with metadata like
 * ['dev','reviewer','qa'] a live idle reviewer is scheduler-eligible, but the
 * watchdog reported "no live dev" and woke the lead, so the watchdog and the
 * dispatcher disagreed about available capacity.
 */
export function workConservationActorRole(
  status: TaskStatus,
  metadata: Record<string, unknown> | null | undefined
): AgentRole {
  if (status === 'qa_in_progress') return 'qa'
  if (status === 'review_in_progress') return 'reviewer'
  const implied = getImpliedRoleForReadyStatus(status)
  if (implied) return implied
  const required = normalizeRequiredRoles(metadata).filter((role) => role !== 'lead')
  if (required[0]) return required[0]
  return 'dev'
}

/**
 * Eligibility, matching scheduler semantics: a handoff status demands its implied
 * stage role, otherwise ANY of the task's requiredRoles satisfies it, and a task
 * with no usable requiredRoles falls back to `dev`.
 */
function actorSatisfiesTask(
  status: TaskStatus,
  metadata: Record<string, unknown> | null | undefined,
  agentRoles: readonly AgentRole[] | AgentRole[]
): boolean {
  const implied = getImpliedRoleForReadyStatus(status)
  if (implied) return roleSatisfies(implied, agentRoles)
  const required = normalizeRequiredRoles(metadata).filter((role) => role !== 'lead')
  if (required.length > 0) return agentSatisfiesRequiredRoles(agentRoles, required)
  return roleSatisfies('dev', agentRoles)
}

/**
 * A task explicitly parked on a human decision is not silent work, it is work
 * that is correctly waiting. Escalating it would train the operator to ignore the
 * watchdog, which is the failure mode that makes a watchdog worse than none.
 */
export function isWaitingForHuman(task: WorkConservationTaskView): boolean {
  const metadata = task.metadata || {}
  if (readStringValue(metadata.activityState) === 'waiting_for_human') return true
  if (readStringValue(metadata.waitingForHumanApprovalId)) return true
  if (readStringValue(metadata.requiredActor) === 'operator') return true
  if (readStringValue(metadata.blockedReason) === 'awaiting_operator') return true
  return false
}

/**
 * Whether unfinished work is intentionally waiting on a human and nothing else
 * remains for a worker or lead to act on. Keep this shared by event transitions
 * and idle ticks so the two wake paths do not disagree about a human-only queue.
 */
export function isHumanWaitOnlyBacklog(
  tasks: readonly WorkConservationTaskView[],
  leadAgentId: string,
  hasOpenActionableFindings: boolean
): boolean {
  if (hasOpenActionableFindings || !tasks.some(task => isWaitingForHuman(task))) return false
  return !tasks.some(task =>
    task.status !== 'done' && task.status !== 'cancelled' && task.status !== 'tested' &&
    !isWaitingForHuman(task) && readStringValue(task.metadata?.assignedAgentId) !== leadAgentId
  )
}

/** Genuine stage/work evidence; generic heartbeats, routing and repeated status writes are not progress. */
export function readWorkConservationProgressAt(task: WorkConservationTaskView, now = Date.now()): string | undefined {
  const stage = readTaskStageEntryAt(task.metadata, task.status)
  const execution = task.metadata?.execution as Record<string, unknown> | undefined
  const owner = readStringValue(task.metadata?.assignedAgentId)
  const activityOwner = readStringValue(execution?.lastActivityActorAgentId)
  const candidates = [stage, activityOwner && activityOwner !== owner ? undefined : readStringValue(execution?.lastActivityAt),
    readStringValue(execution?.firstWorkEvidenceAt)]
    .filter((at): at is string => Boolean(at) && Number.isFinite(Date.parse(at!)) && Date.parse(at!) <= now && (!stage || Date.parse(at!) >= Date.parse(stage)))
  if (candidates.length > 0) return candidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0]
  const fallback = task.createdAt || (task.updatedAt ? readTaskActivityAt({ updatedAt: task.updatedAt, metadata: task.metadata ?? undefined }) : undefined)
  return fallback && Number.isFinite(Date.parse(fallback)) && Date.parse(fallback) <= now ? fallback : undefined
}

function unverifiedWorkerTasks(input: WorkConservationInput): WorkConservationStalledTask[] {
  if (!input.workerObservations) return []
  const graceMs = input.graceMs ?? DEFAULT_WORK_CONSERVATION_GRACE_MS
  const unfinished = input.tasks.filter(task => {
    const metadata = task.metadata ?? undefined
    const roles = normalizeRequiredRoles(metadata)
    return (ACTIVE_WORK_STATUSES.includes(task.status) || WORK_CONSERVATION_STATUSES.includes(task.status) || task.status === 'blocked') &&
      !isSummaryTaskMetadata(metadata) && !isLeadLaneCoordinationContainer({ ...task, metadata }) &&
      (!WORK_CONSERVATION_STATUSES.includes(task.status) || isNonLeadExecutableTaskForAssignment({ ...task, metadata })) &&
      metadata?.executionReady !== false && isReleaseEligibleForNewClaim(task) &&
      !isWaitingForHuman(task) && (!input.leadAgentId || readStringValue(metadata?.assignedAgentId) !== input.leadAgentId) &&
      !(roles.length > 0 && roles.every(role => role === 'lead'))
  })
  // Any genuinely working owner keeps the fleet active. Unknown never becomes idle.
  if (unfinished.some(task => {
    if (!ACTIVE_WORK_STATUSES.includes(task.status) && !readOpenExecutionRunStatus(task.metadata ?? undefined, task.status)) return false
    const owner = readStringValue(task.metadata?.assignedAgentId)
    const at = readWorkConservationProgressAt(task, input.now)
    return (owner && input.workerObservations?.get(owner) === 'busy') ||
      (at && Date.parse(at) <= input.now && input.now - Date.parse(at) < graceMs)
  })) return []
  return unfinished.flatMap(task => {
    const owner = readStringValue(task.metadata?.assignedAgentId)
    const observation = owner ? input.workerObservations?.get(owner) ?? 'unknown' : 'unknown'
    if (observation === 'held') return []
    const at = readWorkConservationProgressAt(task, input.now)
    if (!at || !Number.isFinite(Date.parse(at)) || Date.parse(at) > input.now || input.now - Date.parse(at) < graceMs) return []
    // Existing queue diagnostics already explain freely routable work. Add only the
    // missing active/blocked/occupied case; this is attention, never assignment authority.
    if (!ACTIVE_WORK_STATUSES.includes(task.status) && task.status !== 'blocked' &&
        !input.occupiedAgentIds.size) return []
    if (!owner && WORK_CONSERVATION_STATUSES.includes(task.status) &&
        !input.dispatchableAgents.some(agent => input.occupiedAgentIds.has(agent.id) && actorSatisfiesTask(task.status, task.metadata, agent.roles))) return []
    return [{ taskId: task.id, status: task.status, role: workConservationActorRole(task.status, task.metadata),
      cause: observation === 'idle' ? 'occupied_without_progress' as const : 'progress_unknown' as const,
      stageEntryAt: readTaskStageEntryAt(task.metadata, task.status), ownerAgentId: owner,
      lastProgressAt: at, observation }]
  })
}

/**
 * Detect work that is executable, unfinished, and not being converted into
 * progress by anyone.
 *
 * Pure and deterministic on purpose: the scheduler tick, the lead-wake gate and
 * `workspace_idle_report` must all answer this question identically, and the
 * previous generation of liveness bugs in this runtime came from two surfaces
 * disagreeing about who was alive.
 *
 * Note what is deliberately NOT an input: heartbeat recency, session rows, pane
 * bindings, registration events. Those describe whether an agent could be
 * reached, not whether work moved. Feeding them in here is what made "the lead
 * check-in cleared the stall" possible — the lead answering a wake looked like
 * progress on the very stall it had not fixed (AC4). An agent registering does
 * change the answer, but only by opening a grace window: it converts
 * `no_eligible_actor` into a bounded wait, and if the claim never lands the stall
 * comes back as `dispatch_not_converted` rather than vanishing.
 */
export function detectWorkConservationStall(input: WorkConservationInput): WorkConservationStall {
  const empty: WorkConservationStall = {
    stalled: false,
    reasons: [],
    taskIds: [],
    stalledTasks: [],
    totalStalledCount: 0,
    pendingDispatchTaskIds: [],
    pendingDispatch: [],
    lastGenuineProgressAt: readLastGenuineProgressAt(input.tasks, input.now)
  }

  if (input.workspaceStatus === 'paused' || input.workspaceStatus === 'draining') return empty

  const graceMs = input.graceMs ?? DEFAULT_WORK_CONSERVATION_GRACE_MS
  const taskLimit = input.taskLimit ?? DEFAULT_WORK_CONSERVATION_TASK_LIMIT
  const leadAgentId = input.leadAgentId || undefined

  // Occupancy as the wake occupation gate reads it: an agent is also busy while it still executes
  // a task that a blocking finding demoted underneath it. Top-level status alone reads that agent
  // as idle, and its in-flight task as dispatched but unclaimed.
  const occupiedAgentIds = new Set(input.occupiedAgentIds)
  for (const task of input.tasks) {
    const assignee = readStringValue(task.metadata?.assignedAgentId)
    if (assignee && readOpenExecutionRunStatus(task.metadata ?? undefined, task.status)) occupiedAgentIds.add(assignee)
  }

  const availableActors = input.dispatchableAgents.filter(
    (agent) => agent.id !== leadAgentId && !occupiedAgentIds.has(agent.id)
  )
  const liveNonLeadActors = input.dispatchableAgents.filter((agent) => agent.id !== leadAgentId)

  const stalledTasks: WorkConservationStalledTask[] = unverifiedWorkerTasks({ ...input, occupiedAgentIds })
  const pendingDispatch: WorkConservationStalledTask[] = []

  for (const task of input.tasks) {
    if (stalledTasks.some(entry => entry.taskId === task.id)) continue
    if (!WORK_CONSERVATION_STATUSES.includes(task.status)) continue
    if (!isNonLeadExecutableTaskForAssignment({ ...task, metadata: task.metadata ?? undefined })) continue
    if (isWaitingForHuman(task)) continue

    const role = workConservationActorRole(task.status, task.metadata)

    // Someone eligible already holds it and is working: that is progress, not silence.
    const assignedId = readStringValue(task.metadata?.assignedAgentId)
    if (assignedId && assignedId === leadAgentId) continue
    if (assignedId && occupiedAgentIds.has(assignedId)) continue

    const hasEligibleLiveActor = liveNonLeadActors.some((agent) => actorSatisfiesTask(task.status, task.metadata, agent.roles))
    const hasAvailableActor = availableActors.some((agent) => actorSatisfiesTask(task.status, task.metadata, agent.roles))

    const run = readCurrentRunDispatch(task, input.dispatchAttemptsByTaskId?.get(task.id))

    if (!hasEligibleLiveActor) {
      stalledTasks.push({
        taskId: task.id,
        status: task.status,
        role,
        cause: 'no_eligible_actor',
        stageEntryAt: readTaskStageEntryAt(task.metadata, task.status),
        lastDispatch: run.last
      })
      continue
    }

    if (!hasAvailableActor) {
      // Every eligible actor is busy on something else. The pipeline is saturated,
      // not stalled; this task is queued behind real work.
      continue
    }

    // An eligible actor is idle and available. Nominal availability is not progress:
    // give it a bounded window to convert, then treat non-conversion as the stall.
    // No attempt in this stage run means "not dispatched yet", which opens a fresh
    // window rather than reporting a stall. That is also why a bounded read of the
    // durable evidence cannot produce a FALSE stall: losing rows can only delay
    // detection, never invent one.
    if (run.startedAtMs === undefined || input.now - run.startedAtMs < graceMs) {
      pendingDispatch.push({ taskId: task.id, status: task.status, role, cause: 'dispatch_not_converted', stageEntryAt: readTaskStageEntryAt(task.metadata, task.status), lastDispatch: run.last })
      continue
    }
    stalledTasks.push({ taskId: task.id, status: task.status, role, cause: 'dispatch_not_converted', stageEntryAt: readTaskStageEntryAt(task.metadata, task.status), lastDispatch: run.last })
  }

  pendingDispatch.sort((a, b) => a.taskId.localeCompare(b.taskId))
  if (stalledTasks.length === 0) {
    return {
      ...empty,
      pendingDispatchTaskIds: pendingDispatch.map((entry) => entry.taskId),
      pendingDispatch: pendingDispatch.slice(0, taskLimit)
    }
  }

  stalledTasks.sort((a, b) => a.taskId.localeCompare(b.taskId))

  // Reasons are grouped by (cause, status, role) rather than listed per task so the
  // string set stays stable while individual task ids churn. The backoff fingerprint
  // is built from these, and a fingerprint that changes whenever any one task id
  // changes is the bug that already had to be fixed once for lead wakes.
  const grouped = new Map<string, { cause: WorkConservationCause; status: TaskStatus; role: AgentRole; count: number }>()
  for (const entry of stalledTasks) {
    const key = `${entry.cause}::${entry.status}::${entry.role}`
    const existing = grouped.get(key)
    if (existing) existing.count += 1
    else grouped.set(key, { cause: entry.cause, status: entry.status, role: entry.role, count: 1 })
  }

  const reasons = [...grouped.values()]
    .sort((a, b) =>
      a.cause.localeCompare(b.cause) || a.status.localeCompare(b.status) || a.role.localeCompare(b.role)
    )
    .map((entry) =>
      entry.cause === 'progress_unknown'
        ? `${entry.status} work conservation: ${entry.count} task(s) have no verified recent progress; worker activity is unknown, inspect without reassigning`
        : entry.cause === 'occupied_without_progress'
          ? `${entry.status} work conservation: ${entry.count} task(s) retain occupied claims with observed idle workers and no recent progress`
          : entry.cause === 'no_eligible_actor'
        ? `${entry.status} work conservation: ${entry.count} task(s) with no live ${entry.role}`
        : `${entry.status} work conservation: ${entry.count} task(s) dispatched to an idle ${entry.role} but unclaimed past the grace window`
    )

  return {
    stalled: true,
    reasons,
    taskIds: stalledTasks.slice(0, taskLimit).map((entry) => entry.taskId),
    stalledTasks: stalledTasks.slice(0, taskLimit),
    totalStalledCount: stalledTasks.length,
    pendingDispatchTaskIds: pendingDispatch.map((entry) => entry.taskId),
    pendingDispatch: pendingDispatch.slice(0, taskLimit),
    lastGenuineProgressAt: empty.lastGenuineProgressAt
  }
}
