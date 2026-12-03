import { sodExceptionFor } from './sod-exception.js'
import { integrationProgressKey } from './integration-plan.js'
import type Database from 'better-sqlite3'
import type pg from 'pg'
import { agentSatisfiesRequiredRoles, AGENT_ROLES, type AgentRole } from '../agents.js'
import type { TaskStatus } from '../tasks/status.js'
import { deliveryPolicyProblems, hasValidGitCandidateIdentity, isGitCandidateMetadata, record, sameCommit } from './delivery-receipt.js'
import { normalizeStringArray, readStringValue } from './metadata-utils.js'
import { allowsSodRelaxation, isSummaryTaskMetadata } from './task-stage-routing.js'

// Write-side guards of the delivery completion contract (task f83b1e7b). Every status write runs
// through applyDeliveryWrite with the facts the transition needs, fetched per engine below:
//   - reviewedCandidate, acceptedCandidate and integrationLane are written only by the runtime;
//   - review approval (-> ready_for_qa) freezes the candidate, and the QA round cannot change it;
//   - completionPolicy 'non_git', deliveryPolicy and integrationOwnerAgentId are lead decisions;
//   - QA PASS into tested (or a non-Git done) needs a concrete PASS from the current QA round by an
//     independent agent, and freezes the accepted candidate;
//   - a non-Git done needs an existing accepted durable result for this task;
//   - one tested task per workspace holds the serial integration lane; the claim is checked inside
//     the write transaction (see liveLaneHolders*).

const RUNTIME_KEYS = ['reviewedCandidate', 'acceptedCandidate', 'integrationLane', 'deliveryProgress', 'sourceWorktreeRecovery'] as const
const LEAD_KEYS = ['completionPolicy', 'deliveryPolicy', 'integrationOwnerAgentId'] as const
const NON_GIT_RESULT_KINDS = ['qa_result', 'finding'] as const

export function toDeliveryActor(agent: { id: string; roles: string[] } | null | undefined): DeliveryActor | null {
  return agent ? { id: agent.id, roles: agent.roles, isLead: agent.roles.includes('lead') } : null
}

export interface DeliveryActor {
  id: string
  roles: string[]
  isLead: boolean
}

export interface RoundQaResult {
  id: string
  agentId: string
  outcome: string
  /** The commit the QA run declared it executed; null on legacy and non-Git results. */
  candidateCommit?: string | null
}

export interface NonGitResult {
  taskId: string
  workspaceId: string
  accepted: boolean
}

export interface DeliveryFacts {
  roundQaResult?: RoundQaResult | null
  nonGitResult?: NonGitResult | null
  /** The task's latest status change was qa_failed -> blocked (task 716c7a77). */
  blockedFromQaFailed?: boolean
}

export interface DeliveryFactNeeds {
  roundQa: boolean
  // A QA addendum's round starts at the failure it answers, not at review approval (QA 5460e1fc).
  roundStart: QaRoundStart
  nonGitRef: { kind: typeof NON_GIT_RESULT_KINDS[number]; id: string } | null
  blockedOrigin: boolean
}

function changed(current: unknown, next: unknown): boolean {
  return JSON.stringify(current ?? null) !== JSON.stringify(next ?? null)
}

function readNonGitResultRef(metadata: Record<string, unknown> | undefined): DeliveryFactNeeds['nonGitRef'] {
  const ref = record(metadata?.nonGitResultRef)
  const kind = readStringValue(ref?.kind)
  const id = readStringValue(ref?.id)
  if (!kind || !id || !NON_GIT_RESULT_KINDS.includes(kind as typeof NON_GIT_RESULT_KINDS[number])) return null
  return { kind: kind as typeof NON_GIT_RESULT_KINDS[number], id }
}

/**
 * A same-candidate QA addendum answers a QA failure with a later independent PASS (task c8ff13fa).
 * `blocked -> tested` is the same addendum for a task the lead held straight from qa_failed, and is
 * admitted only when the durable status history shows exactly that (task 716c7a77); it is never a
 * generic way out of blocked.
 */
function isQaAddendum(currentStatus: TaskStatus, nextStatus: TaskStatus): boolean {
  return nextStatus === 'tested' && (currentStatus === 'qa_failed' || currentStatus === 'blocked')
}

function isQaPassTransition(currentStatus: TaskStatus, nextStatus: TaskStatus, metadata: Record<string, unknown> | undefined): boolean {
  if (isSummaryTaskMetadata(metadata)) return false
  if (isQaAddendum(currentStatus, nextStatus)) return true
  if (currentStatus !== 'qa_in_progress') return false
  // A Git task's QA -> done is refused by the completion policy check with its own reason.
  return nextStatus === 'tested' || (nextStatus === 'done' && readStringValue(metadata?.completionPolicy) === 'non_git')
}

export function deliveryFactNeeds(currentStatus: TaskStatus, nextStatus: TaskStatus, metadata: Record<string, unknown> | undefined): DeliveryFactNeeds {
  const qaPass = isQaPassTransition(currentStatus, nextStatus, metadata)
  return {
    roundQa: qaPass,
    roundStart: isQaAddendum(currentStatus, nextStatus) ? 'qa_failed' : 'ready_for_qa',
    nonGitRef: qaPass && nextStatus === 'done' ? readNonGitResultRef(metadata) : null,
    blockedOrigin: currentStatus === 'blocked' && nextStatus === 'tested'
  }
}

/** Refuses runtime-owned keys from any caller and lead decisions from anyone but a lead. */
export function assertDeliveryKeyWrites(input: {
  taskId: string
  explicitMetadata: Record<string, unknown> | undefined
  currentMetadata: Record<string, unknown> | undefined
  actor: DeliveryActor | null
  // Task creation without an actor is the operator's own CLI path.
  actorlessIsOperator?: boolean
  // Only an update can carry a sourceIntegration request; applySourceIntegrationWrite verifies it.
  allowSourceIntegration?: boolean
  currentStatus?: TaskStatus
  nextStatus?: TaskStatus
}): void {
  const { taskId, explicitMetadata, currentMetadata, actor } = input
  if (!explicitMetadata) return
  if ((input.currentStatus === 'tested' || input.nextStatus === 'tested') &&
      isGitCandidateMetadata(currentMetadata) &&
      Object.prototype.hasOwnProperty.call(explicitMetadata, 'worktreePath') &&
      changed(currentMetadata?.worktreePath, explicitMetadata.worktreePath)) {
    throw new Error(`Task ${taskId} is tested: metadata.worktreePath cannot be added or changed by ordinary task_update; use task_recover_source_worktree to recover a missing binding or rebind a QA-accepted candidate committed in another owner's worktree.`)
  }
  if (!input.allowSourceIntegration && Object.prototype.hasOwnProperty.call(explicitMetadata, 'sourceIntegration') &&
    changed(currentMetadata?.sourceIntegration, explicitMetadata.sourceIntegration)) {
    throw new Error(`Task ${taskId}: metadata.sourceIntegration is recorded by the lead on a tested task, not on creation.`)
  }
  if (!input.allowSourceIntegration && record(record(explicitMetadata.deliveryReceipt)?.cleanup)?.state === 'retained') {
    throw new Error(`Task ${taskId}: retained cleanup is approved on an existing tested task, not on creation.`)
  }
  for (const key of RUNTIME_KEYS) {
    if (Object.prototype.hasOwnProperty.call(explicitMetadata, key) && changed(currentMetadata?.[key], explicitMetadata[key])) {
      if (key === 'reviewedCandidate') {
        throw new Error(`Task ${taskId}: metadata.reviewedCandidate is written by the runtime on a valid review transition to ready_for_qa. Remove it from metadata and retry task_update(status: 'ready_for_qa'); keep the approved candidate in evidence.commit and evidence.branch.`)
      }
      if (key === 'acceptedCandidate') {
        throw new Error(`Task ${taskId}: metadata.acceptedCandidate is written by the runtime after a current-round QA PASS transition. Remove it from metadata, record qa_result_add, then retry the valid tested or non-Git done transition.`)
      }
      throw new Error(`Task ${taskId}: metadata.${key} is written by the runtime, not by task_update.`)
    }
  }
  for (const key of LEAD_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(explicitMetadata, key) || !changed(currentMetadata?.[key], explicitMetadata[key])) continue
    // 'git' is the strict default anyone may state; only the non-Git bypass is a lead decision.
    if (key === 'completionPolicy' && explicitMetadata[key] === 'git') continue
    if (!actor?.isLead && !(actor === null && input.actorlessIsOperator)) throw new Error(`Task ${taskId}: metadata.${key} is a lead decision; only the lead can set it.`)
  }
  const policyProblems = deliveryPolicyProblems(explicitMetadata.deliveryPolicy)
  if (policyProblems.length > 0) throw new Error(`Task ${taskId}: ${policyProblems.join('; ')}.`)
  const completionPolicy = explicitMetadata.completionPolicy
  if (completionPolicy !== undefined && completionPolicy !== null && completionPolicy !== 'git' && completionPolicy !== 'non_git') {
    throw new Error(`Task ${taskId}: metadata.completionPolicy must be 'git' or 'non_git'.`)
  }
}

/**
 * A metadata write on a task that stays tested is integration progress: only the lead, the assigned
 * integration owner, or an implementation-role agent taking an unowned task may record it. It
 * grants neither QA approval nor the final close (finding 7f2d04f4).
 */
export function assertIntegrationOwnerWrite(metadata: Record<string, unknown> | undefined, actor: DeliveryActor & { displayName: string }, taskId: string): void {
  if (actor.isLead) return
  const owner = readStringValue(metadata?.assignedAgentId)
  if (owner !== actor.id) {
    throw new Error(`Task ${taskId} is tested: only its integration owner${owner ? ` ${owner}` : ''} or the lead records delivery progress, not ${actor.displayName}.`)
  }
  const requiredRoles = normalizeStringArray(metadata?.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
  if (requiredRoles.length > 0 && !agentSatisfiesRequiredRoles(actor.roles as AgentRole[], requiredRoles)) {
    throw new Error(`Agent ${actor.displayName} does not satisfy the integration roles of task ${taskId}: ${requiredRoles.join(', ')}.`)
  }
}

/**
 * Applies the runtime side of a delivery write and returns the metadata to persist plus whether the
 * write claims the serial integration lane (which the caller arbitrates inside its transaction).
 * Throws on any refusal, before anything is written.
 */
export function applyDeliveryWrite(input: {
  taskId: string
  currentStatus: TaskStatus
  nextStatus: TaskStatus
  currentMetadata: Record<string, unknown> | undefined
  explicitMetadata: Record<string, unknown> | undefined
  nextMetadata: Record<string, unknown> | undefined
  actor: DeliveryActor | null
  facts: DeliveryFacts
  now: string
  /** The verified current lead only moves the task to another parent (task c37936c0). */
  leadHierarchyOnly?: boolean
}): { metadata: Record<string, unknown> | undefined; laneClaim: boolean; qaRecovery: boolean } {
  const { taskId, currentStatus, nextStatus, currentMetadata, explicitMetadata, actor, facts, now } = input
  const qaRecovery = currentStatus === 'blocked' && nextStatus === 'tested'
  if (qaRecovery && (facts.blockedFromQaFailed !== true || isSummaryTaskMetadata(currentMetadata))) {
    throw new Error(`Task ${taskId}: blocked -> tested only recovers a QA candidate the lead held straight from qa_failed; other blocked work resumes through ready.`)
  }
  if (!input.nextMetadata) return { metadata: input.nextMetadata, laneClaim: false, qaRecovery }
  const next: Record<string, unknown> = { ...input.nextMetadata }
  let laneClaim = false

  // Review approval freezes the exact candidate the QA round validates (finding d543b642).
  const readCandidate = (metadata: Record<string, unknown> | undefined) => {
    const evidence = record(metadata?.evidence)
    return { commit: readStringValue(evidence?.commit), branch: readStringValue(evidence?.branch) }
  }
  const gitCandidate = !isSummaryTaskMetadata(next) && (isGitCandidateMetadata(currentMetadata) || isGitCandidateMetadata(next))
  const currentCandidate = readCandidate(currentMetadata)
  const incomingCandidate = readCandidate(next)
  if (gitCandidate && explicitMetadata && Object.prototype.hasOwnProperty.call(explicitMetadata, 'evidence') && (
    (currentCandidate.commit && !incomingCandidate.commit) || (currentCandidate.branch && !incomingCandidate.branch)
  )) {
    throw new Error(`Task ${taskId}: Git candidate identity cannot be removed; evidence.commit and evidence.branch must remain concrete.`)
  }
  // The review freeze below forbids adding a candidate once in review, so a declared Git leaf must
  // bring it on submission or reach review with nothing the reviewer may approve (task 389d9788).
  if (nextStatus === 'ready_for_review' && currentStatus !== 'ready_for_review' && !isSummaryTaskMetadata(next) &&
    readStringValue(next.completionPolicy) === 'git' && !hasValidGitCandidateIdentity(incomingCandidate)) {
    throw new Error(`Task ${taskId}: Git candidate identity requires a full evidence.commit object ID and a valid evidence.branch before review submission; include metadata.evidence in this ready_for_review update.`)
  }
  const explicitHandoffCommit = readStringValue(record(explicitMetadata?.handoff)?.commit)
  if (nextStatus === 'ready_for_review' && currentStatus !== 'ready_for_review' && gitCandidate &&
    explicitHandoffCommit && incomingCandidate.commit && !sameCommit(explicitHandoffCommit, incomingCandidate.commit)) {
    throw new Error(`Task ${taskId}: handoff.commit ${explicitHandoffCommit} conflicts with canonical evidence.commit ${incomingCandidate.commit}; update metadata.evidence to match the submitted candidate before review submission.`)
  }
  if (gitCandidate && (currentStatus === 'ready_for_review' || currentStatus === 'review_in_progress') && nextStatus !== 'in_progress' && (
    incomingCandidate.commit !== currentCandidate.commit || incomingCandidate.branch !== currentCandidate.branch
  )) {
    throw new Error(`Task ${taskId}: the review candidate is fixed; a changed candidate goes back to in_progress for implementation, review and QA.`)
  }
  const reviewApproval = currentStatus === 'review_in_progress' && nextStatus === 'ready_for_qa'
  if (reviewApproval) {
    if (gitCandidate && !hasValidGitCandidateIdentity(incomingCandidate)) {
      throw new Error(`Task ${taskId}: Git candidate identity requires a full evidence.commit object ID and a valid evidence.branch before review approval.`)
    }
    const exception = sodExceptionFor(next, 'review_in_progress', actor?.id)
    next.reviewedCandidate = { ...readCandidate(next), approvedBy: actor?.id, approvedAt: now, ...(exception ? { independent: false, sodException: exception } : {}) }
  }
  // Recovery back into QA retains the existing approval and frozen identity;
  // it cannot approve a new candidate or attribute a review to its caller.
  const qaRound = currentStatus === 'ready_for_qa' || currentStatus === 'qa_in_progress' ||
    (nextStatus === 'ready_for_qa' && !reviewApproval) || isQaAddendum(currentStatus, nextStatus)
  const reviewed = record(qaRound ? currentMetadata?.reviewedCandidate : undefined)
  const inQaRound = nextStatus === 'ready_for_qa' || nextStatus === 'qa_in_progress' || nextStatus === 'tested' || nextStatus === 'done'
  // A lead write that changes neither the stage nor any metadata, such as a releaseExecution hold,
  // neither approves nor changes a candidate, so a legacy round may be held (task f7ed80c4). The
  // current lead reparenting the task is the same kind of write (task c37936c0).
  const leadAdministrativeWrite = actor?.isLead === true && currentStatus === nextStatus &&
    (explicitMetadata === undefined || input.leadHierarchyOnly === true)
  if (qaRound && inQaRound && !isSummaryTaskMetadata(next) && !leadAdministrativeWrite) {
    if (gitCandidate && (!reviewed || !hasValidGitCandidateIdentity({ commit: readStringValue(reviewed.commit), branch: readStringValue(reviewed.branch) }))) {
      throw new Error(`Task ${taskId}: the review-approved candidate is incomplete; return to implementation and independent review rather than backfilling QA approval.`)
    }
    // Non-Git legacy rounds keep their compatibility path. Git rounds require the snapshot above.
    const frozen = reviewed ? { commit: readStringValue(reviewed.commit), branch: readStringValue(reviewed.branch) } : readCandidate(currentMetadata)
    const incoming = readCandidate(next)
    if (incoming.commit !== frozen.commit || incoming.branch !== frozen.branch) {
      throw new Error(`Task ${taskId}: evidence ${incoming.commit ?? 'none'} is not the review-approved candidate ${frozen.commit ?? 'none'}; a changed candidate goes back to in_progress for review and QA.`)
    }
  }

  if (isQaPassTransition(currentStatus, nextStatus, next)) {
    const qa = facts.roundQaResult
    if (!qa && isQaAddendum(currentStatus, nextStatus)) {
      throw new Error(`Task ${taskId} has no QA result recorded since it moved to qa_failed: a QA addendum needs a new PASS on the unchanged candidate.`)
    }
    if (!qa) throw new Error(`Task ${taskId} has no QA result recorded in the current QA round: record a concrete qa_result PASS before passing QA.`)
    if (qa.outcome !== 'pass') throw new Error(`Task ${taskId}: the latest QA result of the current round (${qa.id}) is ${qa.outcome}, not a PASS.`)
    if (isQaAddendum(currentStatus, nextStatus) && actor?.id !== qa.agentId && !actor?.isLead) {
      throw new Error(`Task ${taskId}: a QA addendum is recorded by the QA agent of PASS ${qa.id} or the lead.`)
    }
    if (!allowsSodRelaxation(next) && !sodExceptionFor(next, 'qa_in_progress', qa.agentId)) {
      const routing = record(next.routing)
      const implementer = readStringValue(next.implementerAgentId) || readStringValue(next.lastImplementerAgentId) || readStringValue(routing?.implementationAssignedAgentId)
      const reviewer = readStringValue(reviewed?.approvedBy) || readStringValue(next.lastReviewerAgentId)
      if (qa.agentId === implementer || qa.agentId === reviewer) {
        throw new Error(`Task ${taskId}: QA PASS ${qa.id} was recorded by the task's implementer or reviewer; independent QA is required.`)
      }
    }
    if (nextStatus === 'tested') {
      const candidate = readCandidate(next)
      const executed = readStringValue(qa.candidateCommit)
      if (gitCandidate && !executed) {
        throw new Error(`Task ${taskId}: QA PASS ${qa.id} does not name the commit it executed, so it cannot accept the review-approved candidate ${candidate.commit ?? 'none'}. Run QA on that candidate and record qa_result_add with candidateCommit set to it, then retry tested.`)
      }
      if (gitCandidate && executed!.toLowerCase() !== candidate.commit?.toLowerCase()) {
        throw new Error(`Task ${taskId}: QA PASS ${qa.id} executed ${executed}, not the review-approved candidate ${candidate.commit ?? 'none'}; it cannot accept that candidate. Run QA on the approved candidate, or route the changed candidate back through in_progress, review and QA.`)
      }
      next.acceptedCandidate = {
        ...(sodExceptionFor(next, 'qa_in_progress', qa.agentId) ? { independent: false, sodException: sodExceptionFor(next, 'qa_in_progress', qa.agentId) } : {}),
        commit: candidate.commit,
        branch: candidate.branch,
        qaResultId: qa.id,
        qaAgentId: qa.agentId,
        acceptedAt: now
      }
    } else {
      const ref = readNonGitResultRef(next)
      if (!ref) throw new Error(`Task ${taskId} has completionPolicy 'non_git' but no valid nonGitResultRef {kind: ${NON_GIT_RESULT_KINDS.join('|')}, id}.`)
      const result = facts.nonGitResult
      if (!result) throw new Error(`Task ${taskId}: nonGitResultRef ${ref.kind} ${ref.id} does not exist.`)
      if (result.taskId !== taskId || result.workspaceId !== readStringValue(next.workspaceId)) throw new Error(`Task ${taskId}: nonGitResultRef ${ref.kind} ${ref.id} belongs to another task.`)
      if (!result.accepted) throw new Error(`Task ${taskId}: nonGitResultRef ${ref.kind} ${ref.id} is not an accepted result.`)
    }
  }

  if (currentStatus === 'tested' && nextStatus === 'tested') {
    const currentEvidence = record(currentMetadata?.evidence)
    const nextEvidence = record(next.evidence)
    if (changed(currentEvidence?.commit, nextEvidence?.commit) || changed(currentEvidence?.branch, nextEvidence?.branch)) {
      throw new Error(`Task ${taskId} is tested: its QA-accepted candidate is fixed. Move it to in_progress to rework, then review and QA again.`)
    }
    if (!actor?.isLead && explicitMetadata && (
      Object.prototype.hasOwnProperty.call(explicitMetadata, 'assignedAgentId') ||
      Object.prototype.hasOwnProperty.call(record(explicitMetadata.routing) ?? {}, 'assignedAgentId')
    ) && readStringValue(explicitMetadata.assignedAgentId ?? record(explicitMetadata.routing)?.assignedAgentId) !== readStringValue(currentMetadata?.assignedAgentId)) {
      throw new Error(`Task ${taskId} is tested: only the lead reassigns its integration.`)
    }
    // The lane belongs to the task, held for its integration owner whoever records the claim, so a
    // lead claim cannot sidestep arbitration and a reassigned or recovered owner inherits it. Only
    // the lead releases a lane early; leaving tested releases it otherwise (finding e55237ac).
    const requestedState = readStringValue(record(record(explicitMetadata?.deliveryReceipt)?.integration)?.state)
    const lane = record(currentMetadata?.integrationLane)
    // An unowned task (its owner was recovered away) is taken over by the agent that claims it.
    if (requestedState === 'in_progress' && actor && (!lane || !readStringValue(currentMetadata?.assignedAgentId))) {
      let owner = readStringValue(next.assignedAgentId)
      if (!owner) {
        owner = actor.id
        next.assignedAgentId = actor.id
        next.routing = { ...(record(next.routing) ?? {}), assignedAgentId: actor.id, implementationAssignedAgentId: actor.id }
      }
      next.integrationLane = {
        holderAgentId: owner,
        claimedBy: actor.id,
        candidateCommit: readStringValue(record(next.acceptedCandidate)?.commit),
        claimedAt: now
      }
      laneClaim = true
    } else if (requestedState === 'released' && lane) {
      if (!actor?.isLead) throw new Error(`Task ${taskId}: only the lead releases a held integration lane.`)
      delete next.integrationLane
    }
  }

  stampReportedVerification(next, currentMetadata, explicitMetadata, actor, now)

  if (nextStatus === 'tested' && integrationProgressKey(currentMetadata) !== integrationProgressKey(next)) {
    next.deliveryProgress = { at: now }
  }
  return { metadata: next, laneClaim, qaRecovery }
}

/**
 * The runtime, not the caller, records who wrote reported integration evidence into Codorq and
 * when (task 1ca6dc5d). An unchanged report keeps its original stamp; a changed one is re-stamped.
 */
function stampReportedVerification(
  next: Record<string, unknown>,
  currentMetadata: Record<string, unknown> | undefined,
  explicitMetadata: Record<string, unknown> | undefined,
  actor: DeliveryActor | null,
  now: string
): void {
  const incoming = record(record(record(explicitMetadata?.deliveryReceipt)?.integration)?.verification)
  const receipt = record(next.deliveryReceipt)
  const integration = record(receipt?.integration)
  if (!incoming || !receipt || !integration) return
  const observation = (value: Record<string, unknown> | null) => {
    if (!value) return null
    const { recordedBy: _by, recordedAt: _at, ...rest } = value
    return rest
  }
  const current = record(record(record(currentMetadata?.deliveryReceipt)?.integration)?.verification)
  const stamp = current && !changed(observation(current), observation(incoming))
    ? { recordedBy: current.recordedBy, recordedAt: current.recordedAt }
    : actor ? { recordedBy: actor.id, recordedAt: now } : {}
  const { recordedBy: _by, recordedAt: _at, ...observed } = incoming
  next.deliveryReceipt = { ...receipt, integration: { ...integration, verification: { ...observed, ...stamp } } }
}

/**
 * Leaving tested releases the integration lane, and integration rework drops the QA acceptance so
 * the reworked candidate is reviewed and QA-passed again. Runs after the transition is validated,
 * since the lead's close checks the lane it releases.
 */
export function releaseDeliveryState(metadata: Record<string, unknown> | undefined, currentStatus: TaskStatus, nextStatus: TaskStatus): Record<string, unknown> | undefined {
  if (!metadata || nextStatus === 'tested') return metadata
  if (metadata.integrationLane === undefined && !(currentStatus === 'tested' && nextStatus === 'in_progress')) return metadata
  const next = { ...metadata }
  delete next.integrationLane
  if (currentStatus === 'tested' && nextStatus === 'in_progress') {
    delete next.acceptedCandidate
    delete next.sourceIntegration
  }
  return next
}

/** A held task takes no QA addendum: there is no claimed QA run for the hold to leave alone. */
export function assertQaAddendumNotHeld(taskId: string, currentStatus: TaskStatus, nextStatus: TaskStatus, releaseExecution: string | null | undefined): void {
  if (isQaAddendum(currentStatus, nextStatus) && releaseExecution === 'hold') {
    throw new Error(`Task ${taskId} is held (releaseExecution: hold); clear the hold before recording its QA addendum.`)
  }
}

export function laneConflictMessage(taskId: string, holders: Array<{ id: string; title: string; holderAgentId: string }>): string {
  const named = holders.map((holder) => `"${holder.title}" (${holder.id}) held by ${holder.holderAgentId}`).join(', ')
  return `Task ${taskId} cannot claim the integration lane: the workspace integrates one task at a time and ${named} holds it.`
}

function liveHolders(rows: Array<{ id: string; title: string; metadataJson: string | null }>): Array<{ id: string; title: string; holderAgentId: string }> {
  const holders: Array<{ id: string; title: string; holderAgentId: string }> = []
  for (const row of rows) {
    let metadata: Record<string, unknown> | null = null
    try { metadata = record(JSON.parse(row.metadataJson || 'null')) } catch { metadata = null }
    const lane = record(metadata?.integrationLane)
    if (lane) holders.push({ id: row.id, title: row.title, holderAgentId: readStringValue(metadata?.assignedAgentId) || readStringValue(lane.holderAgentId) || 'no owner' })
  }
  return holders
}

/** Other tested tasks of the list that hold the lane. Call inside an IMMEDIATE transaction. */
export function liveLaneHoldersSqlite(db: Database.Database, listId: string, taskId: string) {
  const rows = db.prepare(`
    SELECT id, title, metadata_json AS metadataJson FROM tasks
    WHERE list_id = ? AND status = 'tested' AND id != ?
      AND json_extract(metadata_json, '$.integrationLane') IS NOT NULL
  `).all(listId, taskId) as Array<{ id: string; title: string; metadataJson: string | null }>
  return liveHolders(rows)
}

/** Serializes lane claims of the list with a transaction-scoped advisory lock, then reads holders. */
export async function liveLaneHoldersPostgres(client: pg.PoolClient, listId: string, taskId: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`codorq-integration-lane:${listId}`])
  const result = await client.query(`
    SELECT id, title, metadata_json AS "metadataJson" FROM tasks
    WHERE list_id = $1 AND status = 'tested' AND id != $2
      AND metadata_json::jsonb -> 'integrationLane' IS NOT NULL
      AND jsonb_typeof(metadata_json::jsonb -> 'integrationLane') = 'object'
  `, [listId, taskId])
  return liveHolders(result.rows as Array<{ id: string; title: string; metadataJson: string | null }>)
}

export type QaRoundStart = 'ready_for_qa' | 'qa_failed'

// The current QA round starts at the task's latest move into ready_for_qa; its latest result decides.
// Addenda use the shared task event order for recorded results. Historical results lack
// that marker, so only their strictly later timestamps can establish eligibility.
export function roundQaResultSqlite(db: Database.Database, taskId: string, start: QaRoundStart = 'ready_for_qa'): RoundQaResult | null {
  if (start === 'qa_failed') {
    const row = db.prepare(`
      WITH failure AS (
        SELECT id, created_at FROM task_events
        WHERE task_id = ? AND event_type = 'task_updated' AND json_extract(payload_json, '$.status.to') = 'qa_failed'
        ORDER BY id DESC LIMIT 1
      )
      SELECT qa.id, qa.agent_id AS agentId, qa.outcome, qa.candidate_commit AS candidateCommit
      FROM qa_results qa CROSS JOIN failure
      LEFT JOIN task_events event ON event.task_id = qa.task_id AND event.event_type = 'qa_result_recorded'
        AND json_extract(event.payload_json, '$.qaResultId') = qa.id
      WHERE qa.task_id = ? AND (
        (event.id > failure.id AND event.id = (
          SELECT MAX(id) FROM task_events WHERE task_id = qa.task_id AND event_type = 'qa_result_recorded'
        )) OR (event.id IS NULL AND qa.created_at > failure.created_at)
      )
      ORDER BY qa.created_at DESC,
        CASE WHEN event.id IS NULL AND qa.outcome <> 'pass' THEN 1 ELSE 0 END DESC,
        COALESCE(event.id, 0) DESC, qa.rowid DESC LIMIT 1
    `).get(taskId, taskId) as RoundQaResult | undefined
    return row ?? null
  }
  const row = db.prepare(`
    SELECT id, agent_id AS agentId, outcome, candidate_commit AS candidateCommit FROM qa_results
    WHERE task_id = ? AND created_at >= COALESCE((
      SELECT MAX(created_at) FROM task_events
      WHERE task_id = ? AND event_type = 'task_updated' AND json_extract(payload_json, '$.status.to') = ?
    ), '')
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(taskId, taskId, start) as RoundQaResult | undefined
  return row ?? null
}

export async function roundQaResultPostgres(pool: Pick<pg.Pool, 'query'>, taskId: string, start: QaRoundStart = 'ready_for_qa'): Promise<RoundQaResult | null> {
  if (start === 'qa_failed') {
    const result = await pool.query(`
      WITH failure AS (
        SELECT id, created_at FROM task_events
        WHERE task_id = $1 AND event_type = 'task_updated' AND payload_json::jsonb -> 'status' ->> 'to' = 'qa_failed'
        ORDER BY id DESC LIMIT 1
      )
      SELECT qa.id, qa.agent_id AS "agentId", qa.outcome, qa.candidate_commit AS "candidateCommit"
      FROM qa_results qa CROSS JOIN failure
      LEFT JOIN task_events event ON event.task_id = qa.task_id AND event.event_type = 'qa_result_recorded'
        AND event.payload_json::jsonb ->> 'qaResultId' = qa.id
      WHERE qa.task_id = $1 AND (
        (event.id > failure.id AND event.id = (
          SELECT MAX(id) FROM task_events WHERE task_id = qa.task_id AND event_type = 'qa_result_recorded'
        )) OR (event.id IS NULL AND qa.created_at > failure.created_at)
      )
      ORDER BY qa.created_at DESC,
        CASE WHEN event.id IS NULL AND qa.outcome <> 'pass' THEN 1 ELSE 0 END DESC,
        COALESCE(event.id, 0) DESC, qa.id DESC LIMIT 1
    `, [taskId])
    return (result.rows[0] as RoundQaResult | undefined) ?? null
  }
  const result = await pool.query(`
    SELECT id, agent_id AS "agentId", outcome, candidate_commit AS "candidateCommit" FROM qa_results
    WHERE task_id = $1 AND created_at >= COALESCE((
      SELECT MAX(created_at) FROM task_events
      WHERE task_id = $1 AND event_type = 'task_updated' AND payload_json::jsonb -> 'status' ->> 'to' = $2
    ), '-infinity'::timestamptz)
    ORDER BY created_at DESC LIMIT 1
  `, [taskId, start])
  return (result.rows[0] as RoundQaResult | undefined) ?? null
}

/** Whether the task's latest real status change was qa_failed -> blocked. */
export function blockedFromQaFailedSqlite(db: Database.Database, taskId: string): boolean {
  const row = db.prepare(`
    SELECT json_extract(payload_json, '$.status.from') AS fromStatus, json_extract(payload_json, '$.status.to') AS toStatus FROM task_events
    WHERE task_id = ? AND event_type = 'task_updated'
      AND json_extract(payload_json, '$.status.to') IS NOT NULL
      AND json_extract(payload_json, '$.status.from') IS NOT json_extract(payload_json, '$.status.to')
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(taskId) as { fromStatus: string | null; toStatus: string | null } | undefined
  return row?.fromStatus === 'qa_failed' && row.toStatus === 'blocked'
}

export async function blockedFromQaFailedPostgres(pool: pg.Pool, taskId: string): Promise<boolean> {
  const result = await pool.query(`
    SELECT payload_json::jsonb -> 'status' ->> 'from' AS "fromStatus", payload_json::jsonb -> 'status' ->> 'to' AS "toStatus" FROM task_events
    WHERE task_id = $1 AND event_type = 'task_updated'
      AND payload_json::jsonb -> 'status' ->> 'to' IS NOT NULL
      AND (payload_json::jsonb -> 'status' ->> 'from') IS DISTINCT FROM (payload_json::jsonb -> 'status' ->> 'to')
    ORDER BY created_at DESC, id DESC LIMIT 1
  `, [taskId])
  const row = result.rows[0] as { fromStatus: string | null; toStatus: string | null } | undefined
  return row?.fromStatus === 'qa_failed' && row.toStatus === 'blocked'
}

export function nonGitResultSqlite(db: Database.Database, ref: NonNullable<DeliveryFactNeeds['nonGitRef']>): NonGitResult | null {
  const row = ref.kind === 'qa_result'
    ? db.prepare(`SELECT task_id AS taskId, workspace_id AS workspaceId, outcome = 'pass' AS accepted FROM qa_results WHERE id = ?`).get(ref.id)
    : db.prepare(`SELECT task_id AS taskId, workspace_id AS workspaceId, status = 'accepted' AS accepted FROM review_findings WHERE id = ?`).get(ref.id)
  const found = row as { taskId: string; workspaceId: string; accepted: number } | undefined
  return found ? { taskId: found.taskId, workspaceId: found.workspaceId, accepted: Boolean(found.accepted) } : null
}

export async function nonGitResultPostgres(pool: pg.Pool, ref: NonNullable<DeliveryFactNeeds['nonGitRef']>): Promise<NonGitResult | null> {
  const result = ref.kind === 'qa_result'
    ? await pool.query(`SELECT task_id AS "taskId", workspace_id AS "workspaceId", outcome = 'pass' AS accepted FROM qa_results WHERE id = $1`, [ref.id])
    : await pool.query(`SELECT task_id AS "taskId", workspace_id AS "workspaceId", status = 'accepted' AS accepted FROM review_findings WHERE id = $1`, [ref.id])
  const found = result.rows[0] as { taskId: string; workspaceId: string; accepted: boolean } | undefined
  return found ? { taskId: found.taskId, workspaceId: found.workspaceId, accepted: Boolean(found.accepted) } : null
}
