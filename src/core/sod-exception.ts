import { readStringValue } from './metadata-utils.js'

export type SodExceptionStage = 'review' | 'qa'
export type SodException = {
  taskId: string
  workspaceId: string
  stage: SodExceptionStage
  agentId: string
  candidateCommit: string
  authorizedBy: string
  authorizedAt: string
  reason: string
  independent: false
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function sodExceptionStage(status: string | undefined): SodExceptionStage | null {
  if (status === 'ready_for_review' || status === 'review_in_progress') return 'review'
  if (['ready_for_qa', 'qa_in_progress', 'tested', 'done', 'qa_failed'].includes(status ?? '')) return 'qa'
  return null
}

export function readSodException(metadata: Record<string, unknown> | undefined): SodException | null {
  const raw = record(record(metadata?.routing)?.sodException)
  if (!raw || raw.independent !== false || !['review', 'qa'].includes(String(raw.stage))) return null
  for (const key of ['taskId', 'workspaceId', 'agentId', 'candidateCommit', 'authorizedBy', 'authorizedAt', 'reason']) {
    if (!readStringValue(raw[key])) return null
  }
  if (!Number.isFinite(Date.parse(String(raw.authorizedAt)))) return null
  return raw as SodException
}

export function sodExceptionFor(metadata: Record<string, unknown> | undefined, status: string | undefined, agentId: string | undefined): SodException | null {
  const authorization = readSodException(metadata)
  if (!authorization || !agentId || authorization.agentId !== agentId || authorization.stage !== sodExceptionStage(status)) return null
  if (authorization.workspaceId !== metadata?.workspaceId || authorization.candidateCommit !== readStringValue(record(metadata?.evidence)?.commit)) return null
  return authorization
}

/** Granting also assigns the actor, so capability preflight must inspect this target. */
export function sodExceptionRequestedAgentId(metadata: Record<string, unknown> | undefined): string | undefined {
  const request = record(record(metadata?.routing)?.sodException)
  return request?.authorize === true ? readStringValue(request.agentId) || undefined : undefined
}

/** Only the verified operator surface or transport-bound active workspace lead can issue this record. */
export function applySodExceptionInput(input: {
  current?: Record<string, unknown>
  next?: Record<string, unknown>
  explicit?: Record<string, unknown>
  taskId: string
  authorityId?: string
  now?: string
  status: string
  nextStatus?: string
}): Record<string, unknown> | undefined {
  const { current, next, explicit, taskId, authorityId } = input
  if (!next) return next
  const routing = { ...(record(next.routing) ?? {}) }
  const recorded = readSodException(current)
  const stored = recorded && recorded.taskId === taskId && recorded.stage === sodExceptionStage(input.status) && recorded.workspaceId === next.workspaceId &&
    recorded.candidateCommit === readStringValue(record(next.evidence)?.commit) ? recorded : null
  const explicitRouting = record(explicit?.routing)
  if (!explicitRouting || !Object.prototype.hasOwnProperty.call(explicitRouting, 'sodException')) {
    // A caller cannot delete or replace a protected record by replacing its parent metadata.
    if (stored) routing.sodException = stored
    else delete routing.sodException
    return { ...next, routing }
  }
  const requested = explicitRouting.sodException
  if (stored && JSON.stringify(requested) === JSON.stringify(stored)) return { ...next, routing: { ...routing, sodException: stored } }
  if (!authorityId) throw new Error(`Task ${taskId}: a verified operator or active workspace lead must authorize or revoke a SoD exception.`)
  if (requested === null) {
    delete routing.sodException
    return { ...next, routing }
  }
  const request = record(requested)
  const stage = request?.stage
  const agentId = readStringValue(request?.agentId)
  const reason = readStringValue(request?.reason)
  const commit = readStringValue(record(current?.evidence)?.commit)
  const workspaceId = readStringValue(next.workspaceId)
  if ((input.nextStatus && input.nextStatus !== input.status) || sodExceptionStage(input.status) !== stage || !['ready_for_review', 'ready_for_qa'].includes(input.status)) throw new Error(`Task ${taskId}: authorize only the current queued review or QA stage.`)
  if (request?.authorize !== true || (stage !== 'review' && stage !== 'qa') || !agentId || !reason || !commit || !workspaceId) {
    throw new Error(`Task ${taskId}: sodException requires { authorize: true, stage: 'review' | 'qa', agentId, reason }, workspace scope and evidence.commit. Routine assignment is not authorization.`)
  }
  routing.sodException = { taskId, workspaceId, stage, agentId, reason, candidateCommit: commit, authorizedBy: authorityId, authorizedAt: input.now ?? new Date().toISOString(), independent: false } satisfies SodException
  return { ...next, assignedAgentId: agentId, routing: { ...routing, assignedAgentId: agentId } }
}

export function assertSodExceptionNotSeededOnCreate(metadata: Record<string, unknown> | undefined): void {
  if (Object.prototype.hasOwnProperty.call(record(metadata?.routing) ?? {}, 'sodException')) throw new Error('Authorize a SoD exception on an existing task; task creation cannot seed authorization.')
}
