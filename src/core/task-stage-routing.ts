import { sodExceptionFor } from './sod-exception.js'
import { AGENT_ROLES, type AgentRole } from '../agents.js'
import type { TaskStatus } from '../tasks/status.js'
import { normalizeStringArray, readStringValue } from './metadata-utils.js'
import { sodSourceFallbackSelectionFor } from './sod-source-fallback.js'

export function canonicalizeTaskAssignmentMetadata(
  metadata: Record<string, unknown> | undefined,
  explicitMetadata?: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!metadata) return metadata
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? { ...(metadata.routing as Record<string, unknown>) }
    : undefined
  const explicitRouting = explicitMetadata?.routing && typeof explicitMetadata.routing === 'object' && !Array.isArray(explicitMetadata.routing)
    ? explicitMetadata.routing as Record<string, unknown>
    : undefined
  // Review handoffs historically used a dedicated reviewRouting envelope. Treat
  // its assignee exactly like routing.assignedAgentId so it becomes a durable
  // assignedToMe assignment rather than a channel-only hint.
  const reviewRouting = metadata.reviewRouting && typeof metadata.reviewRouting === 'object' && !Array.isArray(metadata.reviewRouting)
    ? metadata.reviewRouting as Record<string, unknown>
    : undefined
  const explicitReviewRouting = explicitMetadata?.reviewRouting && typeof explicitMetadata.reviewRouting === 'object' && !Array.isArray(explicitMetadata.reviewRouting)
    ? explicitMetadata.reviewRouting as Record<string, unknown>
    : undefined
  const hasExplicitAssignedAgentIdClear = (value: Record<string, unknown> | undefined): boolean => {
    if (!value || !Object.prototype.hasOwnProperty.call(value, 'assignedAgentId')) return false
    const raw = value.assignedAgentId
    return raw === null || (typeof raw === 'string' && raw.trim().length === 0)
  }
  const explicitAssignedAgentIdCleared =
    hasExplicitAssignedAgentIdClear(explicitMetadata) ||
    hasExplicitAssignedAgentIdClear(explicitRouting) ||
    hasExplicitAssignedAgentIdClear(explicitReviewRouting)
  const nestedId = readStringValue(routing?.assignedAgentId) || readStringValue(reviewRouting?.assignedAgentId)
  const nestedDisplayName = readStringValue(routing?.assignedDisplayName) || readStringValue(reviewRouting?.assignedDisplayName)
  const topLevelId = readStringValue(metadata.assignedAgentId)
  const topLevelDisplayName = readStringValue(metadata.assignedDisplayName)

  if (explicitAssignedAgentIdCleared) {
    const next = { ...metadata }
    delete next.assignedAgentId
    delete next.assignedDisplayName
    if (routing) {
      delete routing.assignedAgentId
      delete routing.assignedDisplayName
      next.routing = routing
    }
    return next
  }

  // `metadata.assignedAgentId` is the single authoritative assignment. `routing.assignedAgentId` is
  // a derived copy kept for audit and for readers written against the older shape, so a stale or
  // hand-written routing value can never decide who owns a task. Two writers with precedence by
  // call order and status class is what produced the precedence surprises and the false refusal
  // explanation that went with them (task 0e0916d4, defects A and I).
  if (topLevelId) {
    const routingId = readStringValue(routing?.assignedAgentId)
    const routingDisplayName = readStringValue(routing?.assignedDisplayName)
    const displayNameDrifted = topLevelDisplayName
      ? routingDisplayName !== topLevelDisplayName
      : Boolean(routingDisplayName)
    if (routing && (routingId !== topLevelId || displayNameDrifted)) {
      const nextRouting: Record<string, unknown> = { ...routing, assignedAgentId: topLevelId }
      if (topLevelDisplayName) nextRouting.assignedDisplayName = topLevelDisplayName
      else delete nextRouting.assignedDisplayName
      return { ...metadata, routing: nextRouting }
    }
    return metadata
  }

  // A legacy record whose only assignment lives in routing keeps that assignment rather than losing
  // it: there is no competing top-level value to overwrite, so promoting it is deterministic rather
  // than a reassignment. The promotion is stamped so it is visible in the record instead of silent.
  if (nestedId) {
    const next: Record<string, unknown> = {
      ...metadata,
      assignedAgentId: nestedId,
      routing: {
        ...(routing || {}),
        assignedAgentId: nestedId,
        ...(nestedDisplayName ? { assignedDisplayName: nestedDisplayName } : {}),
        assignmentAdoptedFromRouting: { agentId: nestedId, at: new Date().toISOString() }
      }
    }
    if (nestedDisplayName) next.assignedDisplayName = nestedDisplayName
    else delete next.assignedDisplayName
    return next
  }

  return metadata
}

function setQaAssignmentFields(
  metadata: Record<string, unknown>,
  routing: Record<string, unknown>,
  qaAgentId: string,
  qaDisplayName: string | undefined
): void {
  metadata.lastQaAgentId = qaAgentId
  metadata.qaAssignedAgentId = qaAgentId
  routing.qaAssignedAgentId = qaAgentId
  if (qaDisplayName) {
    metadata.lastQaDisplayName = qaDisplayName
    metadata.qaAssignedDisplayName = qaDisplayName
    routing.qaAssignedDisplayName = qaDisplayName
  } else {
    delete metadata.lastQaDisplayName
    delete metadata.qaAssignedDisplayName
    delete routing.qaAssignedDisplayName
  }
}

function clearTopLevelQaAssignmentFields(metadata: Record<string, unknown>): void {
  delete metadata.qaAssignedAgentId
  delete metadata.qaAssignedDisplayName
}

/**
 * `assignedDisplayName` is a non-authoritative snapshot stored for convenience and audit-trail
 * readability. Readers must not trust it over resolving the agent's current displayName from the
 * agent record — a snapshot taken while a label was polluted (task 3b1f0317) cannot be corrected
 * after the fact by writing here again.
 */
function setAssignedAgentFields(
  metadata: Record<string, unknown>,
  routing: Record<string, unknown>,
  agentId: string,
  displayName: string | undefined
): void {
  metadata.assignedAgentId = agentId
  routing.assignedAgentId = agentId
  if (displayName) {
    metadata.assignedDisplayName = displayName
    routing.assignedDisplayName = displayName
  } else {
    delete metadata.assignedDisplayName
    delete routing.assignedDisplayName
  }
}

function clearAssignedAgentFields(
  metadata: Record<string, unknown>,
  routing: Record<string, unknown>
): void {
  delete metadata.assignedAgentId
  delete metadata.assignedDisplayName
  delete routing.assignedAgentId
  delete routing.assignedDisplayName
}

export function warnRoutingAssignmentMisuse(taskId: string, metadata: Record<string, unknown> | undefined | null): void {
  const routing = metadata?.routing as Record<string, unknown> | undefined
  const nestedId = readStringValue(routing?.assignedAgentId)
  if (!nestedId) return
  const topLevelId = readStringValue(metadata?.assignedAgentId)
  if (!topLevelId) {
    console.warn(
      `[codorq] task ${taskId}: metadata.routing.assignedAgentId='${nestedId}' is set but metadata.assignedAgentId is absent — the task will NOT appear in that agent's assignedToMe queue. Use top-level metadata.assignedAgentId for live assignment.`
    )
  }
}

export function isActiveTaskStatus(status: TaskStatus): boolean {
  return status === 'in_progress' || status === 'review_in_progress' || status === 'qa_in_progress'
}

/**
 * Statuses a task can be STRANDED in, i.e. where it still holds an assignment that a departed
 * agent will never act on, so only a lead can hand it to someone else.
 *
 * assignmentRecovery originally accepted only the three active statuses, which inverted its
 * purpose: a task becomes stranded once its actor stops working on it, so the post-handoff states
 * are exactly where stranding happens. `blocked` was the worst exclusion, since nothing else ever
 * moves a blocked task (task c28dd82a).
 *
 * The rule is now stated against the surface that reports the problem rather than guessed at.
 * `leadView.staleAssignments` (TASK_GRAPH_ACTIVE_SPRINT_STATUSES in task-graph-portfolio.ts)
 * presents a task to the lead as work to clear whenever it holds an assignment on a non-live
 * agent — so every status it can surface must be recoverable, or the lead is shown an action that
 * cannot be performed (task ffd4c38e). The `ready_*` queue states were excluded in the first pass
 * on the reasoning that they carry no active claim; that was wrong. They carry an assignedAgentId,
 * and the dispatcher's idle-fill only offers UNASSIGNED ready work, so a ready task pinned to a
 * dead agent is skipped by the scheduler and stranded exactly like a blocked one.
 *
 * Only the terminal states are excluded: `draft` was never dispatched, and `done`/`cancelled` are
 * finished, so none of them can strand live work. tests/lead-assignment-recovery-scope.test.ts
 * pins the staleAssignments-implies-recoverable invariant so the two sets cannot drift apart.
 */
export function isRecoverableAssignmentStatus(status: TaskStatus): boolean {
  return status !== 'draft' && status !== 'done' && status !== 'cancelled'
}

export function remapStatusAfterAssignmentRecovery(status: TaskStatus, _hasReplacement: boolean): TaskStatus {
  if (status === 'in_progress') return 'ready'
  if (status === 'review_in_progress') return 'ready_for_review'
  if (status === 'qa_in_progress') return 'ready_for_qa'
  return status
}

export function collectStatusStageRoutingAgentIds(
  metadata: Record<string, unknown> | undefined,
  explicitMetadata: Record<string, unknown> | undefined
): string[] {
  const ids = new Set<string>()
  const add = (value: unknown): void => {
    const id = readStringValue(value)
    if (id) ids.add(id)
  }
  const routing = metadata?.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown>
    : undefined
  const explicitRouting = explicitMetadata?.routing && typeof explicitMetadata.routing === 'object' && !Array.isArray(explicitMetadata.routing)
    ? explicitMetadata.routing as Record<string, unknown>
    : undefined
  const explicitReviewRouting = explicitMetadata?.reviewRouting && typeof explicitMetadata.reviewRouting === 'object' && !Array.isArray(explicitMetadata.reviewRouting)
    ? explicitMetadata.reviewRouting as Record<string, unknown>
    : undefined

  add(metadata?.assignedAgentId)
  add(metadata?.lastReviewerAgentId)
  add(metadata?.lastQaAgentId)
  add(routing?.assignedAgentId)
  add(routing?.implementationAssignedAgentId)
  add(metadata?.lastImplementerAgentId)
  add(metadata?.integrationOwnerAgentId)
  add(explicitMetadata?.assignedAgentId)
  add(explicitRouting?.assignedAgentId)
  add(explicitReviewRouting?.assignedAgentId)
  return [...ids]
}

// Who most recently ACTED on a task, as opposed to who is currently assigned to it. The two
// diverge at exactly the moment that matters: every handoff transition clears
// `metadata.assignedAgentId` (see clearAssignedAgentFields), so the agent that just finished a
// turn is nameable only through the stage-history keys it left behind. Callers that reason about
// the pane which just completed work — scheduler wake, context-boundary attribution — must use
// this rather than the assignment, or they silently miss the handing-off agent entirely.
export function resolveLastActingAgentId(
  status: TaskStatus,
  metadata: Record<string, unknown> | undefined | null
): string | undefined {
  if (!metadata) return undefined
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown>
    : {}
  if (status === 'ready_for_qa' || status === 'changes_required') {
    return readStringValue(metadata.lastReviewerAgentId) ||
      readStringValue(routing.lastReviewerAgentId) ||
      readStringValue(metadata.reviewAssignedAgentId) ||
      readStringValue(routing.reviewAssignedAgentId) ||
      undefined
  }
  if (status === 'qa_failed' || status === 'done') {
    return readStringValue(metadata.lastQaAgentId) ||
      readStringValue(routing.lastQaAgentId) ||
      readStringValue(metadata.qaAssignedAgentId) ||
      readStringValue(routing.qaAssignedAgentId) ||
      undefined
  }
  if (status === 'ready_for_review') {
    return readStringValue(metadata.lastImplementerAgentId) ||
      readStringValue(routing.lastImplementerAgentId) ||
      readStringValue(metadata.implementationAssignedAgentId) ||
      readStringValue(routing.implementationAssignedAgentId) ||
      undefined
  }
  return undefined
}

export interface StatusStageDrift {
  /** The lane the leftover markers point at. */
  suggestedStatus: TaskStatus
  /** Why the drift was inferred, for operator-facing consistency output. */
  reason: string
}

/**
 * Reports leftover reviewer/QA stage markers on a task parked in `ready`/`blocked`
 * WITHOUT changing anything. Status changes must be explicit, so drift is surfaced as
 * information for the consistency check and for an authorized recovery operation to act
 * on, never applied as a side effect of an unrelated write.
 */
export function detectStatusStageDrift(
  currentStatus: TaskStatus,
  currentMetadata: Record<string, unknown> | undefined
): StatusStageDrift | null {
  if (currentStatus !== 'ready' && currentStatus !== 'blocked') return null
  if (!currentMetadata) return null

  const reqRoles = normalizeStringArray(currentMetadata.requiredRoles)
  const routing = currentMetadata.routing && typeof currentMetadata.routing === 'object' && !Array.isArray(currentMetadata.routing)
    ? currentMetadata.routing as Record<string, unknown>
    : {}
  const routingReqRoles = normalizeStringArray(routing.requiredRoles)

  if (reqRoles.includes('qa') || Boolean(currentMetadata.lastQaAgentId) || routingReqRoles.includes('qa')) {
    return { suggestedStatus: 'ready_for_qa', reason: 'task carries QA stage markers while parked in ' + currentStatus }
  }
  if (reqRoles.includes('reviewer') || Boolean(currentMetadata.lastReviewerAgentId) || routingReqRoles.includes('reviewer')) {
    return { suggestedStatus: 'ready_for_review', reason: 'task carries reviewer stage markers while parked in ' + currentStatus }
  }
  return null
}

/**
 * Routes a parked task back into its correct lane. This is an EXPLICIT recovery
 * operation: only an authorized recovery caller that has decided to re-route a task may
 * invoke it. It must never be reached from the ordinary update path, where a metadata-only
 * write would otherwise synthesise a `ready` request and silently re-route the task.
 */
export function repairStatusStageDrift(
  currentStatus: TaskStatus,
  requestedStatus: TaskStatus,
  currentMetadata: Record<string, unknown> | undefined
): TaskStatus {
  if (requestedStatus !== 'ready') return requestedStatus
  if (currentStatus !== 'ready' && currentStatus !== 'blocked') return requestedStatus
  if (!currentMetadata) return requestedStatus

  const reqRoles = normalizeStringArray(currentMetadata.requiredRoles)
  const isQa = reqRoles.includes('qa') || Boolean(currentMetadata.lastQaAgentId)
  const isReviewer = reqRoles.includes('reviewer') || Boolean(currentMetadata.lastReviewerAgentId)

  const routing = currentMetadata.routing && typeof currentMetadata.routing === 'object' && !Array.isArray(currentMetadata.routing)
    ? currentMetadata.routing as Record<string, unknown>
    : {}
  const routingReqRoles = normalizeStringArray(routing.requiredRoles)
  const isRoutingQa = routingReqRoles.includes('qa')
  const isRoutingReviewer = routingReqRoles.includes('reviewer')

  if (isQa || isRoutingQa) return 'ready_for_qa'
  if (isReviewer || isRoutingReviewer) return 'ready_for_review'

  return requestedStatus
}

export function normalizeStatusStageRoutingMetadata(
  metadata: Record<string, unknown> | undefined,
  currentStatus: TaskStatus,
  nextStatus: TaskStatus,
  actorAgentId: string | undefined,
  explicitMetadata: Record<string, unknown> | undefined,
  actorDisplayName?: string,
  isAgentReachable?: (agentId: string) => boolean,
  actorIsImplementationWorker = false
): Record<string, unknown> | undefined {
  if (!metadata) return metadata
  if (!isStatusStageRoutingTarget(nextStatus)) return metadata

  const next: Record<string, unknown> = { ...metadata }
  const routing = next.routing && typeof next.routing === 'object' && !Array.isArray(next.routing)
    ? { ...(next.routing as Record<string, unknown>) }
    : {}
  const explicitRouting = explicitMetadata?.routing && typeof explicitMetadata.routing === 'object' && !Array.isArray(explicitMetadata.routing)
    ? explicitMetadata.routing as Record<string, unknown>
    : undefined
  const explicitReviewRouting = explicitMetadata?.reviewRouting && typeof explicitMetadata.reviewRouting === 'object' && !Array.isArray(explicitMetadata.reviewRouting)
    ? explicitMetadata.reviewRouting as Record<string, unknown>
    : undefined
  const hasExplicitAssignedAgentIdClear = (value: Record<string, unknown> | undefined): boolean => {
    if (!value || !Object.prototype.hasOwnProperty.call(value, 'assignedAgentId')) return false
    const raw = value.assignedAgentId
    return raw === null || (typeof raw === 'string' && raw.trim().length === 0)
  }
  const explicitAssignedAgentId = readStringValue(explicitMetadata?.assignedAgentId)
  const explicitRoutingAssignedAgentId = readStringValue(explicitRouting?.assignedAgentId)
  const explicitReviewRoutingAssignedAgentId = readStringValue(explicitReviewRouting?.assignedAgentId)
  const explicitStageAssignmentCleared =
    hasExplicitAssignedAgentIdClear(explicitMetadata) ||
    hasExplicitAssignedAgentIdClear(explicitRouting) ||
    hasExplicitAssignedAgentIdClear(explicitReviewRouting)
  const currentRequiredRoles = normalizeStringArray(metadata.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
  const currentAssignedAgentId = readStringValue(metadata.assignedAgentId)
  const explicitStageAssignedAgentId =
    explicitAssignedAgentId || explicitRoutingAssignedAgentId || explicitReviewRoutingAssignedAgentId
  const sameStatus = currentStatus === nextStatus
  const compatibleCurrentStageAssignment = (role: AgentRole): string | undefined =>
    !explicitStageAssignmentCleared && sameStatus && currentRequiredRoles.includes(role) ? currentAssignedAgentId : undefined
  const explicitImplementationAssignmentCleared =
    explicitRouting &&
    Object.prototype.hasOwnProperty.call(explicitRouting, 'implementationAssignedAgentId') &&
    (explicitRouting.implementationAssignedAgentId === null ||
      (typeof explicitRouting.implementationAssignedAgentId === 'string' &&
        explicitRouting.implementationAssignedAgentId.trim().length === 0))
  const implementationRoleSet = new Set<AgentRole>([
    'dev',
    'maintenance_dev',
    'backend_dev',
    'frontend_dev',
    'docs_dev'
  ])
  const currentImplementationRoles = currentRequiredRoles.filter((role) => implementationRoleSet.has(role))
  const currentStatusIsImplementationLane =
    currentImplementationRoles.length > 0 &&
    (currentStatus === 'ready' || currentStatus === 'in_progress' || currentStatus === 'changes_required' || currentStatus === 'qa_failed')
  const rememberedImplementationAgentId = explicitImplementationAssignmentCleared
    ? undefined
    : (
        readStringValue(routing.implementationAssignedAgentId) ||
        readStringValue(metadata.lastImplementerAgentId) ||
        (currentStatusIsImplementationLane ? currentAssignedAgentId : undefined)
      )
  const rememberedImplementationDisplayName =
    readStringValue(routing.implementationAssignedDisplayName) ||
    readStringValue(metadata.lastImplementerDisplayName) ||
    (currentStatusIsImplementationLane
      ? (readStringValue(metadata.assignedDisplayName) || readStringValue(routing.assignedDisplayName))
      : undefined)
  const rememberedImplementationRoles = normalizeStringArray(routing.implementationRequiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
  const implementationRoles = rememberedImplementationRoles.length > 0
    ? rememberedImplementationRoles
    : (currentImplementationRoles.length > 0 ? currentImplementationRoles : ['dev'])
  const inProgressRoles = rememberedImplementationRoles.length > 0
    ? rememberedImplementationRoles
    : (currentRequiredRoles.length > 0 ? currentRequiredRoles : ['dev'])

  const historyLastReviewerAgentId = readStringValue(metadata.lastReviewerAgentId)
  const historyLastReviewerDisplayName = readStringValue(metadata.lastReviewerDisplayName)
  const historyLastQaAgentId = readStringValue(metadata.lastQaAgentId)
  const historyLastQaDisplayName = readStringValue(metadata.lastQaDisplayName)
  const allowSodRelaxation = readBooleanValue(routing.allowSodRelaxation)

  const isReachable = (id: string | undefined): boolean => {
    if (!id) return false
    if (!isAgentReachable) return true
    return isAgentReachable(id)
  }

  // SoD: review/QA stage assignment must never land back on the implementer.
  // A stale assignedAgentId or lastQa/lastReviewer pin equal to the implementer
  // is neutralized so the stage stays role-pullable by a distinct agent.
  const sodImplementerAgentId =
    readStringValue(metadata.implementerAgentId) ||
    readStringValue(metadata.lastImplementerAgentId) ||
    readStringValue(routing.implementationAssignedAgentId)
  const sourceActors = readSourceSodActors(metadata)
  const sourceActorIds = new Set([...sourceActors.implementers, ...sourceActors.reviewers])
  const distinctFromImplementer = (id: string | undefined): string | undefined =>
    id && (id === sodImplementerAgentId || sourceActorIds.has(id)) && !allowSodRelaxation && !sodExceptionFor(metadata, nextStatus, id) ? undefined : id
  const distinctFromReviewer = (id: string | undefined): string | undefined =>
    id && id === historyLastReviewerAgentId && !allowSodRelaxation && !sodExceptionFor(metadata, nextStatus, id) ? undefined : id
  const distinctFromPriorStageAgents = (id: string | undefined): string | undefined =>
    distinctFromReviewer(distinctFromImplementer(id))

  const clearStageClaimResidue = (target: Record<string, unknown>): void => {
    delete target.claimedAt
    delete target.claimedBy
    delete target.claimedByDisplayName
    delete target.claimedByStatus
    delete target.claimMode
  }

  if (nextStatus === 'ready_for_review') {
    const reviewStageSod = readReviewStageSodAgentIds(metadata)
    const eligibleReviewer = (id: string | undefined): string | undefined => {
      const candidate = distinctFromImplementer(id)
      if (!candidate || allowSodRelaxation) return candidate
      return candidate === reviewStageSod.qaAgentId || candidate === reviewStageSod.failedReviewerAgentId ? undefined : candidate
    }
    const explicitReviewerAllowed = eligibleReviewer(explicitStageAssignedAgentId)
    const preferredReviewerAgentId = explicitStageAssignmentCleared
      ? undefined
      : eligibleReviewer(isReachable(historyLastReviewerAgentId) ? historyLastReviewerAgentId : undefined)
    const stageAssignedAgentId =
      explicitReviewerAllowed ||
      eligibleReviewer(compatibleCurrentStageAssignment('reviewer')) ||
      preferredReviewerAgentId
    next.requiredRoles = ['reviewer']
    clearTopLevelQaAssignmentFields(next)
    delete routing.assignmentRejected
    if (explicitStageAssignedAgentId && !explicitReviewerAllowed) {
      routing.assignmentRejected = {
        agentId: explicitStageAssignedAgentId,
        reason: 'sod_violation',
        stage: 'ready_for_review',
        at: new Date().toISOString()
      }
    }
    if (stageAssignedAgentId) {
      setAssignedAgentFields(next, routing, stageAssignedAgentId, undefined)
    } else {
      clearAssignedAgentFields(next, routing)
    }
    routing.requiredRoles = ['reviewer']
    if (preferredReviewerAgentId && stageAssignedAgentId === preferredReviewerAgentId) {
      routing.preferredReviewerAgentId = preferredReviewerAgentId
      if (historyLastReviewerDisplayName) routing.preferredReviewerDisplayName = historyLastReviewerDisplayName
    } else {
      delete routing.preferredReviewerAgentId
      delete routing.preferredReviewerDisplayName
    }
    if (rememberedImplementationAgentId) routing.implementationAssignedAgentId = rememberedImplementationAgentId
    routing.implementationRequiredRoles = implementationRoles
    next.routing = routing
    return next
  }

  if (nextStatus === 'review_in_progress') {
    next.requiredRoles = ['reviewer']
    clearTopLevelQaAssignmentFields(next)
    clearStageClaimResidue(routing)
    if (actorAgentId) {
      setAssignedAgentFields(next, routing, actorAgentId, actorDisplayName)
      next.lastReviewerAgentId = actorAgentId
      if (actorDisplayName) next.lastReviewerDisplayName = actorDisplayName
    }
    routing.requiredRoles = ['reviewer']
    if (rememberedImplementationAgentId) routing.implementationAssignedAgentId = rememberedImplementationAgentId
    routing.implementationRequiredRoles = implementationRoles
    next.routing = routing
    return next
  }

  if (nextStatus === 'ready_for_qa') {
    // Only leaving an actual review approves work. A blocked/ready QA recovery
    // restores its lane without making the recovery caller a reviewer.
    if (currentStatus === 'review_in_progress' && actorAgentId) {
      next.lastReviewerAgentId = actorAgentId
      if (actorDisplayName) next.lastReviewerDisplayName = actorDisplayName
      routing.lastReviewerAgentId = actorAgentId
      if (actorDisplayName) routing.lastReviewerDisplayName = actorDisplayName
    }
    const explicitQaAllowed = distinctFromPriorStageAgents(explicitStageAssignedAgentId)
    const preferredQaAgentId = explicitStageAssignmentCleared
      ? undefined
      : distinctFromPriorStageAgents(isReachable(historyLastQaAgentId) ? historyLastQaAgentId : undefined)
    const stageAssignedAgentId =
      explicitQaAllowed ||
      distinctFromPriorStageAgents(compatibleCurrentStageAssignment('qa')) ||
      preferredQaAgentId
    next.requiredRoles = ['qa']
    clearTopLevelQaAssignmentFields(next)
    delete routing.qaAssignedAgentId
    delete routing.qaAssignedDisplayName
    delete routing.assignmentRejected
    if (explicitStageAssignedAgentId && !explicitQaAllowed) {
      routing.assignmentRejected = {
        agentId: explicitStageAssignedAgentId,
        reason: 'sod_violation',
        stage: 'ready_for_qa',
        at: new Date().toISOString()
      }
    }
    if (stageAssignedAgentId) {
      setAssignedAgentFields(next, routing, stageAssignedAgentId, undefined)
    } else {
      clearAssignedAgentFields(next, routing)
    }
    routing.requiredRoles = ['qa']
    if (preferredQaAgentId && stageAssignedAgentId === preferredQaAgentId) {
      routing.preferredQaAgentId = preferredQaAgentId
      if (historyLastQaDisplayName) routing.preferredQaDisplayName = historyLastQaDisplayName
    } else {
      delete routing.preferredQaAgentId
      delete routing.preferredQaDisplayName
    }
    if (rememberedImplementationAgentId) routing.implementationAssignedAgentId = rememberedImplementationAgentId
    routing.implementationRequiredRoles = implementationRoles
    next.routing = routing
    return next
  }

  if (nextStatus === 'qa_in_progress') {
    // A same-status QA write has two very different sources and only one may move the claim.
    // Assignment recovery is a DECISION: it resolves the replacement first and calls this
    // normalizer acting AS that agent, so the explicit pin and the actor are the same id. A
    // metadata-only reroute is DRIFT: it names an agent the caller is not acting as, and must
    // never unseat the sitting QA actor (the guarantee qa-sod-stage-routing pins).
    //
    // Requiring the two to agree separates them. Before this, history won outright whenever the
    // status did not change, so recovery's replacement was overwritten by the stale lastQa pin:
    // the receipt named the new agent while metadata.assignedAgentId and workspace_my_work still
    // named the old one, and the intended agent never received a claim (task 1000ace2).
    const recoveredActiveQaAgentId = explicitStageAssignedAgentId && explicitStageAssignedAgentId === actorAgentId
      ? explicitStageAssignedAgentId
      : undefined
    const activeQaAgentId = sameStatus
      ? (recoveredActiveQaAgentId || historyLastQaAgentId || currentAssignedAgentId)
      : actorAgentId
    // Only a name that belongs to the resolved agent may travel with it. An explicit pin naming
    // someone other than the actor would otherwise carry the actor's snapshot, and a stale name
    // beside a fresh id reads as the wrong agent on every operator surface.
    const activeQaDisplayName = !sameStatus || activeQaAgentId === actorAgentId
      ? actorDisplayName
      : activeQaAgentId === historyLastQaAgentId
        ? historyLastQaDisplayName
        : undefined
    next.requiredRoles = ['qa']
    if (activeQaAgentId) {
      setAssignedAgentFields(next, routing, activeQaAgentId, activeQaDisplayName)
      setQaAssignmentFields(next, routing, activeQaAgentId, activeQaDisplayName)
    }
    routing.requiredRoles = ['qa']
    if (rememberedImplementationAgentId) routing.implementationAssignedAgentId = rememberedImplementationAgentId
    routing.implementationRequiredRoles = implementationRoles
    next.routing = routing
    return next
  }

  if (nextStatus === 'changes_required' || nextStatus === 'qa_failed') {
    // Rework routing has two sources and they are not equals. An explicit caller pin is a
    // routing DECISION, usually the lead expressing a constraint role-pull cannot state; the
    // remembered implementer is HISTORY. History used to win silently, so a lead pinning the
    // rework to a specific agent got someone else with an ok receipt (task 02850587).
    // The remembered implementer is also liveness-filtered here, the way the reviewer (:372),
    // QA (:427) and in_progress (:525-526) lanes already filter theirs — without it, history
    // parks rework on a departed instance, which is how an expired id sharing a live agent's
    // displayName was selected. An explicit pin is deliberately NOT liveness-filtered, matching
    // the reviewer/QA lanes: a caller naming a target is a decision to honour, not a guess to
    // second-guess, and refusing it would strand the lead with no way to route rework at all.
    const reachableRememberedImplementationAgentId = isReachable(rememberedImplementationAgentId)
      ? rememberedImplementationAgentId
      : undefined
    const stageAssignedAgentId = explicitStageAssignmentCleared
      ? undefined
      : (explicitStageAssignedAgentId || reachableRememberedImplementationAgentId)
    next.requiredRoles = implementationRoles
    clearTopLevelQaAssignmentFields(next)
    if (stageAssignedAgentId) {
      // Only the remembered implementer's own displayName snapshot may travel with it. For any
      // other target the snapshot is dropped rather than carried, because a stale name beside a
      // fresh id reads as the wrong agent on every operator surface.
      const stageAssignedDisplayName = stageAssignedAgentId === rememberedImplementationAgentId
        ? rememberedImplementationDisplayName
        : undefined
      setAssignedAgentFields(next, routing, stageAssignedAgentId, stageAssignedDisplayName)
      if (!readStringValue(next.lastImplementerAgentId) && reachableRememberedImplementationAgentId) {
        next.lastImplementerAgentId = reachableRememberedImplementationAgentId
      }
      if (rememberedImplementationDisplayName && !readStringValue(next.lastImplementerDisplayName)) {
        next.lastImplementerDisplayName = rememberedImplementationDisplayName
      }
    } else {
      clearAssignedAgentFields(next, routing)
    }
    routing.requiredRoles = implementationRoles
    clearStageClaimResidue(routing)
    if (explicitImplementationAssignmentCleared) {
      delete routing.implementationAssignedAgentId
      delete routing.implementationAssignedDisplayName
    } else if (rememberedImplementationAgentId) {
      routing.implementationAssignedAgentId = rememberedImplementationAgentId
      if (rememberedImplementationDisplayName) {
        routing.implementationAssignedDisplayName = rememberedImplementationDisplayName
      } else {
        delete routing.implementationAssignedDisplayName
      }
    }
    routing.implementationRequiredRoles = implementationRoles
    next.routing = routing
    return next
  }

  if (nextStatus === 'in_progress') {
    next.requiredRoles = inProgressRoles
    clearTopLevelQaAssignmentFields(next)
    // The execution assignee is the explicitly-routed target or an existing
    // implementer pin. A genuine implementation worker claim takes ownership
    // even when stale post-restart metadata still names a previous assignee.
    // A lead/scheduler performing an on-behalf transition is the control-plane
    // actor, not the implementer, so it must not overwrite the target.
    const currentImplId = readStringValue(routing.implementationAssignedAgentId)
    const currentAssignedId = currentAssignedAgentId
    const resolvedImplId = currentImplId && (currentStatus === 'in_progress' || isReachable(currentImplId)) ? currentImplId : undefined
    const resolvedAssignedId = currentAssignedId && (currentStatus === 'in_progress' || isReachable(currentAssignedId)) ? currentAssignedId : undefined
    const workerSelfClaimId =
      actorIsImplementationWorker &&
      actorAgentId &&
      currentStatus !== 'in_progress' &&
      !explicitStageAssignedAgentId
        ? actorAgentId
        : undefined

    const stageAssignedAgentId =
      explicitStageAssignedAgentId ||
      workerSelfClaimId ||
      resolvedImplId ||
      resolvedAssignedId ||
      actorAgentId
    if (stageAssignedAgentId) {
      // Written through setAssignedAgentFields rather than by hand so a displayName belonging to
      // the PREVIOUS assignee cannot survive an id change: a lead assignmentRecovery onto this
      // lane returned assignedAgentId of the replacement beside assignedDisplayName of the agent
      // it replaced (task 02850587). The name is only supplied when the actor is the target,
      // which is the one case where it is known here; otherwise the stale snapshot is dropped and
      // readers resolve the current name from the agent record, as this field's contract requires.
      const stageAssignedDisplayName = actorAgentId && actorAgentId === stageAssignedAgentId
        ? actorDisplayName
        : undefined
      setAssignedAgentFields(next, routing, stageAssignedAgentId, stageAssignedDisplayName)
      // Review-packaged task: metadata.implementerAgentId names the author of the
      // work under review. The claiming actor executes the review, so assignment
      // follows the claimer, but SoD implementer attribution must stay on the
      // recorded implementer or the reviewer's own ready_for_qa route is later
      // rejected as self-approval.
      const explicitImplementerAgentId = readStringValue(next.implementerAgentId)
      if (explicitImplementerAgentId && actorAgentId && explicitImplementerAgentId !== actorAgentId) {
        next.lastImplementerAgentId = explicitImplementerAgentId
        delete next.lastImplementerDisplayName
        routing.implementationAssignedAgentId = explicitImplementerAgentId
      } else {
        if (actorAgentId && actorAgentId === stageAssignedAgentId) {
          next.lastImplementerAgentId = actorAgentId
          if (actorDisplayName) next.lastImplementerDisplayName = actorDisplayName
        } else if (!readStringValue(next.lastImplementerAgentId)) {
          next.lastImplementerAgentId = stageAssignedAgentId
        }
        routing.implementationAssignedAgentId = stageAssignedAgentId
      }
    } else {
      delete next.assignedAgentId
      delete routing.assignedAgentId
    }
    routing.requiredRoles = inProgressRoles
    clearStageClaimResidue(routing)
    routing.implementationRequiredRoles = inProgressRoles
    next.routing = routing
    return next
  }

  if (nextStatus === 'tested') {
    // Accept current-round QA independently of whether the historical author can receive new
    // delivery work. A caller-selected successor is validated normally; automatic fallback uses
    // only an eligible live owner. Source, reviewer and QA attribution remain historical facts.
    const completedQaAgentId = currentStatus === 'qa_in_progress'
      ? (historyLastQaAgentId || currentAssignedAgentId)
      : historyLastQaAgentId
    if (completedQaAgentId) {
      const completedQaDisplayName = completedQaAgentId === historyLastQaAgentId ? historyLastQaDisplayName : undefined
      setQaAssignmentFields(next, routing, completedQaAgentId, completedQaDisplayName)
    }
    // A metadata-only tested write preserves the current delivery owner. A fresh completion
    // honors explicit assignment/clear before a named owner or the historical implementer.
    const integrationOwnerAgentId = explicitStageAssignmentCleared
      ? undefined
      : explicitStageAssignedAgentId || (sameStatus
          ? currentAssignedAgentId
          : [readStringValue(next.integrationOwnerAgentId), rememberedImplementationAgentId].find((id) => isReachable(id)))
    if (integrationOwnerAgentId) {
      setAssignedAgentFields(next, routing, integrationOwnerAgentId, undefined)
    } else {
      clearAssignedAgentFields(next, routing)
    }
    // Delivery ownership is separate from source authorship, including a successor selected
    // after a family pause. Do not make that successor a source actor for later SoD checks.
    if (rememberedImplementationAgentId) routing.implementationAssignedAgentId = rememberedImplementationAgentId
    const integrationRoles = implementationRoles.length > 0 ? implementationRoles : ['dev']
    next.requiredRoles = integrationRoles
    routing.requiredRoles = integrationRoles
    routing.implementationRequiredRoles = integrationRoles
    clearStageClaimResidue(routing)
    next.routing = routing
    return next
  }

  if (nextStatus === 'done') {
    const completedQaAgentId = currentStatus === 'qa_in_progress'
      ? (historyLastQaAgentId || currentAssignedAgentId)
      : historyLastQaAgentId
    if (completedQaAgentId) {
      const completedQaDisplayName = completedQaAgentId === historyLastQaAgentId ? historyLastQaDisplayName : undefined
      setQaAssignmentFields(next, routing, completedQaAgentId, completedQaDisplayName)
    }
    delete next.assignedAgentId
    delete next.requiredRoles
    delete routing.assignedAgentId
    delete routing.requiredRoles
    if (rememberedImplementationAgentId) routing.implementationAssignedAgentId = rememberedImplementationAgentId
    if (implementationRoles.length > 0) routing.implementationRequiredRoles = implementationRoles
    next.routing = routing
    return next
  }

  return next
}

export function preserveActiveQaClaimMetadata(
  currentMetadata: Record<string, unknown> | undefined,
  nextMetadata: Record<string, unknown> | undefined,
  currentStatus: TaskStatus,
  nextStatus: TaskStatus
): Record<string, unknown> | undefined {
  if (!nextMetadata) return nextMetadata
  if (currentStatus !== 'qa_in_progress' || nextStatus !== 'qa_in_progress') return nextMetadata
  const currentRouting = currentMetadata?.routing && typeof currentMetadata.routing === 'object' && !Array.isArray(currentMetadata.routing)
    ? currentMetadata.routing as Record<string, unknown>
    : {}
  const qaAgentId =
    readStringValue(currentMetadata?.lastQaAgentId) ||
    readStringValue(currentMetadata?.assignedAgentId) ||
    readStringValue(currentRouting.qaAssignedAgentId) ||
    readStringValue(currentRouting.assignedAgentId)
  if (!qaAgentId) return nextMetadata

  const qaDisplayName =
    readStringValue(currentMetadata?.lastQaDisplayName) ||
    readStringValue(currentRouting.qaAssignedDisplayName)
  const next = { ...nextMetadata }
  const routing = next.routing && typeof next.routing === 'object' && !Array.isArray(next.routing)
    ? { ...(next.routing as Record<string, unknown>) }
    : {}
  next.assignedAgentId = qaAgentId
  routing.assignedAgentId = qaAgentId
  setQaAssignmentFields(next, routing, qaAgentId, qaDisplayName)
  next.routing = routing
  return next
}

export function isSummaryTaskMetadata(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false
  return metadata.isSummaryTask === true || metadata.summaryTask === true
}

// A QA failure means the review that passed the task missed the defect, so the review of its
// correction must come from someone else. The marker names the QA agent and that reviewer at the
// moment QA fails, and lives until the correction clears review or the task closes.
export function withQaFailureCorrectionMarker(
  metadata: Record<string, unknown> | undefined,
  currentStatus: TaskStatus,
  nextStatus: TaskStatus,
  actorAgentId: string | undefined
): Record<string, unknown> | undefined {
  if (!metadata || currentStatus === nextStatus) return metadata
  const opens = nextStatus === 'qa_failed'
  // A QA PASS into tested closes the correction cycle too: later integration rework is new work (f83b1e7b).
  const closes = nextStatus === 'done' || nextStatus === 'cancelled' || nextStatus === 'tested'
  if (!opens && !closes) return metadata
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? { ...(metadata.routing as Record<string, unknown>) }
    : {}
  if (closes) {
    if (!('qaFailureCorrection' in routing) && !('qaFailureCorrection' in metadata)) return metadata
    delete routing.qaFailureCorrection
    const next: Record<string, unknown> = { ...metadata, routing }
    delete next.qaFailureCorrection
    return next
  }
  const reviewed = metadata.reviewedCandidate && typeof metadata.reviewedCandidate === 'object' && !Array.isArray(metadata.reviewedCandidate)
    ? metadata.reviewedCandidate as Record<string, unknown>
    : undefined
  const reviewerAgentId =
    readStringValue(reviewed?.approvedBy) ||
    readStringValue(metadata.lastReviewerAgentId) ||
    readStringValue(routing.lastReviewerAgentId) ||
    null
  routing.qaFailureCorrection = {
    qaAgentId: actorAgentId || readStringValue(metadata.lastQaAgentId) || readStringValue(routing.lastQaAgentId) || null,
    reviewerAgentId
  }
  const next: Record<string, unknown> = { ...metadata, routing }
  delete next.qaFailureCorrection
  return next
}

/**
 * The review-stage exclusions beyond the implementer. The agent that ran QA must stay free to
 * re-QA the correction, which it could not do after also reviewing it (reviewer_qa), so it is
 * never the reviewer of that fix; nor is the reviewer who passed the version that failed QA.
 */
export function readReviewStageSodAgentIds(metadata: Record<string, unknown>): {
  qaAgentId: string | undefined
  failedReviewerAgentId: string | undefined
} {
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown>
    : {}
  const correction = (routing.qaFailureCorrection && typeof routing.qaFailureCorrection === 'object'
    ? routing.qaFailureCorrection
    : (metadata.qaFailureCorrection && typeof metadata.qaFailureCorrection === 'object'
      ? metadata.qaFailureCorrection
      : undefined)) as Record<string, unknown> | undefined
  const reviewed = metadata.reviewedCandidate && typeof metadata.reviewedCandidate === 'object' && !Array.isArray(metadata.reviewedCandidate)
    ? metadata.reviewedCandidate as Record<string, unknown>
    : undefined
  return {
    qaAgentId:
      readStringValue(correction?.qaAgentId) ||
      readStringValue(metadata.lastQaAgentId) ||
      readStringValue(routing.lastQaAgentId),
    failedReviewerAgentId:
      readStringValue(correction?.reviewerAgentId) ||
      (correction ? readStringValue(reviewed?.approvedBy) : undefined)
  }
}

export type StageSodViolation =
  | 'implementer_review'
  | 'implementer_qa'
  | 'reviewer_qa'
  | 'qa_review'
  | 'failed_review_rereview'
  | 'source_actor_review'
  | 'source_actor_qa'

export function violatesStageSeparationOfDuties(
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus,
  agentId: string | undefined
): StageSodViolation | null {
  return evaluateStageSeparationOfDuties(metadata, status, agentId, true)
}

export type StageSodConflictClass = 'independent' | 'source_only' | 'hard'

/**
 * How an agent stands against a task's next stage, ignoring any fallback selection:
 * `independent` has no conflict, `source_only` is excluded solely by the source tasks' actors, and
 * `hard` is excluded by the current task's own implementer/reviewer/QA history. The source-only
 * class is the only one a lead-authorized fallback can ever reach. Source exclusion is checked
 * first by the evaluator, so `hard` is decided with the source actors removed, which stops an agent
 * who is both a source actor and the current implementer from being read as source-only.
 */
export function classifyStageSodConflict(
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus,
  agentId: string | undefined
): StageSodConflictClass {
  if (!metadata || !agentId) return 'independent'
  if (evaluateStageSeparationOfDuties(metadata, status, agentId, false) === null) return 'independent'
  const { sourceSodActors: _sourceSodActors, ...withoutSourceActors } = metadata
  return evaluateStageSeparationOfDuties(withoutSourceActors, status, agentId, false) === null ? 'source_only' : 'hard'
}

function evaluateStageSeparationOfDuties(
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus,
  agentId: string | undefined,
  honorSourceFallback: boolean
): StageSodViolation | null {
  if (!metadata || !agentId) return null
  if (allowsSodRelaxation(metadata)) return null
  if (honorSourceFallback && sodExceptionFor(metadata, status, agentId)) return null
  // A summary task is a coordination container, not a code-QA gate: each child
  // already passed its own separation-of-duties review/QA. Closing the summary
  // (moving it through in_progress -> done) must not be treated as self-QA, or a
  // single lead can never close a summary it necessarily moved to in_progress.
  if (isSummaryTaskMetadata(metadata)) return null
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown>
    : {}

  const implementerAgentId =
    readStringValue(metadata.implementerAgentId) ||
    readStringValue(metadata.lastImplementerAgentId) ||
    readStringValue(routing.lastImplementerAgentId) ||
    readStringValue(metadata.implementationAssignedAgentId) ||
    readStringValue(routing.implementationAssignedAgentId)
  const reviewed = metadata.reviewedCandidate && typeof metadata.reviewedCandidate === 'object' && !Array.isArray(metadata.reviewedCandidate)
    ? metadata.reviewedCandidate as Record<string, unknown>
    : undefined
  const reviewerAgentId =
    readStringValue(reviewed?.approvedBy) ||
    readStringValue(metadata.lastReviewerAgentId) ||
    readStringValue(routing.lastReviewerAgentId) ||
    readStringValue(metadata.reviewAssignedAgentId) ||
    readStringValue(routing.reviewAssignedAgentId)
  const sourceActors = readSourceSodActors(metadata)
  const isSourceActor =
    (sourceActors.implementers.includes(agentId) || sourceActors.reviewers.includes(agentId)) &&
    !(honorSourceFallback && sodSourceFallbackSelectionFor(metadata, status, agentId))

  const { qaAgentId, failedReviewerAgentId } = readReviewStageSodAgentIds(metadata)
  const reviewStage = status === 'ready_for_review' || status === 'review_in_progress'

  if (reviewStage && isSourceActor) {
    return 'source_actor_review'
  }
  if ((status === 'ready_for_qa' || status === 'qa_in_progress' || status === 'tested' || status === 'done') && isSourceActor) {
    return 'source_actor_qa'
  }
  if (reviewStage && implementerAgentId === agentId) {
    return 'implementer_review'
  }
  if (reviewStage && qaAgentId === agentId) {
    return 'qa_review'
  }
  if (reviewStage && failedReviewerAgentId === agentId) {
    return 'failed_review_rereview'
  }
  if ((status === 'ready_for_qa' || status === 'qa_in_progress' || status === 'tested' || status === 'done') && implementerAgentId === agentId) {
    return 'implementer_qa'
  }
  if ((status === 'ready_for_qa' || status === 'qa_in_progress' || status === 'tested' || status === 'done') && reviewerAgentId === agentId) {
    return 'reviewer_qa'
  }
  return null
}

export interface SourceSodActors {
  implementers: string[]
  reviewers: string[]
}

export function readSourceSodActors(metadata: Record<string, unknown> | undefined): SourceSodActors {
  const raw = metadata?.sourceSodActors && typeof metadata.sourceSodActors === 'object' && !Array.isArray(metadata.sourceSodActors)
    ? metadata.sourceSodActors as Record<string, unknown>
    : {}
  return {
    implementers: normalizeStringArray(raw.implementers),
    reviewers: normalizeStringArray(raw.reviewers)
  }
}

export function mergeSourceSodActors(...sets: SourceSodActors[]): SourceSodActors {
  const implementers = new Set<string>()
  const reviewers = new Set<string>()
  for (const set of sets) {
    set.implementers.forEach((id) => implementers.add(id))
    set.reviewers.forEach((id) => reviewers.add(id))
  }
  return { implementers: [...implementers].sort(), reviewers: [...reviewers].sort() }
}

export function allowsSodRelaxation(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown>
    : {}
  const sodOverride = metadata.sodOverride && typeof metadata.sodOverride === 'object' && !Array.isArray(metadata.sodOverride)
    ? metadata.sodOverride as Record<string, unknown>
    : {}
  const routingSodOverride = routing.sodOverride && typeof routing.sodOverride === 'object' && !Array.isArray(routing.sodOverride)
    ? routing.sodOverride as Record<string, unknown>
    : {}
  const hasExplicitSodOverride =
    (readBooleanValue(routing.allowSodRelaxation) && Boolean(readStringValue(routing.sodRelaxationReason))) ||
    (readBooleanValue(routing.sodOverride) && Boolean(readStringValue(routing.sodOverrideReason))) ||
    ((readBooleanValue(sodOverride.allowed) || readBooleanValue(sodOverride.allow)) && Boolean(readStringValue(sodOverride.reason))) ||
    ((readBooleanValue(routingSodOverride.allowed) || readBooleanValue(routingSodOverride.allow)) && Boolean(readStringValue(routingSodOverride.reason)))
  return readBooleanValue(routing.allowSodRelaxation) ||
    hasExplicitSodOverride ||
    readStringValue(routing.workflowMode) === 'solo' ||
    readStringValue(routing.executionMode) === 'solo' ||
    readStringValue(metadata.workflowMode) === 'solo' ||
    readBooleanValue(metadata.soloMode)
}

function readBooleanValue(value: unknown): boolean {
  return value === true
}

function isStatusStageRoutingTarget(status: TaskStatus): boolean {
  return status === 'ready_for_review' ||
    status === 'review_in_progress' ||
    status === 'ready_for_qa' ||
    status === 'qa_in_progress' ||
    status === 'changes_required' ||
    status === 'qa_failed' ||
    status === 'in_progress' ||
    status === 'tested' ||
    status === 'done'
}

export function withExecutionClaimAssignment(
  metadata: Record<string, unknown> | undefined,
  currentStatus: TaskStatus,
  nextStatus: TaskStatus,
  actorAgentId: string | undefined,
  timestamp: string
): Record<string, unknown> | undefined {
  if (!actorAgentId) return metadata
  if (currentStatus === nextStatus) return metadata
  if (nextStatus !== 'in_progress' && nextStatus !== 'review_in_progress' && nextStatus !== 'qa_in_progress') {
    return metadata
  }
  const assignedAgentId = readStringValue(metadata?.assignedAgentId)
  if (assignedAgentId && assignedAgentId !== actorAgentId) return metadata

  const next = { ...(metadata || {}) }
  next.assignedAgentId = actorAgentId
  delete next.assignmentRecoveredFrom
  delete next.assignmentRecoveredTo
  delete next.assignmentRecoveredAt
  delete next.assignmentReclaimedAt
  const routing =
    next.routing && typeof next.routing === 'object' && !Array.isArray(next.routing)
      ? { ...(next.routing as Record<string, unknown>) }
      : {}
  if (!readStringValue(routing.claimMode)) routing.claimMode = 'role_pull'
  routing.claimedAt = timestamp
  routing.claimedByStatus = nextStatus
  routing.assignedAgentId = actorAgentId
  next.routing = routing
  return next
}

/**
 * The specific agent a task is explicitly pinned to for its CURRENT lane, if any.
 * A lane pin set by the lead (e.g. `routing.implementationAssignedAgentId`) must be
 * honored by idle / ready-queue-fill dispatch: only the pinned agent may be woken for
 * that task — never a role-eligible bystander. This is the guard for defect af18c7d4,
 * where a task pinned to agent X (but without a top-level `assignedAgentId` yet) fell
 * into role-based fan-out and was double-dispatched to agent Y.
 *
 * Returns undefined for genuinely unassigned tasks, which keep role-based fan-out.
 * Lanes are kept separate so a review/QA task is never restricted to the implementer
 * (which would violate separation of duties); each lane reads only its own pin field.
 */
export function resolveLanePinnedAgentId(
  task: { status: TaskStatus; metadata?: Record<string, unknown> | null }
): string | undefined {
  const metadata = task.metadata || {}
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? (metadata.routing as Record<string, unknown>)
    : {}
  if (task.status === 'ready_for_review') {
    return readStringValue(routing.reviewAssignedAgentId) || readStringValue(metadata.reviewAssignedAgentId) || undefined
  }
  if (task.status === 'ready_for_qa') {
    return readStringValue(routing.qaAssignedAgentId) || readStringValue(metadata.qaAssignedAgentId) || undefined
  }
  // Implementation lane: ready / changes_required / qa_failed.
  return readStringValue(routing.implementationAssignedAgentId) || readStringValue(metadata.implementationAssignedAgentId) || undefined
}
