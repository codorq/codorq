import { hostname } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { AllowedAgentSchema } from '../agents.js'
import type { StorageAdapter } from '../db/adapter.js'
import { appendDailyMemoryEntry } from '../memory/files.js'
import { parseJsonObject, readStringValue } from './metadata-utils.js'
import { ContextUsageSchema } from './context-measurement.js'
import type { RuntimeSessionRecord } from './terminal-binding-types.js'

export interface SessionRow {
  id: string
  agent: string
  projectPath: string | null
  title: string | null
  createdAt: string
  updatedAt: string
  metadataJson: string | null
}

export const SessionInputSchema = z.object({
  id: z.string().min(1),
  agent: AllowedAgentSchema,
  projectPath: z.string().optional(),
  title: z.string().optional(),
  sensitivity: z.enum(['public', 'private', 'confidential']).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  metadata: z.record(z.unknown()).optional()
})

export const RuntimeSessionStartInputSchema = z.object({
  sessionId: z.string().min(1).optional(),
  nativeSessionId: z.string().min(1).optional(),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  hostId: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
  processStartTime: z.string().datetime().optional(),
  projectPath: z.string().optional(),
  title: z.string().optional(),
  backend: z.string().min(1).optional(),
  tmuxSessionName: z.string().min(1).optional(),
  primaryWindowIndex: z.number().int().nonnegative().optional(),
  primaryPaneId: z.string().min(1).optional(),
  metadata: z.record(z.unknown()).optional()
})

export const RuntimeSessionHeartbeatInputSchema = z.object({
  sessionId: z.string().min(1),
  agentId: z.string().min(1),
  pid: z.number().int().positive().optional(),
  contextUsage: ContextUsageSchema.optional()
})

export const CheckpointInputSchema = z.object({
  workspaceId: z.string().min(1),
  trigger: z.enum(['session_end', 'pre_compact', 'stale_recovery', 'manual_clear', 'context_overflow', 'operator']),
  recentChanges: z.array(z.string()).optional(),
  openBlockers: z.array(z.string()).optional(),
  handoffs: z.array(z.string()).optional(),
  nextSteps: z.array(z.string()).optional(),
  staleRecoveryNote: z.string().optional(),
  actorAgentId: z.string().min(1).optional(),
  // Slice 6 structured checkpoint contract (all optional, back-compat with the free-form
  // digest above). When actorAgentId resolves to a real agent, these are persisted
  // per-agent so post-compact SessionStart re-injection is deterministic, not prose.
  activeTaskId: z.string().optional(),
  status: z.string().optional(),
  touchedFiles: z.array(z.string()).optional(),
  openQuestions: z.array(z.string()).optional()
})

export const LifecycleCaptureInputSchema = z.object({
  workspaceId: z.string().optional(),
  agentId: z.string().optional(),
  family: AllowedAgentSchema.optional(),
  sessionId: z.string().optional(),
  projectPath: z.string().optional(),
  trigger: z.enum(['session_end', 'pre_compact', 'stale_recovery', 'manual_clear', 'context_overflow', 'operator']),
  note: z.string().optional(),
  tags: z.array(z.string()).optional(),
  autoDigest: z.boolean().optional(),
  hoursBack: z.number().optional(),
  sensitivity: z.enum(['public', 'private', 'confidential']).optional(),
  importance: z.number().int().min(0).max(3).optional(),
  taskId: z.string().optional(),
  taskTitle: z.string().optional(),
  taskStatus: z.string().optional(),
  summaryTaskId: z.string().optional()
})

export interface LastActivityDigest {
  recentChanges: string[]
  openBlockers: string[]
  handoffs: string[]
  nextSteps: string[]
  staleRecoveryNote?: string
  updatedAt: string
}

export interface SessionRecordsDeps {
  adapter: StorageAdapter
  namespace: string
  dataDir?: string
  memoryDir?: string
  runtimeLogger?: {
    error(scope: string, event: string, metadata?: Record<string, unknown>): void
  }
  invalidateCaches(workspaceId?: string): void
  logEvent(event: {
    action: string
    entity: string
    entityId?: string
    actorAgent?: string
    actorAgentId?: string
    projectPath?: string
    sessionId?: string
    metadata?: Record<string, unknown>
  }): void
  createMemoryCandidate(input: unknown): Promise<{ id: string }>
}

export function toSessionRecord(row: SessionRow): RuntimeSessionRecord {
  const metadata = parseJsonObject(row.metadataJson) || {}
  return {
    sessionId: row.id,
    agentId: row.agent,
    workspaceId: (metadata.workspaceId as string) || '',
    hostId: (metadata.hostId as string) || hostname(),
    pid: typeof metadata.pid === 'number' ? metadata.pid : undefined,
    status: (metadata.status as any) || 'active',
    startedAt: row.createdAt,
    lastHeartbeatAt: row.updatedAt,
    updatedAt: row.updatedAt,
    projectPath: row.projectPath || undefined,
    title: row.title || undefined,
    backend: typeof metadata.backend === 'string' ? metadata.backend : undefined,
    model: typeof metadata.model === 'string' ? metadata.model : undefined,
    effortLevel: typeof metadata.effortLevel === 'string' ? metadata.effortLevel : undefined,
    effort: typeof metadata.effort === 'string' ? metadata.effort : undefined,
    tmuxSessionName: typeof metadata.tmuxSessionName === 'string' ? metadata.tmuxSessionName : undefined,
    primaryWindowIndex:
      typeof metadata.primaryWindowIndex === 'number' ? metadata.primaryWindowIndex : undefined,
    primaryPaneId: typeof metadata.primaryPaneId === 'string' ? metadata.primaryPaneId : undefined,
    lastVerifiedAt: typeof metadata.lastVerifiedAt === 'string' ? metadata.lastVerifiedAt : undefined
  }
}

export function sessionControllerFieldsFromMetadataJson(input: string | null): {
  backend?: string
  nativeSessionId?: string
  providerProcessSessionId?: string
  tmuxSessionName?: string
  primaryWindowIndex?: number
  primaryPaneId?: string
  lastVerifiedAt?: string
} {
  const metadata = parseJsonObject(input) || {}
  const out: {
    backend?: string
    nativeSessionId?: string
    providerProcessSessionId?: string
    tmuxSessionName?: string
    primaryWindowIndex?: number
    primaryPaneId?: string
    lastVerifiedAt?: string
  } = {}
  if (typeof metadata.backend === 'string') out.backend = metadata.backend
  if (typeof metadata.nativeSessionId === 'string' && metadata.nativeSessionId.trim()) out.nativeSessionId = metadata.nativeSessionId
  if (typeof metadata.providerProcessSessionId === 'string' && metadata.providerProcessSessionId.trim()) out.providerProcessSessionId = metadata.providerProcessSessionId
  if (typeof metadata.tmuxSessionName === 'string') out.tmuxSessionName = metadata.tmuxSessionName
  if (typeof metadata.primaryWindowIndex === 'number') out.primaryWindowIndex = metadata.primaryWindowIndex
  if (typeof metadata.primaryPaneId === 'string') out.primaryPaneId = metadata.primaryPaneId
  if (typeof metadata.lastVerifiedAt === 'string') out.lastVerifiedAt = metadata.lastVerifiedAt
  return out
}

export function buildSessionControllerMetadata(
  parsed: {
    backend?: string
    nativeSessionId?: string
    providerProcessSessionId?: string
    tmuxSessionName?: string
    primaryWindowIndex?: number
    primaryPaneId?: string
  },
  existing: RuntimeSessionRecord | null
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const backend = parsed.backend ?? existing?.backend
  if (backend !== undefined) out.backend = backend
  const nativeSessionId = parsed.nativeSessionId ?? existing?.nativeSessionId
  if (nativeSessionId !== undefined) out.nativeSessionId = nativeSessionId
  const tmuxSessionName = parsed.tmuxSessionName ?? existing?.tmuxSessionName
  if (tmuxSessionName !== undefined) out.tmuxSessionName = tmuxSessionName
  const primaryWindowIndex = parsed.primaryWindowIndex ?? existing?.primaryWindowIndex
  if (primaryWindowIndex !== undefined) out.primaryWindowIndex = primaryWindowIndex
  const primaryPaneId = parsed.primaryPaneId ?? existing?.primaryPaneId
  if (primaryPaneId !== undefined) out.primaryPaneId = primaryPaneId
  if (Object.keys(out).length > 0) {
    out.lastVerifiedAt = new Date().toISOString()
  }
  return out
}

export async function captureCheckpointDigest(
  deps: SessionRecordsDeps,
  input: unknown
): Promise<LastActivityDigest> {
  const parsed = CheckpointInputSchema.parse(input)
  const now = new Date().toISOString()

  // An ABSENT field preserves whatever is stored; an explicitly supplied one (including an
  // empty array, which means "there is nothing") replaces it. Previously every field was
  // coalesced with `|| []` and written unconditionally, so a checkpoint that supplied only a
  // recovery note blanked all four arrays. That is not a per-agent loss: last_activity_digest
  // is keyed on workspace_id alone, so the pre-clear auto-capture in
  // scripts/session-start-summary.mjs — which passes only --recovery-note — destroyed the
  // WHOLE workspace's digest, including entries other agents had written (task 4e2e4c1e).
  // The per-agent checkpoint was never at risk: service.ts guards that write behind
  // hasStructuredCheckpointFields precisely so an empty capture cannot overwrite it.
  //
  // The merge is resolved BY THE DATABASE, in the same statement as the write, rather than by
  // reading the row into JS and merging there. On a row keyed by workspace_id alone — the very
  // sharing property this task uncovered — a read-then-write would let two agents checkpointing
  // one workspace interleave and silently drop the earlier merge (finding 4f4f04f0). A NULL
  // parameter means "not supplied": COALESCE keeps the stored column on conflict, and falls back
  // to an empty array when the row is being inserted for the first time. An empty array arrives
  // as the string '[]', which is not NULL, so "there is nothing" still overwrites.
  const jsonOrNull = (value: string[] | undefined): string | null =>
    value === undefined ? null : JSON.stringify(value)
  const params = {
    workspaceId: parsed.workspaceId,
    recentChangesJson: jsonOrNull(parsed.recentChanges),
    openBlockersJson: jsonOrNull(parsed.openBlockers),
    handoffsJson: jsonOrNull(parsed.handoffs),
    nextStepsJson: jsonOrNull(parsed.nextSteps),
    staleRecoveryNote: parsed.staleRecoveryNote ?? null,
    updatedAt: now
  }

  if (deps.adapter.engine === 'sqlite') {
    deps.adapter.requireSqlite().prepare(`
      INSERT INTO last_activity_digest (
        workspace_id, recent_changes_json, open_blockers_json, handoffs_json, next_steps_json, stale_recovery_note, updated_at
      ) VALUES (
        @workspaceId,
        COALESCE(@recentChangesJson, '[]'),
        COALESCE(@openBlockersJson, '[]'),
        COALESCE(@handoffsJson, '[]'),
        COALESCE(@nextStepsJson, '[]'),
        @staleRecoveryNote,
        @updatedAt
      )
      ON CONFLICT(workspace_id) DO UPDATE SET
        recent_changes_json = COALESCE(@recentChangesJson, last_activity_digest.recent_changes_json),
        open_blockers_json = COALESCE(@openBlockersJson, last_activity_digest.open_blockers_json),
        handoffs_json = COALESCE(@handoffsJson, last_activity_digest.handoffs_json),
        next_steps_json = COALESCE(@nextStepsJson, last_activity_digest.next_steps_json),
        stale_recovery_note = COALESCE(@staleRecoveryNote, last_activity_digest.stale_recovery_note),
        updated_at = @updatedAt
    `).run(params)
  } else {
    const pool = deps.adapter.requirePostgres()
    await pool.query(`
      INSERT INTO last_activity_digest (
        workspace_id, recent_changes_json, open_blockers_json, handoffs_json, next_steps_json, stale_recovery_note, updated_at
      ) VALUES ($1, COALESCE($2, '[]'), COALESCE($3, '[]'), COALESCE($4, '[]'), COALESCE($5, '[]'), $6, $7)
      ON CONFLICT(workspace_id) DO UPDATE SET
        recent_changes_json = COALESCE($2, last_activity_digest.recent_changes_json),
        open_blockers_json = COALESCE($3, last_activity_digest.open_blockers_json),
        handoffs_json = COALESCE($4, last_activity_digest.handoffs_json),
        next_steps_json = COALESCE($5, last_activity_digest.next_steps_json),
        stale_recovery_note = COALESCE($6, last_activity_digest.stale_recovery_note),
        updated_at = $7
    `, [
      params.workspaceId,
      params.recentChangesJson,
      params.openBlockersJson,
      params.handoffsJson,
      params.nextStepsJson,
      params.staleRecoveryNote,
      params.updatedAt
    ])
  }

  // Read back rather than returning a locally-merged guess: the database owns the merge now, so
  // this is the only way the returned digest reflects what is actually stored.
  const digest: LastActivityDigest = (await getLastActivityDigestRecord(deps, parsed.workspaceId)) ?? {
    recentChanges: parsed.recentChanges ?? [],
    openBlockers: parsed.openBlockers ?? [],
    handoffs: parsed.handoffs ?? [],
    nextSteps: parsed.nextSteps ?? [],
    staleRecoveryNote: parsed.staleRecoveryNote,
    updatedAt: now
  }

  deps.invalidateCaches(parsed.workspaceId)
  deps.logEvent({
    action: 'write',
    entity: 'checkpoint',
    entityId: parsed.workspaceId,
    actorAgentId: parsed.actorAgentId,
    metadata: { trigger: parsed.trigger }
  })

  return digest
}

export async function runLifecycleCapture(
  deps: SessionRecordsDeps,
  input: unknown
): Promise<{ digest?: LastActivityDigest; notePath?: string; candidateId: string }> {
  const parsed = LifecycleCaptureInputSchema.parse(input)
  let digest: LastActivityDigest | undefined
  let notePath: string | undefined

  if (parsed.workspaceId) {
    let recentChanges: string[] | undefined
    let openBlockers: string[] | undefined
    let handoffs: string[] | undefined
    let nextSteps: string[] | undefined

    if (parsed.autoDigest) {
      const auto = await buildSessionDigest(deps, {
        workspaceId: parsed.workspaceId,
        agentId: parsed.agentId,
        hoursBack: parsed.hoursBack
      })
      recentChanges = auto.recentChanges
      openBlockers = auto.openBlockers
      handoffs = auto.handoffs
      nextSteps = auto.nextSteps
    }

    digest = await captureCheckpointDigest(deps, {
      workspaceId: parsed.workspaceId,
      trigger: parsed.trigger,
      recentChanges,
      openBlockers,
      handoffs,
      nextSteps,
      actorAgentId: parsed.agentId
    })
  }

  const taskTags: string[] = []
  if (parsed.taskId) taskTags.push(`taskId:${parsed.taskId}`)
  if (parsed.summaryTaskId && parsed.summaryTaskId !== parsed.taskId) taskTags.push(`summaryTaskId:${parsed.summaryTaskId}`)
  if (parsed.taskStatus) taskTags.push(`taskStatus:${parsed.taskStatus}`)

  if (parsed.note) {
    const memoryDir = deps.memoryDir || (deps.dataDir ? join(deps.dataDir, 'memory') : undefined)
    if (!memoryDir) {
      deps.runtimeLogger?.error('memory-service', 'lifecycle-capture-no-memory-dir', { trigger: parsed.trigger })
    } else {
      const result = appendDailyMemoryEntry(memoryDir, {
        note: parsed.note,
        scope: 'session',
        agent: parsed.family,
        sessionId: parsed.sessionId,
        projectPath: parsed.projectPath,
        tags: [...(parsed.tags || []), 'auto', parsed.trigger, ...taskTags],
        sensitivity: parsed.sensitivity,
        importance: parsed.importance,
        topic: parsed.taskTitle,
        sourceRef: parsed.taskId ? { kind: 'task', id: parsed.taskId } : undefined
      })
      notePath = result.path
    }
  }

  const candidateSummary = parsed.note || `Lifecycle capture: ${parsed.trigger}${parsed.workspaceId ? ` for ${parsed.workspaceId}` : ''}`
  const candidateMetadata: Record<string, unknown> = {
    trigger: parsed.trigger,
    digest: digest ? true : false,
    notePath: notePath || null
  }
  if (digest) {
    candidateMetadata.recentChanges = digest.recentChanges
    candidateMetadata.openBlockers = digest.openBlockers
    candidateMetadata.handoffs = digest.handoffs
    candidateMetadata.nextSteps = digest.nextSteps
    if (digest.staleRecoveryNote) candidateMetadata.staleRecoveryNote = digest.staleRecoveryNote
  }
  if (parsed.taskId) candidateMetadata.taskId = parsed.taskId
  if (parsed.taskTitle) candidateMetadata.taskTitle = parsed.taskTitle
  if (parsed.taskStatus) candidateMetadata.taskStatus = parsed.taskStatus
  if (parsed.summaryTaskId) candidateMetadata.summaryTaskId = parsed.summaryTaskId
  const candidate = await deps.createMemoryCandidate({
    source: parsed.trigger,
    sourceSessionId: parsed.sessionId,
    agentFamily: parsed.family,
    agentId: parsed.agentId,
    workspaceId: parsed.workspaceId,
    scope: 'session',
    candidateType: 'checkpoint',
    summary: candidateSummary,
    metadata: candidateMetadata
  })

  return { digest, notePath, candidateId: candidate.id }
}

export async function buildSessionDigest(
  deps: SessionRecordsDeps,
  input: {
    workspaceId: string
    agentId?: string
    hoursBack?: number
  }
): Promise<{
  recentChanges: string[]
  openBlockers: string[]
  handoffs: string[]
  nextSteps: string[]
}> {
  const workspaceId = input.workspaceId
  const agentId = input.agentId
  const hoursBack = Number.isFinite(input.hoursBack) && (input.hoursBack as number) > 0
    ? (input.hoursBack as number)
    : 4
  const listId = `${deps.namespace}::workspace-${workspaceId}`
  const cutoff = new Date(Date.now() - hoursBack * 60 * 60 * 1000).toISOString()

  let eventRows: DigestEventRow[]
  let openTaskRows: DigestOpenTaskRow[]

  if (deps.adapter.engine === 'sqlite') {
    const sqlite = deps.adapter.requireSqlite()
    eventRows = sqlite.prepare(`
      SELECT te.task_id as taskId, te.event_type as eventType, te.actor_agent as actorAgent,
             te.payload_json as payloadJson, te.created_at as createdAt, t.title as title
      FROM task_events te
      LEFT JOIN tasks t ON t.id = te.task_id
      WHERE te.list_id = ?
        AND te.created_at >= ?
        AND te.event_type IN ('task_updated', 'status_updated', 'task_created')
      ORDER BY te.created_at DESC
      LIMIT 100
    `).all(listId, cutoff) as DigestEventRow[]

    openTaskRows = sqlite.prepare(`
      SELECT id, title, status, metadata_json as metadataJson
      FROM tasks
      WHERE list_id = ?
        AND status IN ('blocked', 'in_progress', 'review_in_progress', 'qa_in_progress',
                       'ready_for_review', 'ready_for_qa', 'changes_required', 'qa_failed')
      ORDER BY updated_at DESC
      LIMIT 100
    `).all(listId) as DigestOpenTaskRow[]
  } else {
    const pool = deps.adapter.requirePostgres()
    const eventResult = await pool.query<DigestEventRow>(`
      SELECT te.task_id as "taskId", te.event_type as "eventType", te.actor_agent as "actorAgent",
             te.payload_json as "payloadJson",
             to_char(te.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
             t.title as "title"
      FROM task_events te
      LEFT JOIN tasks t ON t.id = te.task_id
      WHERE te.list_id = $1
        AND te.created_at >= $2
        AND te.event_type IN ('task_updated', 'status_updated', 'task_created')
      ORDER BY te.created_at DESC
      LIMIT 100
    `, [listId, cutoff])
    eventRows = eventResult.rows

    const openResult = await pool.query<DigestOpenTaskRow>(`
      SELECT id, title, status, metadata_json as "metadataJson"
      FROM tasks
      WHERE list_id = $1
        AND status IN ('blocked', 'in_progress', 'review_in_progress', 'qa_in_progress',
                       'ready_for_review', 'ready_for_qa', 'changes_required', 'qa_failed')
      ORDER BY updated_at DESC
      LIMIT 100
    `, [listId])
    openTaskRows = openResult.rows
  }

  return {
    recentChanges: collectRecentChanges(eventRows),
    openBlockers: collectOpenBlockers(openTaskRows),
    handoffs: collectHandoffs(openTaskRows, agentId),
    nextSteps: collectNextSteps(openTaskRows)
  }
}

export async function getLastActivityDigestRecord(
  deps: SessionRecordsDeps,
  workspaceId: string
): Promise<LastActivityDigest | null> {
  let row: any
  if (deps.adapter.engine === 'sqlite') {
    row = deps.adapter.requireSqlite().prepare(`
      SELECT recent_changes_json, open_blockers_json, handoffs_json, next_steps_json, stale_recovery_note, updated_at
      FROM last_activity_digest
      WHERE workspace_id = ?
    `).get(workspaceId)
  } else {
    const pool = deps.adapter.requirePostgres()
    const result = await pool.query(`
      SELECT recent_changes_json as "recentChangesJson", open_blockers_json as "openBlockersJson",
             handoffs_json as "handoffsJson", next_steps_json as "nextStepsJson",
             stale_recovery_note as "staleRecoveryNote", updated_at as "updatedAt"
      FROM last_activity_digest
      WHERE workspace_id = $1
    `, [workspaceId])
    row = result.rows[0]
    if (row) {
      row = {
        recent_changes_json: row.recentChangesJson,
        open_blockers_json: row.openBlockersJson,
        handoffs_json: row.handoffsJson,
        next_steps_json: row.nextStepsJson,
        stale_recovery_note: row.staleRecoveryNote,
        updated_at: row.updatedAt?.toISOString ? row.updatedAt.toISOString() : row.updatedAt
      }
    }
  }

  if (!row) return null

  return {
    recentChanges: JSON.parse(row.recent_changes_json),
    openBlockers: JSON.parse(row.open_blockers_json),
    handoffs: JSON.parse(row.handoffs_json),
    nextSteps: JSON.parse(row.next_steps_json),
    staleRecoveryNote: row.stale_recovery_note || undefined,
    updatedAt: row.updated_at
  }
}

const MAX_DIGEST_ENTRIES = 12
const MAX_DIGEST_LINE = 200

function truncateDigestLine(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  if (trimmed.length <= MAX_DIGEST_LINE) return trimmed
  return trimmed.slice(0, MAX_DIGEST_LINE - 1) + '…'
}

interface DigestEventRow {
  taskId: string | null
  eventType: string
  actorAgent: string | null
  payloadJson: string | null
  createdAt: string
  title: string | null
}

interface DigestOpenTaskRow {
  id: string
  title: string
  status: string
  metadataJson: string | null
}

function extractStatusTransition(payload: Record<string, unknown> | undefined): { from?: string; to?: string } | null {
  if (!payload) return null
  const direct = typeof payload['from'] === 'string' || typeof payload['to'] === 'string'
    ? { from: readStringValue(payload['from']), to: readStringValue(payload['to']) }
    : null
  if (direct && (direct.from || direct.to)) return direct
  const nested = payload['status']
  if (nested && typeof nested === 'object') {
    const obj = nested as Record<string, unknown>
    const from = readStringValue(obj['from'])
    const to = readStringValue(obj['to'])
    if (from || to) return { from, to }
  }
  return null
}

function collectRecentChanges(events: DigestEventRow[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const event of events) {
    if (!event.taskId) continue
    const payload = parseJsonObject(event.payloadJson)
    const transition = extractStatusTransition(payload)
    let line: string
    if (transition && (transition.from || transition.to)) {
      const from = transition.from ?? '?'
      const to = transition.to ?? '?'
      const actor = event.actorAgent ?? 'unknown'
      const title = event.title ?? '(untitled)'
      line = `[${event.taskId}] ${title}: ${from} -> ${to} by ${actor}`
    } else if (event.eventType === 'task_created') {
      const title = event.title ?? '(untitled)'
      const actor = event.actorAgent ?? 'unknown'
      line = `[${event.taskId}] ${title}: created by ${actor}`
    } else {
      continue
    }
    const truncated = truncateDigestLine(line)
    if (seen.has(truncated)) continue
    seen.add(truncated)
    out.push(truncated)
    if (out.length >= MAX_DIGEST_ENTRIES) break
  }
  return out
}

function collectOpenBlockers(rows: DigestOpenTaskRow[]): string[] {
  const out: string[] = []
  for (const row of rows) {
    if (row.status !== 'blocked') continue
    out.push(truncateDigestLine(`[${row.id}] ${row.title}: blocked`))
    if (out.length >= MAX_DIGEST_ENTRIES) break
  }
  return out
}

function collectHandoffs(rows: DigestOpenTaskRow[], focusAgentId?: string): string[] {
  const activeStatuses = new Set(['in_progress', 'review_in_progress', 'qa_in_progress', 'changes_required', 'qa_failed'])
  const ranked: Array<{ line: string; priority: number }> = []
  const focusPrefix = focusAgentId ? `${focusAgentId}-` : null
  for (const row of rows) {
    if (!activeStatuses.has(row.status)) continue
    const metadata = parseJsonObject(row.metadataJson)
    const assigned = readStringValue(metadata?.assignedAgentId) ?? 'unassigned'
    const line = truncateDigestLine(`[${row.id}] ${row.title} [${row.status}] assigned ${assigned}`)
    const matchesFocus = focusAgentId
      ? assigned === focusAgentId || (focusPrefix !== null && assigned.startsWith(focusPrefix))
      : false
    const priority = matchesFocus ? 0 : 1
    ranked.push({ line, priority })
  }
  ranked.sort((a, b) => a.priority - b.priority)
  return ranked.slice(0, MAX_DIGEST_ENTRIES).map((entry) => entry.line)
}

function collectNextSteps(rows: DigestOpenTaskRow[]): string[] {
  const queueStatuses = new Set(['ready_for_review', 'ready_for_qa', 'changes_required', 'qa_failed'])
  const out: string[] = []
  for (const row of rows) {
    if (!queueStatuses.has(row.status)) continue
    out.push(truncateDigestLine(`[${row.id}] ${row.title} [${row.status}]`))
    if (out.length >= MAX_DIGEST_ENTRIES) break
  }
  return out
}
