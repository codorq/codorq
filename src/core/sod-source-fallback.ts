import { normalizeStringArray, readStringValue } from './metadata-utils.js'

// Source-provenance separation-of-duties fallback.
//
// An integration task inherits the agents of its source tasks (metadata.sourceSodActors) as
// excluded reviewers and QA. On a small fleet that can exclude everyone, and the task strands. A
// lead may authorize a bounded fallback for exactly that source-provenance conflict. It never
// reaches the current task's own implementer or reviewer, and it never applies while an
// independent candidate exists.
//
// Two records live at metadata.routing.sodSourceFallback:
//   authorization  written through task_update by an active lead, stamped here, never by the caller
//   selection      written only by the scheduler, after it found no independent candidate
// Consumers honour a selection only for the agent it names, at the stage it was made for, while a
// matching authorization is still present, so revoking the authorization revokes the selection.
//
// The authorization carries a machine-enforced actor scope (task a04bc417). By default it reaches
// only source reviewers/QA: an agent that implemented a source task is excluded unless the lead
// sets allowSourceImplementers, and allowedAgentIds narrows it to named agents. The scope is read
// from the authorization on every check, never from the reason text, so narrowing it also stops a
// selection that was already made or claimed.

export const SOD_SOURCE_FALLBACK_KEY = 'sodSourceFallback'
export const SOD_SOURCE_FALLBACK_AUTHORIZATION_TTL_MS = 24 * 60 * 60 * 1000
export const SOD_SOURCE_FALLBACK_UNCLAIMED_SELECTION_TTL_MS = 60 * 60 * 1000

export type SodFallbackStage = 'review' | 'qa'

export interface SodSourceFallbackAuthorization {
  authorizedBy: string
  authorizedAt: string
  expiresAt: string
  reason: string
  allowSourceImplementers: boolean
  allowedAgentIds?: string[]
}

export interface SodSourceFallbackCandidateAssessment {
  independent: string[]
  sourceOnly: string[]
  hard: string[]
  refused: Record<string, string>
}

export interface SodSourceFallbackSelection {
  selectedAgentId: string
  stage: SodFallbackStage
  authorizedBy: string
  reason: string
  assessedAt: string
  expiresAt: string
  // Stamped by the server when the selected agent claims the stage; absent while unclaimed.
  claimedAt?: string
  candidateAssessment: SodSourceFallbackCandidateAssessment
  priorParticipation: {
    sourceTaskIds: string[]
    implementedSource: boolean
    reviewedSource: boolean
  }
}

export interface SodFallbackActor {
  id: string
  roles: readonly string[]
  status?: string
}

export function sodFallbackStageForStatus(status: string | undefined): SodFallbackStage | null {
  if (status === 'ready_for_review' || status === 'review_in_progress') return 'review'
  if (status === 'ready_for_qa' || status === 'qa_in_progress' || status === 'tested' || status === 'done') return 'qa'
  return null
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function readRouting(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return readRecord(metadata?.routing)
}

function readFallbackRecord(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return readRecord(readRouting(metadata)?.[SOD_SOURCE_FALLBACK_KEY])
}

function parseAuthorization(raw: unknown): SodSourceFallbackAuthorization | null {
  const record = readRecord(raw)
  if (!record) return null
  const authorizedBy = readStringValue(record.authorizedBy)
  const authorizedAt = readStringValue(record.authorizedAt)
  const expiresAt = readStringValue(record.expiresAt)
  const reason = readStringValue(record.reason)
  if (!authorizedBy || !authorizedAt || !expiresAt || !reason) return null
  if (!Number.isFinite(Date.parse(authorizedAt)) || !Number.isFinite(Date.parse(expiresAt))) return null
  const allowedAgentIds = Array.isArray(record.allowedAgentIds) ? normalizeStringArray(record.allowedAgentIds) : undefined
  return {
    authorizedBy,
    authorizedAt,
    expiresAt,
    reason,
    allowSourceImplementers: record.allowSourceImplementers === true,
    ...(allowedAgentIds ? { allowedAgentIds } : {})
  }
}

function readSourceImplementers(metadata: Record<string, unknown> | undefined): string[] {
  return normalizeStringArray(readRecord(metadata?.sourceSodActors)?.implementers)
}

/** Why the authorization's actor scope excludes `agentId`, or null when the scope admits it. */
export function sodSourceFallbackScopeRefusal(
  metadata: Record<string, unknown> | undefined,
  authorization: SodSourceFallbackAuthorization,
  agentId: string
): 'sod_fallback_scope_source_implementer' | 'sod_fallback_scope_not_allowed' | null {
  if (authorization.allowedAgentIds && !authorization.allowedAgentIds.includes(agentId)) return 'sod_fallback_scope_not_allowed'
  if (!authorization.allowSourceImplementers && readSourceImplementers(metadata).includes(agentId)) return 'sod_fallback_scope_source_implementer'
  return null
}

function parseSelection(raw: unknown): SodSourceFallbackSelection | null {
  const record = readRecord(raw)
  if (!record) return null
  const selectedAgentId = readStringValue(record.selectedAgentId)
  const stage = record.stage === 'review' || record.stage === 'qa' ? record.stage : null
  const authorizedBy = readStringValue(record.authorizedBy)
  const reason = readStringValue(record.reason)
  const assessedAt = readStringValue(record.assessedAt)
  const expiresAt = readStringValue(record.expiresAt)
  const assessment = readRecord(record.candidateAssessment)
  const participation = readRecord(record.priorParticipation)
  if (!selectedAgentId || !stage || !authorizedBy || !reason || !assessedAt || !expiresAt || !assessment || !participation) return null
  const claimedAt = readStringValue(record.claimedAt)
  return {
    selectedAgentId,
    stage,
    authorizedBy,
    reason,
    assessedAt,
    expiresAt,
    ...(claimedAt ? { claimedAt } : {}),
    candidateAssessment: {
      independent: normalizeStringArray(assessment.independent),
      sourceOnly: normalizeStringArray(assessment.sourceOnly),
      hard: normalizeStringArray(assessment.hard),
      refused: readRecord(assessment.refused) as Record<string, string> | undefined ?? {}
    },
    priorParticipation: {
      sourceTaskIds: normalizeStringArray(participation.sourceTaskIds),
      implementedSource: participation.implementedSource === true,
      reviewedSource: participation.reviewedSource === true
    }
  }
}

export function readSodSourceFallbackAuthorization(
  metadata: Record<string, unknown> | undefined
): SodSourceFallbackAuthorization | null {
  return parseAuthorization(readFallbackRecord(metadata)?.authorization)
}

/** The authorization, only while it has not expired. The scheduler uses this to start a new selection. */
export function activeSodSourceFallbackAuthorization(
  metadata: Record<string, unknown> | undefined,
  nowMs: number
): SodSourceFallbackAuthorization | null {
  const authorization = readSodSourceFallbackAuthorization(metadata)
  if (!authorization) return null
  return Date.parse(authorization.expiresAt) > nowMs ? authorization : null
}

export function readSodSourceFallbackSelection(
  metadata: Record<string, unknown> | undefined
): SodSourceFallbackSelection | null {
  return parseSelection(readFallbackRecord(metadata)?.selection)
}

/**
 * The selection that lets `agentId` act at `status`, or null. It must name the agent, have been
 * made for the stage, and still sit beside an authorization by the same lead whose actor scope
 * admits the agent. An unclaimed selection also needs both records unexpired, so a claim cannot
 * outrun the scheduler's cleanup. Once claimed in time it holds until the stage ends, unless the
 * lead revokes the authorization or narrows its scope to exclude the agent.
 */
export function sodSourceFallbackSelectionFor(
  metadata: Record<string, unknown> | undefined,
  status: string | undefined,
  agentId: string | undefined,
  nowMs: number = Date.now()
): SodSourceFallbackSelection | null {
  if (!agentId) return null
  const stage = sodFallbackStageForStatus(status)
  if (!stage) return null
  const selection = readSodSourceFallbackSelection(metadata)
  if (!selection || selection.selectedAgentId !== agentId || selection.stage !== stage) return null
  const authorization = readSodSourceFallbackAuthorization(metadata)
  if (!authorization || authorization.authorizedBy !== selection.authorizedBy) return null
  if (sodSourceFallbackScopeRefusal(metadata, authorization, agentId)) return null
  if (!selection.claimedAt && (sodSourceFallbackSelectionLapsed(selection, nowMs) || Date.parse(authorization.expiresAt) <= nowMs)) return null
  return selection
}

const SOD_FALLBACK_CLAIM_STATUS: Record<SodFallbackStage, string> = { review: 'review_in_progress', qa: 'qa_in_progress' }

/**
 * Carries the selection across a status change. Call it after the transition guard, which must
 * judge the claim as unclaimed. The selected agent's claim stamps `claimedAt`; a claim by anyone
 * else, a return to the queue or leaving the stage ends the selection, so a later cycle starts over.
 */
export function advanceSodSourceFallbackSelection(input: {
  metadata: Record<string, unknown>
  previousStatus: string | undefined
  nextStatus: string
  actorAgentId: string | undefined
  nowMs?: number
}): Record<string, unknown> {
  const selection = readSodSourceFallbackSelection(input.metadata)
  if (!selection || input.previousStatus === input.nextStatus) return input.metadata
  const claimStatus = SOD_FALLBACK_CLAIM_STATUS[selection.stage]
  if (!selection.claimedAt && input.nextStatus === claimStatus) {
    return input.actorAgentId === selection.selectedAgentId
      ? withSodSourceFallbackSelection(input.metadata, { ...selection, claimedAt: new Date(input.nowMs ?? Date.now()).toISOString() })
      : withoutSodSourceFallbackSelection(input.metadata)
  }
  const sameStage = sodFallbackStageForStatus(input.nextStatus) === selection.stage
  const requeued = input.nextStatus === 'ready_for_review' || input.nextStatus === 'ready_for_qa'
  if (sameStage && !(selection.claimedAt && requeued)) return input.metadata
  return withoutSodSourceFallbackSelection(input.metadata)
}

export function sodSourceFallbackSelectionLapsed(selection: SodSourceFallbackSelection, nowMs: number): boolean {
  return Date.parse(selection.expiresAt) <= nowMs
}

function actorIsActiveLead(actor: SodFallbackActor | null | undefined): actor is SodFallbackActor {
  return Boolean(actor && actor.roles.includes('lead') && (actor.status === undefined || actor.status === 'active'))
}

/**
 * Applies a caller's write to routing.sodSourceFallback. Only an active lead may change it, and only
 * as `{ authorize: true, reason, allowSourceImplementers?, allowedAgentIds? }` (grant) or `null`
 * (revoke). The authorizer and the times are
 * stamped here, and a selection supplied by the caller is discarded: a selection is scheduler
 * evidence, not something a task update can assert. Resending the stored authorization unchanged
 * (agents often resend the whole routing object) keeps the stored record, selection included.
 */
export function applySodSourceFallbackInput(input: {
  current: Record<string, unknown> | undefined
  next: Record<string, unknown> | undefined
  explicit: Record<string, unknown> | undefined
  actor: SodFallbackActor | null | undefined
  taskId: string
  nowMs?: number
}): Record<string, unknown> | undefined {
  const { current, next, explicit, actor, taskId } = input
  const explicitRouting = readRouting(explicit)
  if (!explicitRouting || !Object.prototype.hasOwnProperty.call(explicitRouting, SOD_SOURCE_FALLBACK_KEY)) return next
  if (!next) return next
  const requested = explicitRouting[SOD_SOURCE_FALLBACK_KEY]
  const stored = readFallbackRecord(current)
  const request = readRecord(requested)
  const routing = { ...(readRouting(next) ?? {}) }

  const resendsStoredAuthorization = Boolean(
    stored && request && !('authorize' in request) &&
    JSON.stringify(request.authorization) === JSON.stringify(stored.authorization)
  )
  if (resendsStoredAuthorization) {
    routing[SOD_SOURCE_FALLBACK_KEY] = stored
    return { ...next, routing }
  }
  if (requested === null && !stored) {
    delete routing[SOD_SOURCE_FALLBACK_KEY]
    return { ...next, routing }
  }
  if (!actorIsActiveLead(actor)) {
    throw new Error(`Only an active lead may authorize or revoke the source-provenance separation-of-duties fallback for task ${taskId}.`)
  }
  if (requested === null) {
    delete routing[SOD_SOURCE_FALLBACK_KEY]
    return { ...next, routing }
  }
  const reason = readStringValue(request?.reason)
  if (!request || request.authorize !== true || !reason) {
    throw new Error(`routing.sodSourceFallback must be { authorize: true, reason, allowSourceImplementers?, allowedAgentIds? } or null for task ${taskId}.`)
  }
  if (request.allowSourceImplementers !== undefined && typeof request.allowSourceImplementers !== 'boolean') {
    throw new Error(`routing.sodSourceFallback.allowSourceImplementers must be a boolean for task ${taskId}.`)
  }
  const allowedAgentIds = request.allowedAgentIds === undefined ? undefined : normalizeStringArray(request.allowedAgentIds)
  if (allowedAgentIds !== undefined && (!Array.isArray(request.allowedAgentIds) || allowedAgentIds.length === 0)) {
    throw new Error(`routing.sodSourceFallback.allowedAgentIds must be a non-empty list of agent ids for task ${taskId}.`)
  }
  const nowMs = input.nowMs ?? Date.now()
  const authorization: SodSourceFallbackAuthorization = {
    authorizedBy: actor.id,
    authorizedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + SOD_SOURCE_FALLBACK_AUTHORIZATION_TTL_MS).toISOString(),
    reason: reason.trim(),
    allowSourceImplementers: request.allowSourceImplementers === true,
    ...(allowedAgentIds ? { allowedAgentIds } : {})
  }
  routing[SOD_SOURCE_FALLBACK_KEY] = { authorization }
  return { ...next, routing }
}

/** A new task cannot arrive pre-authorized: the fallback is granted by a lead on an existing task. */
export function assertSodSourceFallbackNotSeededOnCreate(metadata: Record<string, unknown> | undefined): void {
  const routing = readRouting(metadata)
  if (routing && Object.prototype.hasOwnProperty.call(routing, SOD_SOURCE_FALLBACK_KEY)) {
    throw new Error('routing.sodSourceFallback cannot be set at task creation; an active lead authorizes it with task_update on the existing task.')
  }
}

export function withSodSourceFallbackSelection(
  metadata: Record<string, unknown>,
  selection: SodSourceFallbackSelection
): Record<string, unknown> {
  const routing = { ...(readRouting(metadata) ?? {}) }
  const record = { ...(readRecord(routing[SOD_SOURCE_FALLBACK_KEY]) ?? {}), selection }
  routing[SOD_SOURCE_FALLBACK_KEY] = record
  return { ...metadata, routing }
}

export function withoutSodSourceFallbackSelection(metadata: Record<string, unknown>): Record<string, unknown> {
  const routing = readRouting(metadata)
  const record = readRecord(routing?.[SOD_SOURCE_FALLBACK_KEY])
  if (!routing || !record || !('selection' in record)) return metadata
  const { selection: _selection, ...rest } = record
  return { ...metadata, routing: { ...routing, [SOD_SOURCE_FALLBACK_KEY]: rest } }
}
