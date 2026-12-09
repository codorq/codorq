import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { StorageAdapter } from '../db/adapter.js'
import type { AgentInstanceRecord } from './agents-service.js'
import { resolveOperatorCallsign } from './callsign.js'
import { record } from './delivery-receipt.js'
import { parseJsonObject, readStringValue } from './metadata-utils.js'
import type { WorkspaceRecord } from './workspaces.js'
import { isRetainedSourceAuthor, retainedSourceOwner, type RetainedSourceContext } from './retained-source.js'
import {
  hasCurrentRetentionExpiry, readRetentionPayload, readRetentionPending, retentionPayloadDigest, RETENTION_ATTESTATION_REQUEST,
  type RetentionAttestationDecision, type RetentionAttestationPending
} from './retention-attestation.js'

export const ApprovalRequestStatusSchema = z.enum(['pending', 'approved', 'denied', 'expired'])

export const ApprovalRequestCreateInputSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  agentId: z.string().min(1),
  requestType: z.string().min(1),
  description: z.string().min(1),
  metadata: z.record(z.unknown()).optional(),
  expiresAt: z.string().optional()
})

export const ApprovalRequestResolveInputSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['approved', 'denied']),
  decidedBy: z.string().min(1),
  actorAgentId: z.string().min(1).optional(),
  metadata: z.record(z.unknown()).optional()
})

export type ApprovalDecidedByKind = 'operator_ui' | 'operator_cli' | 'agent' | 'system'

// Who is resolving, as established by the transport that received the call — never by the
// caller's own claim. `actorAgentId` is the agent bound to the MCP session; `claimedActorAgentId`
// is the optional argument the caller passed, which may only confirm that identity.
export interface ApprovalResolutionContext {
  route: ApprovalDecidedByKind
  actorAgentId?: string
  actorWorkspaceId?: string
  claimedActorAgentId?: string
}

export interface ApprovalCreationContext {
  actorAgentId: string
  actorWorkspaceId: string
  actorSessionId: string
}

const HUMAN_CLAIMING_DECIDED_BY = /^(?:human|operator)(?:$|[-_\s:])/i

export function isHumanClaimingDecidedBy(decidedBy: string): boolean {
  return HUMAN_CLAIMING_DECIDED_BY.test(decidedBy.trim())
}

export class ApprovalResolutionRefusedError extends Error {
  code = 'CODORQ_APPROVAL_RESOLUTION_REFUSED'
  reason: 'unbound_agent' | 'actor_mismatch' | 'self_approval' | 'cross_workspace' | 'human_claim'

  constructor(reason: ApprovalResolutionRefusedError['reason'], message: string) {
    super(`approval_resolve refused (${reason}): ${message}`)
    this.name = 'ApprovalResolutionRefusedError'
    this.reason = reason
  }
}

function assertResolutionAllowed(current: ApprovalRequestRecord, decidedBy: string, context: ApprovalResolutionContext): void {
  if (context.route !== 'agent') return
  if (!context.actorAgentId) {
    throw new ApprovalResolutionRefusedError('unbound_agent', 'the MCP session is not bound to a live agent; call session_start or agent_register first.')
  }
  if (context.claimedActorAgentId && context.claimedActorAgentId !== context.actorAgentId) {
    throw new ApprovalResolutionRefusedError('actor_mismatch', `actorAgentId ${context.claimedActorAgentId} does not match the session occupant ${context.actorAgentId}.`)
  }
  if (context.actorAgentId === current.agentId) {
    throw new ApprovalResolutionRefusedError('self_approval', `agent ${context.actorAgentId} cannot resolve its own approval request ${current.id}.`)
  }
  if (context.actorWorkspaceId && context.actorWorkspaceId !== current.workspaceId) {
    throw new ApprovalResolutionRefusedError('cross_workspace', `approval ${current.id} belongs to workspace ${current.workspaceId}, caller is in ${context.actorWorkspaceId}.`)
  }
  if (isHumanClaimingDecidedBy(decidedBy)) {
    throw new ApprovalResolutionRefusedError('human_claim', `decidedBy "${decidedBy}" claims a human decision; only the web operator route may record one.`)
  }
}

export interface ApprovalRequestRecord {
  id: string
  workspaceId: string
  sessionId: string
  agentId: string
  requestType: string
  description: string
  status: 'pending' | 'approved' | 'denied' | 'expired'
  metadata?: Record<string, unknown>
  createdAt: string
  decidedAt?: string
  decidedBy?: string
  decidedByKind?: ApprovalDecidedByKind
  expiresAt?: string
  agentDisplayName?: string
  workspaceTitle?: string
}

export interface ApprovalHistoryFilters {
  namespace: string
  workspaceId?: string
  statuses?: ApprovalRequestRecord['status'][]
  from?: string
  to?: string
  query?: string
  /** Lowercase hex id prefix; the full id matches exactly one approval. */
  idPrefix?: string
  limit?: number
  offset?: number
}

export interface ApprovalHistoryPage {
  items: ApprovalRequestRecord[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
}

export interface OperatorActionRecord {
  id: string
  approvalId: string
  kind: string
  workspaceId: string
  workspaceTitle?: string
  agentId: string
  agentDisplayName?: string
  taskTitle?: string
  description: string
  reason: string
  safeActions: string[]
  ageMs: number
  notification: {
    status: string
    channel: string
    pushAfter?: string
  }
}

export interface ApprovalsDeps {
  getAdapter(): StorageAdapter
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  updateAgentInstanceAsync(input: { agentId: string; metadata: Record<string, unknown> }): Promise<AgentInstanceRecord>
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString()
  return typeof value === 'string' && value ? value : undefined
}

export function mapApprovalRow(row: any): ApprovalRequestRecord {
  const metadata: Record<string, unknown> | undefined = row.metadata_json
    ? JSON.parse(row.metadata_json)
    : (row.metadataJson ? JSON.parse(row.metadataJson) : undefined)
  const workspaceId = row.workspace_id || row.workspaceId
  const rawAgentDisplayName = row.agent_display_name || row.agentDisplayName || undefined
  const agentFamily = row.agent_family ?? row.agentFamily
  const agentMeta = parseJsonObject(row.agent_metadata_json ?? row.agentMetadataJson)
  const logicalDisplayName = readStringValue(agentMeta?.logicalDisplayName)
  const agentDisplayName = rawAgentDisplayName && agentFamily && workspaceId
    ? resolveOperatorCallsign({
        family: agentFamily,
        workspaceId,
        logicalName: logicalDisplayName || rawAgentDisplayName,
        metadata: agentMeta
      })
    : rawAgentDisplayName
  return {
    id: row.id,
    workspaceId,
    sessionId: row.session_id || row.sessionId,
    agentId: row.agent_id || row.agentId,
    requestType: row.request_type || row.requestType,
    description: row.description,
    status: row.status,
    metadata,
    createdAt: normalizeTimestamp(row.created_at || row.createdAt) as string,
    decidedAt: normalizeTimestamp(row.decided_at || row.decidedAt),
    decidedBy: row.decided_by || row.decidedBy || undefined,
    decidedByKind: readDecidedByKind(metadata),
    expiresAt: normalizeTimestamp(row.expires_at || row.expiresAt),
    agentDisplayName,
    workspaceTitle: row.workspace_title || row.workspaceTitle || undefined
  }
}

function dateBoundary(value: string | undefined, inclusiveEnd = false): string | undefined {
  if (!value) return undefined
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Approval history dates must use YYYY-MM-DD.')
  const date = new Date(`${value}T00:00:00.000Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error('Approval history contains an invalid date.')
  }
  if (inclusiveEnd) date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString()
}

export async function listApprovalHistory(
  deps: ApprovalsDeps,
  rawFilters: ApprovalHistoryFilters
): Promise<ApprovalHistoryPage> {
  const filters = z.object({
    namespace: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    statuses: z.array(ApprovalRequestStatusSchema).max(4).optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    query: z.string().trim().max(200).optional(),
    idPrefix: z.string().regex(/^[0-9a-f-]{1,36}$/i).optional(),
    limit: z.number().int().min(1).max(100).default(25),
    offset: z.number().int().min(0).max(1_000_000).default(0)
  }).parse(rawFilters)
  const from = dateBoundary(filters.from)
  const toExclusive = dateBoundary(filters.to, true)
  if (from && toExclusive && from >= toExclusive) throw new Error('Approval history start date must not follow its end date.')

  const adapter = deps.getAdapter()
  const params: unknown[] = [filters.namespace]
  const clauses = ['w.namespace = $1']
  const add = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }
  if (filters.workspaceId) clauses.push(`a.workspace_id = ${add(filters.workspaceId)}`)
  if (filters.idPrefix) clauses.push(`LOWER(a.id) LIKE ${add(`${filters.idPrefix.toLowerCase()}%`)}`)
  if (filters.statuses?.length) {
    clauses.push(`a.status IN (${filters.statuses.map((status) => add(status)).join(', ')})`)
  }
  if (from) clauses.push(`a.decided_at >= ${add(from)}`)
  if (toExclusive) clauses.push(`a.decided_at < ${add(toExclusive)}`)
  if (filters.query) {
    const term = add(`%${filters.query.toLowerCase()}%`)
    clauses.push(`(
      LOWER(a.description) LIKE ${term} OR LOWER(a.request_type) LIKE ${term} OR
      LOWER(COALESCE(ai.display_name, a.agent_id)) LIKE ${term} OR
      LOWER(COALESCE(w.title, a.workspace_id)) LIKE ${term} OR
      LOWER(COALESCE(a.decided_by, '')) LIKE ${term} OR LOWER(a.id) LIKE ${term}
    )`)
  }
  const where = clauses.join(' AND ')
  const filterParams = [...params]
  const limitParam = add(filters.limit + 1)
  const offsetParam = add(filters.offset)
  const select = `
    FROM approvals a
    JOIN workspaces w ON w.id = a.workspace_id
    LEFT JOIN agent_instances ai ON ai.id = a.agent_id AND ai.workspace_id = a.workspace_id
    WHERE ${where}
  `
  let rows: any[]
  let total: number
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const count = await pool.query<{ total: string | number }>(`SELECT COUNT(*) AS total ${select}`, filterParams)
    total = Number(count.rows[0]?.total || 0)
    const result = await pool.query(
      `SELECT a.*, ai.display_name AS agent_display_name, ai.family AS agent_family, ai.metadata_json AS agent_metadata_json, w.title AS workspace_title ${select}
       ORDER BY CASE WHEN a.decided_at IS NULL THEN 1 ELSE 0 END, COALESCE(a.decided_at, a.created_at) DESC, a.id DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      params
    )
    rows = result.rows
  } else {
    const db = adapter.requireSqlite()
    const sqliteParams: unknown[] = []
    const sqliteSelect = select.replace(/\$(\d+)/g, (_match, index: string) => {
      sqliteParams.push(params[Number(index) - 1])
      return '?'
    })
    const count = db.prepare(`SELECT COUNT(*) AS total ${sqliteSelect}`).get(...sqliteParams) as { total?: number } | undefined
    total = Number(count?.total || 0)
    rows = db.prepare(
      `SELECT a.*, ai.display_name AS agent_display_name, ai.family AS agent_family, ai.metadata_json AS agent_metadata_json, w.title AS workspace_title ${sqliteSelect}
       ORDER BY CASE WHEN a.decided_at IS NULL THEN 1 ELSE 0 END, COALESCE(a.decided_at, a.created_at) DESC, a.id DESC
       LIMIT ? OFFSET ?`
    ).all(...sqliteParams, filters.limit + 1, filters.offset) as any[]
  }
  const hasMore = rows.length > filters.limit
  const items = rows.slice(0, filters.limit).map((row) => mapApprovalRow(row))
  return { items, total, limit: filters.limit, offset: filters.offset, hasMore }
}

function readDecidedByKind(metadata: Record<string, unknown> | undefined): ApprovalDecidedByKind | undefined {
  const value = metadata?.decidedByKind
  return value === 'operator_ui' || value === 'operator_cli' || value === 'agent' || value === 'system' ? value : undefined
}

export async function createApprovalRequest(
  deps: ApprovalsDeps, input: unknown, context?: ApprovalCreationContext
): Promise<ApprovalRequestRecord> {
  const parsed = ApprovalRequestCreateInputSchema.parse(input)
  const adapter = deps.getAdapter()
  const id = randomUUID()
  const now = new Date().toISOString()

  const retention = parsed.requestType === RETENTION_ATTESTATION_REQUEST
  let retentionPending: RetentionAttestationPending | undefined
  if (retention) {
    if (!context || context.actorAgentId !== parsed.agentId || context.actorWorkspaceId !== parsed.workspaceId ||
        context.actorSessionId !== parsed.sessionId) throw new Error('Shared-source retention requires an authenticated requester and current session.')
    const payload = readRetentionPayload(parsed.description)
    if (!payload || payload.workspaceId !== parsed.workspaceId || payload.expiresAt !== parsed.expiresAt ||
        payload.reviewerAgentId === context.actorAgentId || !hasCurrentRetentionExpiry(payload.expiresAt, now) ||
        parsed.metadata !== undefined) {
      throw new Error('Invalid shared-source retention request payload or expiry.')
    }
    retentionPending = {
      version: 1, approvalId: id, requesterAgentId: context.actorAgentId,
      payloadDigest: retentionPayloadDigest(parsed.description), state: 'pending'
    }
  }
  const meta = parsed.metadata || {}
  const incomingNotification = (meta.operatorNotification || {}) as Record<string, any>
  const delayMs = typeof incomingNotification.delayMs === 'number'
    ? incomingNotification.delayMs
    : (typeof meta.notificationDelayMs === 'number' ? meta.notificationDelayMs : 60_000)
  const pushAfter = incomingNotification.pushAfter || new Date(new Date(now).getTime() + delayMs).toISOString()
  const operatorNotification = {
    status: retention ? 'suppressed' : incomingNotification.status || 'pending',
    channel: incomingNotification.channel || 'ui',
    delayMs,
    pushAfter,
    ...incomingNotification
  }
  const finalMetadata = {
    ...meta,
    operatorNotification
  }

  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    await pool.query(
      `
      INSERT INTO approvals (
        id, workspace_id, session_id, agent_id, request_type, description,
        status, metadata_json, created_at, expires_at
        ${retentionPending ? ', retention_attestation_json' : ''}
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10${retentionPending ? ', $11' : ''})
      `,
      [id, parsed.workspaceId, parsed.sessionId, parsed.agentId, parsed.requestType, parsed.description, 'pending', JSON.stringify(finalMetadata), now, parsed.expiresAt || null,
        ...(retentionPending ? [JSON.stringify(retentionPending)] : [])]
    )
  } else {
    const db = adapter.requireSqlite()
    db.prepare(
      `
      INSERT INTO approvals (
        id, workspace_id, session_id, agent_id, request_type, description,
        status, metadata_json, created_at, expires_at
        ${retentionPending ? ', retention_attestation_json' : ''}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?${retentionPending ? ', ?' : ''})
      `
    ).run(id, parsed.workspaceId, parsed.sessionId, parsed.agentId, parsed.requestType, parsed.description, 'pending', JSON.stringify(finalMetadata), now, parsed.expiresAt || null,
      ...(retentionPending ? [JSON.stringify(retentionPending)] : []))
  }

  // Update agent state. This is a non-authoritative mirror only — the
  // operator-facing signal is derived from the approvals table itself (see
  // attention.ts), so a lost update here no longer hides the approval. A
  // pre-existing 'blocked' state is preserved rather than overwritten so a
  // genuine blocker and a pending approval don't mask each other.
  const agent = await deps.getAgentInstanceByIdAsync(parsed.agentId)
  if (agent) {
    const currentState = agent.metadata?.activityState
    const metadata = {
      ...agent.metadata,
      activityState: currentState === 'blocked' ? currentState : 'waiting_for_human',
      waitingForHumanReason: `Pending approval: ${parsed.description}`,
      waitingForHumanApprovalId: id,
      activityUpdatedAt: now
    }
    await deps.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata
    })
  }

  return (await getApprovalRequestById(deps, id))!
}

export async function getApprovalRequestById(deps: ApprovalsDeps, id: string): Promise<ApprovalRequestRecord | null> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const res = await pool.query('SELECT * FROM approvals WHERE id = $1', [id])
    return res.rows[0] ? mapApprovalRow(res.rows[0]) : null
  } else {
    const db = adapter.requireSqlite()
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id)
    return row ? mapApprovalRow(row) : null
  }
}

type ApprovalResolutionInput = z.infer<typeof ApprovalRequestResolveInputSchema>

function resolutionMetadata(
  current: ApprovalRequestRecord, parsed: ApprovalResolutionInput, context: ApprovalResolutionContext, now: string
): Record<string, unknown> {
  const retention = current.requestType === RETENTION_ATTESTATION_REQUEST
  // Typed custody must never carry unrelated approval authority in mutable metadata.
  const currentMeta: Record<string, unknown> = retention ? {} : current.metadata || {}
  const notification = (currentMeta.operatorNotification || {}) as Record<string, any>
  return {
    ...currentMeta,
    ...(retention ? {} : parsed.metadata),
    operatorNotification: {
      ...notification,
      status: notification.status === 'sent' ? 'sent' : 'suppressed',
      resolvedStatus: parsed.status,
      resolvedAt: now
    },
    decidedByKind: context.route,
    ...(context.route === 'agent' && context.actorAgentId ? { decidedByAgentId: context.actorAgentId } : {}),
    agentWake: { state: 'pending', requestedAt: now, attempts: 0 } satisfies ApprovalAgentWake
  }
}

function retentionDecisionFor(
  current: ApprovalRequestRecord, marker: unknown, reviewer: Record<string, unknown> | undefined, leadId: unknown,
  parsed: ApprovalResolutionInput, context: ApprovalResolutionContext, now: string
) {
  const pending = readRetentionPending(marker)
  if (current.requestType !== RETENTION_ATTESTATION_REQUEST || current.status !== 'pending' || !pending ||
      pending.approvalId !== current.id || pending.requesterAgentId !== current.agentId) {
    throw new Error('Shared-source retention requires an authenticated pending request marker.')
  }
  assertResolutionAllowed(current, parsed.decidedBy, context)
  const payload = readRetentionPayload(current.description)
  const digest = retentionPayloadDigest(current.description)
  const roles: unknown = typeof reviewer?.role_json === 'string' ? JSON.parse(reviewer.role_json) : undefined
  if (!payload || payload.workspaceId !== current.workspaceId || payload.expiresAt !== current.expiresAt ||
      !hasCurrentRetentionExpiry(payload.expiresAt, now) || context.route !== 'agent' ||
      context.actorWorkspaceId !== current.workspaceId || context.actorAgentId !== payload.reviewerAgentId ||
      !reviewer || reviewer.id !== payload.reviewerAgentId || reviewer.workspace_id !== current.workspaceId ||
      (reviewer.status !== 'active' && reviewer.status !== 'idle') || !Array.isArray(roles) || !roles.includes('reviewer') ||
      typeof leadId !== 'string' || !leadId || leadId === reviewer.id || payload.ownerAgentId === reviewer.id ||
      pending.payloadDigest !== digest || parsed.metadata?.attestationDigest !== digest ||
      Object.keys(parsed.metadata ?? {}).length !== 1) {
    throw new Error('Shared-source retention requires the distinct authenticated reviewer, exact payload digest and current expiry.')
  }
  const decision: RetentionAttestationDecision = { ...pending, state: 'approved', reviewerAgentId: payload.reviewerAgentId }
  return { decision, payload }
}

function retentionWorkspaceFromRow(
  workspaceId: string,
  row: { id?: string; lead_agent_id?: string | null; primary_path?: string | null; metadata_json?: string | null } | undefined
): RetainedSourceContext['workspace'] {
  if (!row) return null
  let parsedMeta: Record<string, unknown> | null = null
  if (row.metadata_json) {
    try { parsedMeta = JSON.parse(row.metadata_json) as Record<string, unknown> } catch { parsedMeta = null }
  }
  return {
    id: row.id || workspaceId,
    leadAgentId: row.lead_agent_id ?? null,
    primaryPath: row.primary_path ?? null,
    metadata: parsedMeta
  }
}

function assertDistinctRetentionSourceReviewer(
  payload: NonNullable<ReturnType<typeof readRetentionPayload>>,
  tasks: Array<{ id: string; metadata_json?: string | null }>,
  workspace: RetainedSourceContext['workspace']
): void {
  for (const candidate of [payload.target, ...payload.peers]) {
    const task = tasks.find(row => row.id === candidate.taskId)
    const metadata = task?.metadata_json ? JSON.parse(task.metadata_json) as Record<string, unknown> : undefined
    const accepted = record(metadata?.acceptedCandidate)
    if (metadata?.workspaceId !== payload.workspaceId || !task ||
        retainedSourceOwner(metadata, { taskId: task.id, workspace }) !== payload.ownerAgentId ||
        accepted?.commit !== candidate.commit || accepted.branch !== payload.sourceBranch || accepted.qaResultId !== candidate.qaResultId ||
        isRetainedSourceAuthor(metadata, payload, candidate)) {
      throw new Error('Shared-source retention requires an independent reviewer for each recorded source task.')
    }
  }
}

async function approveSharedRetention(
  adapter: StorageAdapter, parsed: ApprovalResolutionInput, context: ApprovalResolutionContext
): Promise<void> {
  if (context.route !== 'agent' || !context.actorAgentId) throw new Error('Shared-source retention requires an authenticated agent decision.')
  const actorId = context.actorAgentId
  const missing = () => new Error('Shared-source retention approval changed or expired before its decision.')
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    db.transaction(() => {
      const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(parsed.id) as Record<string, unknown> | undefined
      if (!row) throw missing()
      const current = mapApprovalRow(row)
      const workspaceRow = db.prepare('SELECT id, lead_agent_id, primary_path, metadata_json FROM workspaces WHERE id = ?').get(current.workspaceId) as { id?: string; lead_agent_id?: string | null; primary_path?: string | null; metadata_json?: string | null } | undefined
      const reviewer = db.prepare('SELECT id, workspace_id, status, role_json FROM agent_instances WHERE id = ?').get(actorId) as Record<string, unknown> | undefined
      const now = new Date().toISOString()
      const { decision, payload } = retentionDecisionFor(current, row.retention_attestation_json, reviewer, workspaceRow?.lead_agent_id ?? undefined, parsed, context, now)
      const taskIds = [payload.target, ...payload.peers].map(task => task.taskId)
      const source = db.prepare(`SELECT id, metadata_json FROM tasks WHERE id IN (${taskIds.map(() => '?').join(', ')})`).all(...taskIds) as Array<{ id: string; metadata_json?: string | null }>
      assertDistinctRetentionSourceReviewer(payload, source, retentionWorkspaceFromRow(current.workspaceId, workspaceRow))
      const decidedAt = new Date().toISOString()
      const result = db.prepare(`
        UPDATE approvals SET status = 'approved', decided_at = ?, decided_by = ?, metadata_json = ?, retention_attestation_json = ?
        WHERE id = ? AND status = 'pending' AND retention_attestation_json = ? AND expires_at > ?
      `).run(decidedAt, parsed.decidedBy, JSON.stringify(resolutionMetadata(current, parsed, context, decidedAt)),
        JSON.stringify(decision), parsed.id, row.retention_attestation_json, decidedAt)
      if (result.changes !== 1) throw missing()
    }).immediate()
    return
  }
  const client = await adapter.requirePostgres().connect()
  let discardClient = false
  try {
    await client.query('BEGIN')
    const row = (await client.query('SELECT * FROM approvals WHERE id = $1 FOR UPDATE', [parsed.id])).rows[0]
    if (!row) throw missing()
    const current = mapApprovalRow(row)
    const workspaceRow = (await client.query('SELECT id, lead_agent_id, primary_path, metadata_json FROM workspaces WHERE id = $1 FOR SHARE', [current.workspaceId])).rows[0] as { id?: string; lead_agent_id?: string | null; primary_path?: string | null; metadata_json?: string | null } | undefined
    const reviewer = (await client.query('SELECT id, workspace_id, status, role_json FROM agent_instances WHERE id = $1 FOR SHARE', [actorId])).rows[0]
    const now = new Date().toISOString()
    const { decision, payload } = retentionDecisionFor(current, row.retention_attestation_json, reviewer, workspaceRow?.lead_agent_id ?? undefined, parsed, context, now)
    const taskIds = [payload.target, ...payload.peers].map(task => task.taskId)
    const source = (await client.query<{ id: string; metadata_json?: string | null }>(
      'SELECT id, metadata_json FROM tasks WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE', [taskIds]
    )).rows
    assertDistinctRetentionSourceReviewer(payload, source, retentionWorkspaceFromRow(current.workspaceId, workspaceRow))
    const decidedAt = new Date().toISOString()
    const result = await client.query(`
      UPDATE approvals SET status = 'approved', decided_at = $1, decided_by = $2, metadata_json = $3, retention_attestation_json = $4
      WHERE id = $5 AND status = 'pending' AND retention_attestation_json = $6 AND expires_at > clock_timestamp()
    `, [decidedAt, parsed.decidedBy, JSON.stringify(resolutionMetadata(current, parsed, context, decidedAt)),
      JSON.stringify(decision), parsed.id, row.retention_attestation_json])
    if (result.rowCount !== 1) throw missing()
    await client.query('COMMIT')
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { discardClient = true }
    throw error
  } finally {
    client.release(discardClient)
  }
}

export async function resolveApprovalRequest(
  deps: ApprovalsDeps,
  input: unknown,
  context: ApprovalResolutionContext = { route: 'system' }
): Promise<ApprovalRequestRecord> {
  const parsed = ApprovalRequestResolveInputSchema.parse(input)
  const adapter = deps.getAdapter()
  const now = new Date().toISOString()
  const current = await getApprovalRequestById(deps, parsed.id)
  if (!current) throw new Error(`Approval request not found: ${parsed.id}`)

  if (current.status !== 'pending') {
    throw new Error(`Approval request ${parsed.id} is already ${current.status} (decided at ${current.decidedAt})`)
  }
  assertResolutionAllowed(current, parsed.decidedBy, context)

  const finalMetadata = resolutionMetadata(current, parsed, context, now)

  // Conditional on still being pending: two concurrent resolve requests must not both record a
  // decision, or both would go on to wake the requesting agent.
  let changed: number
  if (current.requestType === RETENTION_ATTESTATION_REQUEST && parsed.status === 'approved') {
    await approveSharedRetention(adapter, parsed, context)
    changed = 1
  } else if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const result = await pool.query(
      `
      UPDATE approvals
      SET status = $1, decided_at = $2, decided_by = $3, metadata_json = $4
      WHERE id = $5 AND status = 'pending'
      `,
      [parsed.status, now, parsed.decidedBy, JSON.stringify(finalMetadata), parsed.id]
    )
    changed = result.rowCount || 0
  } else {
    const db = adapter.requireSqlite()
    changed = db.prepare(
      `
      UPDATE approvals
      SET status = ?, decided_at = ?, decided_by = ?, metadata_json = ?
      WHERE id = ? AND status = 'pending'
      `
    ).run(parsed.status, now, parsed.decidedBy, JSON.stringify(finalMetadata), parsed.id).changes
  }
  if (changed === 0) {
    const winner = await getApprovalRequestById(deps, parsed.id)
    throw new Error(`Approval request ${parsed.id} is already ${winner?.status} (decided at ${winner?.decidedAt})`)
  }

  // Check if agent has more pending approvals
  const pending = await listPendingApprovals(deps, current.workspaceId, current.agentId)
  if (pending.length === 0) {
    const agent = await deps.getAgentInstanceByIdAsync(current.agentId)
    if (agent && agent.metadata?.activityState === 'waiting_for_human') {
      const metadata = {
        ...agent.metadata,
        activityState: 'active',
        waitingForHumanReason: null,
        waitingForHumanApprovalId: null,
        activityUpdatedAt: now
      }

      await deps.updateAgentInstanceAsync({
        agentId: agent.id,
        metadata
      })
    }
  }

  return (await getApprovalRequestById(deps, parsed.id))!
}

export async function expireAllStaleApprovals(deps: ApprovalsDeps): Promise<number> {
  const adapter = deps.getAdapter()
  const now = new Date().toISOString()
  let expiredCount = 0

  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const result = await pool.query<{ id: string; workspace_id: string; agent_id: string }>(
      `
      UPDATE approvals
      SET status = 'expired', decided_at = $1
      WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < $1
      RETURNING id, workspace_id AS "workspaceId", agent_id AS "agentId"
      `,
      [now]
    )
    expiredCount = result.rowCount || 0
    for (const row of result.rows) {
      const wsId = (row as any).workspaceId || (row as any).workspace_id
      const agId = (row as any).agentId || (row as any).agent_id
      await ensureAgentActiveAfterApprovalResolution(deps, wsId, agId)
    }
  } else {
    const db = adapter.requireSqlite()
    const expired = db.prepare(
      `
      UPDATE approvals
      SET status = 'expired', decided_at = ?
      WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?
      RETURNING id, workspace_id as workspaceId, agent_id as agentId
      `
    ).all(now, now) as Array<{ id: string; workspaceId: string; agentId: string }>
    expiredCount = expired.length
    for (const row of expired) {
      const wsId = (row as any).workspaceId || (row as any).workspace_id
      const agId = (row as any).agentId || (row as any).agent_id
      await ensureAgentActiveAfterApprovalResolution(deps, wsId, agId)
    }
  }

  return expiredCount
}

export async function ensureAgentActiveAfterApprovalResolution(deps: ApprovalsDeps, workspaceId: string, agentId: string): Promise<void> {
  const pending = await listPendingApprovals(deps, workspaceId, agentId)
  if (pending.length === 0) {
    const agent = await deps.getAgentInstanceByIdAsync(agentId)
    if (agent && agent.metadata?.activityState === 'waiting_for_human') {
      const now = new Date().toISOString()
      const metadata = {
        ...agent.metadata,
        activityState: 'active',
        waitingForHumanReason: null,
        waitingForHumanApprovalId: null,
        activityUpdatedAt: now
      }
      await deps.updateAgentInstanceAsync({
        agentId: agent.id,
        metadata
      })
    }
  }
}

export async function listPendingApprovals(deps: ApprovalsDeps, workspaceId: string, agentId?: string): Promise<ApprovalRequestRecord[]> {
  const adapter = deps.getAdapter()
  let query = 'SELECT * FROM approvals WHERE workspace_id = $1 AND status = $2'
  const params: any[] = [workspaceId, 'pending']
  if (agentId) {
    query += ' AND agent_id = $3'
    params.push(agentId)
  }
  query += ' ORDER BY created_at ASC'

  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const res = await pool.query(query, params)
    return res.rows.map(row => mapApprovalRow(row))
  } else {
    const db = adapter.requireSqlite()
    const rows = db.prepare(query.replace(/\$\d/g, '?')).all(...params)
    return rows.map(row => mapApprovalRow(row))
  }
}

async function toOperatorActionRecord(deps: ApprovalsDeps, approval: ApprovalRequestRecord): Promise<OperatorActionRecord> {
  const workspace = await deps.getWorkspaceByIdAsync(approval.workspaceId)
  const agent = await deps.getAgentInstanceByIdAsync(approval.agentId)
  const notification = (approval.metadata?.operatorNotification || {}) as Record<string, any>
  return {
    id: approval.id,
    approvalId: approval.id,
    kind: approval.requestType,
    workspaceId: approval.workspaceId,
    workspaceTitle: workspace?.title || workspace?.id || approval.workspaceId,
    agentId: approval.agentId,
    agentDisplayName: agent?.displayName || agent?.id || approval.agentId,
    taskTitle: (approval.metadata?.taskTitle as string | undefined) || approval.description,
    description: approval.description,
    reason: (approval.metadata?.reason as string | undefined) || approval.description,
    safeActions: ['approve', 'deny', 'open_codorq'],
    ageMs: Math.max(0, Date.now() - new Date(approval.createdAt).getTime()),
    notification: {
      status: notification.status || 'pending',
      channel: notification.channel || 'ui',
      pushAfter: notification.pushAfter
    }
  }
}

async function listAllPendingApprovals(deps: ApprovalsDeps, workspaceId?: string): Promise<ApprovalRequestRecord[]> {
  const adapter = deps.getAdapter()
  let query = 'SELECT * FROM approvals WHERE status = $1'
  const params: any[] = ['pending']
  if (workspaceId) {
    query += ' AND workspace_id = $2'
    params.push(workspaceId)
  }
  query += ' ORDER BY created_at ASC'

  let rows: any[]
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const res = await pool.query(query, params)
    rows = res.rows
  } else {
    const db = adapter.requireSqlite()
    rows = db.prepare(query.replace(/\$\d/g, '?')).all(...params)
  }
  return rows.map(row => mapApprovalRow(row))
}

export async function listPendingOperatorActions(deps: ApprovalsDeps, workspaceId?: string): Promise<OperatorActionRecord[]> {
  const approvals = await listAllPendingApprovals(deps, workspaceId)
  const actions: OperatorActionRecord[] = []
  for (const approval of approvals) {
    actions.push(await toOperatorActionRecord(deps, approval))
  }
  return actions
}

// The send is awaited, and the approval can be resolved (and its wake journal advanced) meanwhile,
// so the outcome is merged into the row as it is now instead of writing back the snapshot read
// before the send. A resolved approval keeps the notification status its resolution recorded.
async function recordOperatorNotificationOutcome(deps: ApprovalsDeps, id: string, outcome: Record<string, unknown>): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    let unchanged = true
    const written = await updateApprovalMetadataIfUnchanged(deps, id, (approval) => {
      unchanged = false
      const current = (approval.metadata?.operatorNotification || {}) as Record<string, unknown>
      const merged = approval.status === 'pending'
        ? { ...current, ...outcome }
        : { ...current, ...outcome, status: current.status, resolvedStatus: current.resolvedStatus, resolvedAt: current.resolvedAt }
      if (JSON.stringify(merged) === JSON.stringify(current)) {
        unchanged = true
        return undefined
      }
      return { ...approval.metadata, operatorNotification: merged }
    })
    if (written || unchanged) return
  }
  throw new Error(`approval ${id} metadata kept changing; notification outcome not recorded`)
}

export async function processPendingOperatorNotifications(deps: ApprovalsDeps, input: {
  enabled: boolean
  delayMs: number
  cooldownMs: number
  channel?: string
  now?: Date
  send: (action: OperatorActionRecord) => Promise<{ ok: boolean; error?: string }>
}): Promise<{ sent: number; failed: number; suppressed: number }> {
  const now = input.now || new Date()
  const nowMs = now.getTime()
  let sent = 0
  let failed = 0
  let suppressed = 0

  const approvals = await listAllPendingApprovals(deps)

  for (const approval of approvals) {
    const meta = approval.metadata || {}
    const notification = (meta.operatorNotification || {}) as Record<string, any>

    if (notification.status === 'sent') {
      continue
    }

    const delayMs = typeof notification.delayMs === 'number' ? notification.delayMs : input.delayMs
    const createdMs = new Date(approval.createdAt).getTime()
    if (nowMs - createdMs < delayMs) {
      suppressed++
      continue
    }

    if (notification.lastAttemptedAt) {
      const lastMs = new Date(notification.lastAttemptedAt).getTime()
      if (nowMs - lastMs < input.cooldownMs) {
        suppressed++
        continue
      }
    }

    if (!input.enabled) {
      suppressed++
      continue
    }

    const actionRecord = await toOperatorActionRecord(deps, approval)

    try {
      const res = await input.send(actionRecord)
      const updatedNotification = {
        ...notification,
        status: res.ok ? 'sent' : 'failed',
        channel: input.channel || 'slack',
        sentAt: res.ok ? now.toISOString() : undefined,
        lastAttemptedAt: now.toISOString(),
        error: res.ok ? undefined : res.error
      }
      await recordOperatorNotificationOutcome(deps, approval.id, updatedNotification)

      if (res.ok) {
        sent++
      } else {
        failed++
      }
    } catch (err) {
      const updatedNotification = {
        ...notification,
        status: 'failed',
        lastAttemptedAt: now.toISOString(),
        error: err instanceof Error ? err.message : String(err)
      }
      await recordOperatorNotificationOutcome(deps, approval.id, updatedNotification)
      failed++
    }
  }

  return { sent, failed, suppressed }
}

// Delivery state of the wake that tells the requesting agent its approval was decided. It lives on
// the approval row so a retry survives a runtime restart and every process sees the same state.
export interface ApprovalAgentWake {
  state: 'pending' | 'delivering' | 'sending' | 'delivered' | 'failed'
  requestedAt: string
  attempts: number
  claimToken?: string
  sendingAt?: string
  lastAttemptAt?: string
  lastReason?: string
  deliveredAt?: string
  failedAt?: string
}

export function readApprovalAgentWake(approval: ApprovalRequestRecord): ApprovalAgentWake | undefined {
  const value = approval.metadata?.agentWake
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const wake = value as ApprovalAgentWake
  return typeof wake.state === 'string' && typeof wake.requestedAt === 'string' ? wake : undefined
}

// Decided approvals whose decision wake is not settled yet, oldest first, whatever their age: a
// runtime that was down longer than any window must still find them to deliver or settle them.
export async function listApprovalsWithUnsettledWake(deps: ApprovalsDeps, workspaceId: string, limit = 200): Promise<ApprovalRequestRecord[]> {
  const adapter = deps.getAdapter()
  const states = ['pending', 'delivering', 'sending']
  if (adapter.engine === 'postgres') {
    const res = await adapter.requirePostgres().query(
      `SELECT * FROM approvals WHERE workspace_id = $1 AND status IN ('approved', 'denied')
       AND (metadata_json::jsonb #>> '{agentWake,state}') = ANY($2::text[]) ORDER BY decided_at ASC LIMIT $3`,
      [workspaceId, states, limit]
    )
    return res.rows.map(row => mapApprovalRow(row))
  }
  const rows = adapter.requireSqlite().prepare(
    `SELECT * FROM approvals WHERE workspace_id = ? AND status IN ('approved', 'denied')
     AND json_valid(metadata_json) AND json_extract(metadata_json, '$.agentWake.state') IN (?, ?, ?) ORDER BY decided_at ASC LIMIT ?`
  ).all(workspaceId, ...states, limit)
  return rows.map(row => mapApprovalRow(row))
}

// Compare-and-set on the stored metadata text: the write lands only if nobody changed the row since
// it was read, so the immediate attempt and a scheduler retry in another process cannot both claim
// the same wake. `mutate` returning undefined leaves the row untouched.
export async function updateApprovalMetadataIfUnchanged(
  deps: ApprovalsDeps,
  id: string,
  mutate: (approval: ApprovalRequestRecord) => Record<string, unknown> | undefined
): Promise<ApprovalRequestRecord | null> {
  const adapter = deps.getAdapter()
  const row = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0]
    : adapter.requireSqlite().prepare('SELECT * FROM approvals WHERE id = ?').get(id) as any
  if (!row) return null
  const approval = mapApprovalRow(row)
  const next = mutate(approval)
  if (!next) return null
  const expectedJson: string | null = row.metadata_json ?? null
  const nextJson = JSON.stringify(next)
  const changed = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query(
        'UPDATE approvals SET metadata_json = $1 WHERE id = $2 AND metadata_json IS NOT DISTINCT FROM $3',
        [nextJson, id, expectedJson]
      )).rowCount || 0
    : adapter.requireSqlite().prepare(
        'UPDATE approvals SET metadata_json = ? WHERE id = ? AND metadata_json IS ?'
      ).run(nextJson, id, expectedJson).changes
  return changed > 0 ? { ...approval, metadata: next } : null
}

export async function updateApprovalMetadata(deps: ApprovalsDeps, id: string, metadata: Record<string, unknown>): Promise<void> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    await pool.query(
      `
      UPDATE approvals
      SET metadata_json = $1
      WHERE id = $2
      `,
      [JSON.stringify(metadata), id]
    )
  } else {
    const db = adapter.requireSqlite()
    db.prepare(
      `
      UPDATE approvals
      SET metadata_json = ?
      WHERE id = ?
      `
    ).run(JSON.stringify(metadata), id)
  }
}
