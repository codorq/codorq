import type { ConversationAttachmentView } from './conversation-attachments.js'
import { persistConversationAttachments, conversationAttachmentIdsForMessages, removeConversationAttachmentFiles, type ConversationAttachmentDeps } from './conversation-attachments.js'
import type { StorageAdapter } from '../db/adapter.js'
import { redactSensitiveText } from '../security.js'
import {
  applyConversationRetention,
  DEFAULT_CONVERSATION_RETENTION,
  type ConversationMessage,
  type ConversationRetentionPolicy,
  type ConversationRole
} from './conversation-log.js'
import {
  attachLeadAttribution,
  conversationPageInterval,
  type LeadAttribution,
  type LeadCoverage,
  type LeadTransitionPoint
} from './conversation-attribution.js'

export interface ConversationStoreDeps extends ConversationAttachmentDeps {
  getAdapter(): StorageAdapter
}

/**
 * Whether conversation redaction provably ran on a row's content at write time. `'redacted'` is
 * proof; `undefined` means unprovable, which is every row stored before the provenance column
 * existed. Absence is never read as safety (contract gap G8).
 */
export type RedactionState = 'redacted'

export interface StoredConversationMessage {
  attachments?: ConversationAttachmentView[]
  id: number
  workspaceId: string
  /** Stable across backend identity rotation; what per-agent reads, dedupe and retention key on. */
  lineageKey: string
  /** The backend agent instance that produced the message. Provenance only. */
  agentId: string
  displayName?: string
  sessionId?: string
  role: ConversationRole
  content: string
  occurredAt: string
  sourceId: string
  sourceStream?: string
  sourcePosition?: number
  /** Absent when the row predates provenance and its redaction state cannot be proved. */
  redactionState?: RedactionState
  /**
   * Who held lead when this was written, derived on read (contract gap G5). Absent on operator
   * rows, and `unresolvable` where the transition series does not reach that instant.
   */
  leadAttribution?: LeadAttribution
}

export interface ConversationPage {
  /** Oldest-first, so a reader appends at the bottom. */
  messages: StoredConversationMessage[]
  /** Explicit non-prose transcript gaps. Never render these as an ordinary conversation message. */
  truncationMarkers: StoredConversationTruncationMarker[]
  /** State that explains why an otherwise empty or discontinuous transcript looks the way it does. */
  captureHealth: ConversationCaptureHealth
  /** Cursor for the page before this one; absent when the start of retained history is reached. */
  olderCursor?: string
  hasOlder: boolean
  /**
   * Rows withheld because their redaction state cannot be proved. Present so a reader renders a
   * gap instead of a deceptively complete thread: silently dropping them would make a partial
   * transcript look whole, which is the failure this is meant to avoid (contract gaps G4/G8).
   */
  withheld?: {
    reason: 'unprovable_redaction'
    count: number
    /** The span the withheld rows fall in, so the gap can be shown where it belongs. */
    earliestOccurredAt: string
    latestOccurredAt: string
  }
}

// `disabled` and `setting_invalid` never come from stored state: the web API overlays them from the
// operator's global capture setting, so stored rows and capture state stay untouched while it is off.
export type ConversationCaptureStatus = 'not_recording' | 'no_conversation_yet' | 'genuinely_empty' | 'retention_trimmed' | 'truncation' | 'capture_gap' | 'healthy' | 'disabled' | 'setting_invalid'

export interface ConversationCaptureHealth {
  status: ConversationCaptureStatus
  configured: boolean
  lastSuccessfulCaptureAt?: string
  oldestRetainedIsTrueStart: boolean
  hasCaptureGap: boolean
}

interface StoredConversationCaptureState {
  configured: boolean
  lastSuccessfulCaptureAt?: string
  sourceStream?: string
  oldestRetainedIsTrueStart: boolean
  hasCaptureGap: boolean
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true'
}

function mapCaptureState(row: any): StoredConversationCaptureState {
  const capturedAt = row.last_successful_capture_at ?? row.lastSuccessfulCaptureAt
  return {
    configured: asBoolean(row.configured),
    lastSuccessfulCaptureAt: capturedAt instanceof Date ? capturedAt.toISOString() : capturedAt ?? undefined,
    sourceStream: row.source_stream ?? row.sourceStream ?? undefined,
    oldestRetainedIsTrueStart: asBoolean(row.oldest_retained_is_true_start ?? row.oldestRetainedIsTrueStart),
    hasCaptureGap: asBoolean(row.has_capture_gap ?? row.hasCaptureGap)
  }
}

export interface StoredConversationTruncationMarker {
  id: number
  workspaceId: string
  lineageKey: string
  sourceStream: string
  sourcePosition: number
  kind: 'truncation'
}

function mapTruncationMarker(row: any): StoredConversationTruncationMarker {
  return {
    id: Number(row.id),
    workspaceId: row.workspace_id ?? row.workspaceId,
    lineageKey: row.lineage_key ?? row.lineageKey,
    sourceStream: row.source_stream ?? row.sourceStream,
    sourcePosition: Number(row.source_position ?? row.sourcePosition),
    kind: 'truncation'
  }
}

export interface RecordConversationTruncationMarkersInput {
  workspaceId: string
  agentId: string
  displayName?: string
  lineageKey?: string
  sourceStream: string
  sourcePositions: number[]
}

export interface RecordConversationCaptureStateInput {
  workspaceId: string
  agentId: string
  displayName?: string
  lineageKey?: string
  sourceStream: string
  /** A source restart after an already observed different stream is an observable capture gap. */
  restarted: boolean
  retentionPurged: boolean
  windowSkippedPrefix?: boolean
  lastSuccessfulCaptureAt?: string
}

export interface RecordConversationCaptureConfiguredInput {
  workspaceId: string
  agentId: string
  displayName?: string
  lineageKey?: string
}

function mapRow(row: any): StoredConversationMessage {
  return {
    id: Number(row.id),
    workspaceId: row.workspace_id ?? row.workspaceId,
    lineageKey: row.lineage_key ?? row.lineageKey,
    agentId: row.agent_id ?? row.agentId,
    displayName: row.display_name ?? row.displayName ?? undefined,
    sessionId: row.session_id ?? row.sessionId ?? undefined,
    role: (row.role as ConversationRole),
    content: row.content,
    occurredAt: typeof row.occurred_at === 'string'
      ? row.occurred_at
      : (row.occurred_at ?? row.occurredAt) instanceof Date
        ? (row.occurred_at ?? row.occurredAt).toISOString()
        : String(row.occurred_at ?? row.occurredAt),
    sourceId: row.source_id ?? row.sourceId,
    sourceStream: row.source_stream ?? row.sourceStream ?? undefined,
    // BIGINT arrives from pg as a string; the marker anchoring compares it as a number.
    sourcePosition: (row.source_position ?? row.sourcePosition) == null ? undefined : Number(row.source_position ?? row.sourcePosition),
    redactionState: (row.redaction_state ?? row.redactionState) === 'redacted' ? 'redacted' : undefined
  }
}

export interface RecordConversationInput {
  workspaceId: string
  agentId: string
  displayName?: string
  /**
   * The logical agent this transcript belongs to, stable across backend identity rotation. Defaults
   * to the operator callsign, then the backend id - a lone backend id is a lineage of one, which is
   * the best that can be done when no callsign is known.
   */
  lineageKey?: string
  messages: ConversationMessage[]
}

/**
 * Resolves the lineage a row is filed under, in descending order of authority: an explicit key, the
 * lineage this backend id already wrote under, the operator callsign, then the backend id itself.
 *
 * The stored lineage outranks the callsign deliberately. Callers do not always pass a display name -
 * a resumed hook often knows only the backend id - and if an omitted callsign silently changed the
 * lineage, the same transcript would be filed twice and dedupe would stop working on resume.
 */
async function resolveLineageForWrite(
  adapter: StorageAdapter,
  input: { workspaceId: string; lineageKey?: string; displayName?: string; agentId: string }
): Promise<string> {
  const explicit = input.lineageKey?.trim()
  if (explicit) return explicit
  const stored = await findStoredLineage(adapter, input.workspaceId, input.agentId)
  if (stored) return stored
  const callsign = input.displayName?.trim()
  if (callsign) return callsign
  return input.agentId
}

/**
 * Appends messages for one logical agent. The (workspace, lineage, sourceId) uniqueness is what
 * makes a refresh, a reconnect or a resume idempotent: the same transcript entry re-read produces
 * the same source id, so it is ignored rather than duplicated. Keying on the lineage rather than
 * the backend agent id is what makes that hold across an identity rotation, where the same
 * transcript is re-read under a new id and would otherwise be stored a second time.
 */
export async function recordConversationMessagesAsync(
  deps: ConversationStoreDeps,
  input: RecordConversationInput
): Promise<{ inserted: number }> {
  if (input.messages.length === 0) return { inserted: 0 }
  const adapter = deps.getAdapter()
  if (deps.namespace) {
    const workspace = adapter.engine === 'postgres'
      ? (await adapter.requirePostgres().query('SELECT namespace FROM workspaces WHERE id = $1', [input.workspaceId])).rows[0]
      : adapter.requireSqlite().prepare('SELECT namespace FROM workspaces WHERE id = ?').get(input.workspaceId) as { namespace: string } | undefined
    if (!workspace || workspace.namespace !== deps.namespace) throw new Error('Conversation workspace is unavailable in this namespace')
  }
  const now = new Date().toISOString()
  const lineageKey = await resolveLineageForWrite(adapter, input)
  // Unconditional. Conversation redaction used to ride on the general CODORQ_REDACT switch, so a
  // workspace that turned redaction off for other reasons silently stored operator prose - the one
  // place a pasted credential actually shows up - verbatim (contract gap G2). There is no parameter
  // to disable it: an escape hatch would have to be a separate, explicitly named setting, and
  // whether one should exist at all is still open as operator question Q1.
  const messages = input.messages.map((message) => ({
    ...message,
    content: redactSensitiveText(message.content)
  }))
  // Written alongside the content it describes, in the same statement. This is what makes every
  // later rule decidable: without it a verbatim row is byte-shaped exactly like a redacted one and
  // no reader, exporter or migration can tell them apart after the fact (contract gap G8).
  const redactionState: RedactionState = 'redacted'
  let inserted = 0

  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    for (const message of messages) {
      const result = await pool.query(
        `INSERT INTO conversation_messages
           (workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, source_stream, source_position, created_at, lineage_key, redaction_state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (workspace_id, lineage_key, source_id) DO NOTHING`,
        [
          input.workspaceId,
          input.agentId,
          input.displayName ?? null,
          message.sessionId ?? null,
          message.role,
          message.content,
          message.occurredAt,
          message.sourceId,
          message.sourceStream ?? null,
          message.sourcePosition ?? null,
          now,
          lineageKey,
          redactionState
        ]
      )
      inserted += result.rowCount ?? 0
    }
    for (const message of messages) await persistConversationAttachments(deps, { workspaceId: input.workspaceId, lineageKey, sourceId: message.sourceId, content: message.content, imageReferences: message.imageReferences })
    return { inserted }
  }

  const sqlite = adapter.requireSqlite()
  const statement = sqlite.prepare(
    `INSERT OR IGNORE INTO conversation_messages
       (workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, source_stream, source_position, created_at, lineage_key, redaction_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const message of messages) {
    const result = statement.run(
      input.workspaceId,
      input.agentId,
      input.displayName ?? null,
      message.sessionId ?? null,
      message.role,
      message.content,
      message.occurredAt,
      message.sourceId,
      message.sourceStream ?? null,
      message.sourcePosition ?? null,
      now,
      lineageKey,
      redactionState
    )
    inserted += result.changes
  }
  for (const message of messages) await persistConversationAttachments(deps, { workspaceId: input.workspaceId, lineageKey, sourceId: message.sourceId, content: message.content, imageReferences: message.imageReferences })
  return { inserted }
}

/**
 * Records a non-prose gap in a transcript. The unique source stream/position key makes replay and
 * restart safe: capturing the same skipped JSONL record again never creates a second marker.
 */
export async function recordConversationTruncationMarkersAsync(
  deps: ConversationStoreDeps,
  input: RecordConversationTruncationMarkersInput
): Promise<{ inserted: number }> {
  const positions = [...new Set(input.sourcePositions)].filter((position) => Number.isSafeInteger(position) && position >= 0)
  if (positions.length === 0) return { inserted: 0 }
  const adapter = deps.getAdapter()
  const lineageKey = await resolveLineageForWrite(adapter, input)
  const now = new Date().toISOString()
  let inserted = 0
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    for (const position of positions) {
      const result = await pool.query(
        `INSERT INTO conversation_capture_markers
           (workspace_id, lineage_key, agent_id, source_stream, source_position, kind, created_at)
         VALUES ($1, $2, $3, $4, $5, 'truncation', $6)
         ON CONFLICT (workspace_id, lineage_key, source_stream, source_position, kind) DO NOTHING`,
        [input.workspaceId, lineageKey, input.agentId, input.sourceStream, position, now]
      )
      inserted += result.rowCount ?? 0
    }
    return { inserted }
  }
  const statement = adapter.requireSqlite().prepare(
    `INSERT OR IGNORE INTO conversation_capture_markers
       (workspace_id, lineage_key, agent_id, source_stream, source_position, kind, created_at)
     VALUES (?, ?, ?, ?, ?, 'truncation', ?)`
  )
  for (const position of positions) {
    inserted += statement.run(input.workspaceId, lineageKey, input.agentId, input.sourceStream, position, now).changes
  }
  return { inserted }
}

/**
 * Store the outcome of a completed capture pass. This is intentionally written after messages,
 * markers, checkpoint, and retention all succeed: a timestamp here means the operator can trust
 * that the corresponding result is durable. A new source after a restart retains the gap flag;
 * one later clean pass must not make historical discontinuity look continuous.
 */
export async function recordConversationCaptureStateAsync(
  deps: ConversationStoreDeps,
  input: RecordConversationCaptureStateInput
): Promise<void> {
  const adapter = deps.getAdapter()
  const lineageKey = await resolveLineageForWrite(adapter, input)
  const existing = await getCaptureState(adapter, input.workspaceId, lineageKey)
  const now = input.lastSuccessfulCaptureAt ?? new Date().toISOString()
  const hasCaptureGap = Boolean(existing?.hasCaptureGap || (
    input.restarted && existing?.sourceStream && existing.sourceStream !== input.sourceStream
  ))
  const oldestRetainedIsTrueStart = Boolean((existing?.oldestRetainedIsTrueStart ?? true) && !input.retentionPurged && !input.windowSkippedPrefix)
  if (adapter.engine === 'postgres') {
    await adapter.requirePostgres().query(
      `INSERT INTO conversation_capture_states
         (workspace_id, lineage_key, agent_id, configured, last_successful_capture_at, source_stream, oldest_retained_is_true_start, has_capture_gap, updated_at)
       VALUES ($1, $2, $3, TRUE, $4, $5, $6, $7, $8)
       ON CONFLICT (workspace_id, lineage_key) DO UPDATE SET
         agent_id = EXCLUDED.agent_id, configured = TRUE,
         last_successful_capture_at = EXCLUDED.last_successful_capture_at,
         source_stream = EXCLUDED.source_stream,
         oldest_retained_is_true_start = EXCLUDED.oldest_retained_is_true_start,
         has_capture_gap = EXCLUDED.has_capture_gap, updated_at = EXCLUDED.updated_at`,
      [input.workspaceId, lineageKey, input.agentId, now, input.sourceStream, oldestRetainedIsTrueStart, hasCaptureGap, now]
    )
    return
  }
  adapter.requireSqlite().prepare(
    `INSERT INTO conversation_capture_states
       (workspace_id, lineage_key, agent_id, configured, last_successful_capture_at, source_stream, oldest_retained_is_true_start, has_capture_gap, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, lineage_key) DO UPDATE SET
       agent_id = excluded.agent_id, configured = 1,
       last_successful_capture_at = excluded.last_successful_capture_at,
       source_stream = excluded.source_stream,
       oldest_retained_is_true_start = excluded.oldest_retained_is_true_start,
       has_capture_gap = excluded.has_capture_gap, updated_at = excluded.updated_at`
  ).run(input.workspaceId, lineageKey, input.agentId, now, input.sourceStream, Number(oldestRetainedIsTrueStart), Number(hasCaptureGap), now)
}

/** Mark recording as configured before attempting I/O, so an unavailable transcript is not lied
 * about as an agent that has never opted into capture. */
export async function recordConversationCaptureConfiguredAsync(
  deps: ConversationStoreDeps,
  input: RecordConversationCaptureConfiguredInput
): Promise<void> {
  const adapter = deps.getAdapter()
  const lineageKey = await resolveLineageForWrite(adapter, input)
  const now = new Date().toISOString()
  if (adapter.engine === 'postgres') {
    await adapter.requirePostgres().query(
      `INSERT INTO conversation_capture_states
         (workspace_id, lineage_key, agent_id, configured, oldest_retained_is_true_start, has_capture_gap, updated_at)
       VALUES ($1, $2, $3, TRUE, TRUE, FALSE, $4)
       ON CONFLICT (workspace_id, lineage_key) DO UPDATE SET
         agent_id = EXCLUDED.agent_id, configured = TRUE, updated_at = EXCLUDED.updated_at`,
      [input.workspaceId, lineageKey, input.agentId, now]
    )
    return
  }
  adapter.requireSqlite().prepare(
    `INSERT INTO conversation_capture_states
       (workspace_id, lineage_key, agent_id, configured, oldest_retained_is_true_start, has_capture_gap, updated_at)
     VALUES (?, ?, ?, 1, 1, 0, ?)
     ON CONFLICT(workspace_id, lineage_key) DO UPDATE SET
       agent_id = excluded.agent_id, configured = 1, updated_at = excluded.updated_at`
  ).run(input.workspaceId, lineageKey, input.agentId, now)
}

export interface PruneConversationInput {
  workspaceId: string
  agentId: string
  displayName?: string
  lineageKey?: string
  policy?: ConversationRetentionPolicy
  now?: Date
}

/**
 * Enforces both retention limits for one logical agent. Purged rows are deleted outright: this is
 * operational history, and nothing here is promoted into long-term memory.
 */
export async function pruneConversationMessagesAsync(
  deps: ConversationStoreDeps,
  input: PruneConversationInput
): Promise<{ purged: number }> {
  const policy = input.policy ?? DEFAULT_CONVERSATION_RETENTION
  const adapter = deps.getAdapter()
  // Retention is per logical agent, so a rotation must not hand the same conversation a second
  // 500-message budget - or purge only half of it.
  const rows = await selectAllForLineage(adapter, input.workspaceId, await resolveLineageForWrite(adapter, input))
  const { purged } = applyConversationRetention(rows, policy, input.now ?? new Date())
  if (purged.length === 0) return { purged: 0 }
  const ids = purged.map((row) => row.id)
  const attachmentIds = await conversationAttachmentIdsForMessages(adapter, ids)
  const lineageKey = await resolveLineageForWrite(adapter, input)

  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    await pool.query('DELETE FROM conversation_messages WHERE id = ANY($1::bigint[])', [ids])
  } else {
    const statement = adapter.requireSqlite().prepare('DELETE FROM conversation_messages WHERE id = ?')
    for (const id of ids) statement.run(id)
  }
  removeConversationAttachmentFiles(deps, attachmentIds)
  await pruneUnanchoredMarkers(adapter, input.workspaceId, lineageKey)
  await markRetentionBoundary(adapter, input.workspaceId, lineageKey)
  return { purged: ids.length }
}

/** Retention also removes gaps whose same-source neighbours no longer both exist. Keeping one
 * would force the UI to invent a position beside unrelated retained messages. */
async function pruneUnanchoredMarkers(adapter: StorageAdapter, workspaceId: string, lineageKey: string): Promise<void> {
  if (adapter.engine === 'postgres') {
    await adapter.requirePostgres().query(
      `DELETE FROM conversation_capture_markers marker
       WHERE marker.workspace_id = $1 AND marker.lineage_key = $2
       AND marker.source_position < COALESCE((SELECT MIN(retained.source_position) FROM conversation_messages retained
                                             WHERE retained.workspace_id = marker.workspace_id AND retained.lineage_key = marker.lineage_key
                                               AND retained.source_stream = marker.source_stream), marker.source_position)
       AND (NOT EXISTS (SELECT 1 FROM conversation_messages lower_row
                         WHERE lower_row.workspace_id = marker.workspace_id AND lower_row.lineage_key = marker.lineage_key
                           AND lower_row.source_stream = marker.source_stream AND lower_row.source_position < marker.source_position)
              OR NOT EXISTS (SELECT 1 FROM conversation_messages higher_row
                             WHERE higher_row.workspace_id = marker.workspace_id AND higher_row.lineage_key = marker.lineage_key
                               AND higher_row.source_stream = marker.source_stream AND higher_row.source_position > marker.source_position))`,
      [workspaceId, lineageKey]
    )
    return
  }
  adapter.requireSqlite().prepare(
    `DELETE FROM conversation_capture_markers AS marker
     WHERE marker.workspace_id = ? AND marker.lineage_key = ?
       AND marker.source_position < COALESCE((SELECT MIN(retained.source_position) FROM conversation_messages AS retained
                                             WHERE retained.workspace_id = marker.workspace_id AND retained.lineage_key = marker.lineage_key
                                               AND retained.source_stream = marker.source_stream), marker.source_position)
       AND (NOT EXISTS (SELECT 1 FROM conversation_messages AS lower_row
                       WHERE lower_row.workspace_id = marker.workspace_id AND lower_row.lineage_key = marker.lineage_key
                         AND lower_row.source_stream = marker.source_stream AND lower_row.source_position < marker.source_position)
            OR NOT EXISTS (SELECT 1 FROM conversation_messages AS higher_row
                           WHERE higher_row.workspace_id = marker.workspace_id AND higher_row.lineage_key = marker.lineage_key
                             AND higher_row.source_stream = marker.source_stream AND higher_row.source_position > marker.source_position))`
  ).run(workspaceId, lineageKey)
}

async function selectAllForLineage(
  adapter: StorageAdapter,
  workspaceId: string,
  lineageKey: string
): Promise<StoredConversationMessage[]> {
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const result = await pool.query(
      'SELECT * FROM conversation_messages WHERE workspace_id = $1 AND lineage_key = $2',
      [workspaceId, lineageKey]
    )
    return result.rows.map(mapRow)
  }
  const sqlite = adapter.requireSqlite()
  return sqlite
    .prepare('SELECT * FROM conversation_messages WHERE workspace_id = ? AND lineage_key = ?')
    .all(workspaceId, lineageKey)
    .map(mapRow)
}

/**
 * The lineage a backend agent id has already written under, if any. This is what lets a
 * Conversation action opened from an agent row find history written under a previous identity, and
 * it is read from the stored rows rather than the live roster deliberately: the rotated-away id is
 * usually gone from the roster by the time anyone opens the view, but its rows still carry it.
 */
async function findStoredLineage(
  adapter: StorageAdapter,
  workspaceId: string,
  agentId: string
): Promise<string | undefined> {
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const result = await pool.query(
      `SELECT lineage_key FROM (
         SELECT lineage_key, id FROM conversation_messages WHERE workspace_id = $1 AND agent_id = $2
         UNION ALL
         SELECT lineage_key, id FROM conversation_capture_markers WHERE workspace_id = $1 AND agent_id = $2
         UNION ALL
         SELECT lineage_key, 0 AS id FROM conversation_capture_states WHERE workspace_id = $1 AND agent_id = $2
       ) captured ORDER BY id DESC LIMIT 1`,
      [workspaceId, agentId]
    )
    return result.rows[0]?.lineage_key ?? undefined
  }
  const row = adapter
    .requireSqlite()
    .prepare(`SELECT lineage_key FROM (
      SELECT lineage_key, id FROM conversation_messages WHERE workspace_id = ? AND agent_id = ?
      UNION ALL
      SELECT lineage_key, id FROM conversation_capture_markers WHERE workspace_id = ? AND agent_id = ?
      UNION ALL
      SELECT lineage_key, 0 AS id FROM conversation_capture_states WHERE workspace_id = ? AND agent_id = ?
    ) captured ORDER BY id DESC LIMIT 1`)
    .get(workspaceId, agentId, workspaceId, agentId, workspaceId, agentId) as { lineage_key?: string } | undefined
  return row?.lineage_key ?? undefined
}

/**
 * One lineage's capture state, or with no lineage the workspace-wide transcript's: every lineage
 * folded together so that a gap or a retention boundary in any of them stays visible in the whole.
 */
async function getCaptureState(
  adapter: StorageAdapter,
  workspaceId: string,
  lineageKey?: string
): Promise<StoredConversationCaptureState | undefined> {
  const sql = `SELECT * FROM conversation_capture_states WHERE workspace_id = ?${lineageKey ? ' AND lineage_key = ?' : ''}`
  const params = lineageKey ? [workspaceId, lineageKey] : [workspaceId]
  const rows = adapter.engine === 'postgres'
    ? (await (() => {
      let index = 0
      return adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${index += 1}`), params)
    })()).rows
    : adapter.requireSqlite().prepare(sql).all(...params)
  const states = (rows as any[]).map(mapCaptureState)
  if (states.length <= 1) return states[0]
  const captureTimes = states.map((state) => state.lastSuccessfulCaptureAt).filter((at): at is string => Boolean(at)).sort()
  return {
    configured: states.some((state) => state.configured),
    lastSuccessfulCaptureAt: captureTimes.at(-1),
    oldestRetainedIsTrueStart: states.every((state) => state.oldestRetainedIsTrueStart),
    hasCaptureGap: states.some((state) => state.hasCaptureGap)
  }
}

async function currentLeadCaptureState(
  adapter: StorageAdapter,
  workspaceId: string
): Promise<StoredConversationCaptureState | undefined> {
  const [current] = await queryTransitions(adapter, `SELECT new_lead_agent_id, created_at FROM lead_transitions
    WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1`, [workspaceId])
  if (!current?.newLeadAgentId) return undefined
  const lineageKey = await findStoredLineage(adapter, workspaceId, current.newLeadAgentId)
  return lineageKey ? getCaptureState(adapter, workspaceId, lineageKey) : undefined
}

/**
 * Once rows are gone the oldest retained message is no longer the true start. Capture records this
 * itself, but the workspace sweep and operator deletion remove rows without a capture pass, and
 * without this the view would go on calling a trimmed history complete.
 */
async function markRetentionBoundary(adapter: StorageAdapter, workspaceId: string, lineageKey?: string): Promise<void> {
  const sql = `UPDATE conversation_capture_states SET oldest_retained_is_true_start = ? WHERE workspace_id = ?${lineageKey ? ' AND lineage_key = ?' : ''}`
  if (adapter.engine === 'postgres') {
    let index = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${index += 1}`), [false, workspaceId, ...(lineageKey ? [lineageKey] : [])])
    return
  }
  adapter.requireSqlite().prepare(sql).run(0, workspaceId, ...(lineageKey ? [lineageKey] : []))
}

function captureHealthFor(
  state: StoredConversationCaptureState | undefined,
  messageCount: number,
  markerCount: number
): ConversationCaptureHealth {
  if (!state) {
    return { status: 'not_recording', configured: false, oldestRetainedIsTrueStart: true, hasCaptureGap: false }
  }
  const base = {
    configured: state.configured,
    lastSuccessfulCaptureAt: state.lastSuccessfulCaptureAt,
    oldestRetainedIsTrueStart: state.oldestRetainedIsTrueStart,
    hasCaptureGap: state.hasCaptureGap
  }
  if (!state.configured) return { ...base, status: 'not_recording' }
  if (!state.lastSuccessfulCaptureAt) return { ...base, status: 'no_conversation_yet' }
  if (state.hasCaptureGap) return { ...base, status: 'capture_gap' }
  if (markerCount > 0) return { ...base, status: 'truncation' }
  if (!state.oldestRetainedIsTrueStart) return { ...base, status: 'retention_trimmed' }
  if (messageCount === 0) return { ...base, status: 'genuinely_empty' }
  return { ...base, status: 'healthy' }
}

export interface ListConversationInput {
  workspaceId: string
  /**
   * Omit for the workspace-wide transcript. Accepts either a lineage key or any backend agent id
   * that ever wrote under it, so existing per-agent links keep working across a rotation.
   */
  agentId?: string
  /** Case-insensitive substring match over message content. */
  query?: string
  limit?: number
  /**
   * Opaque cursor from a previous page's `olderCursor`, exclusive. Omit to open at the newest
   * message.
   */
  before?: string
  /**
   * `operator-lead` keeps only rows whose lineage was not proven to be a non-lead at the time,
   * applied before the page limit so a page, `hasOlder` and the cursor all describe that stream.
   * Filtering after the limit returned worker-only pages that read as an empty conversation.
   */
  audience?: 'operator-lead'
}

/**
 * Paging keys on (occurred_at, id) because the ordering does, and a row id alone is not a position
 * in that ordering. Insertion order and chronological order genuinely differ here - a resumed
 * backlog and an identity rotation both write older messages after newer ones - and an id-only
 * cursor silently skipped every row whose id was higher than the cursor but whose timestamp was
 * older (finding fdb508f1). The value is opaque so no caller can start doing arithmetic on it.
 */
function encodeConversationCursor(row: { occurredAt: string; id: number }): string {
  return Buffer.from(`${row.occurredAt}|${row.id}`, 'utf8').toString('base64url')
}

function decodeConversationCursor(cursor: string): { occurredAt: string; id: number } | undefined {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const separator = raw.lastIndexOf('|')
    if (separator <= 0) return undefined
    const occurredAt = raw.slice(0, separator)
    const id = Number(raw.slice(separator + 1))
    if (!occurredAt || !Number.isFinite(id)) return undefined
    return { occurredAt, id }
  } catch {
    return undefined
  }
}

const DEFAULT_PAGE_LIMIT = 100
const MAX_PAGE_LIMIT = 500
// Bounds the rows an audience-filtered page scans. A page that hits it returns what it found with
// hasOlder set, so the reader keeps paging instead of being told the conversation is empty.
const AUDIENCE_SCAN_BATCHES = 10

/**
 * Returns one page ending at the newest retained message, or ending just before `before`.
 * Ordering is (occurred_at, id) so two messages written in the same millisecond keep insertion
 * order and never swap between reads.
 */
export async function listConversationMessagesAsync(
  deps: ConversationStoreDeps,
  input: ListConversationInput
): Promise<ConversationPage> {
  const adapter = deps.getAdapter()
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT)
  const conditions: string[] = ['workspace_id = ?']
  const params: unknown[] = [input.workspaceId]
  let lineageKey: string | undefined
  if (input.agentId) {
    conditions.push('lineage_key = ?')
    // The parameter is either a lineage key already or a backend id that wrote under one; an
    // unknown value falls through to itself and simply matches nothing.
    lineageKey = (await findStoredLineage(adapter, input.workspaceId, input.agentId)) ?? input.agentId
    params.push(lineageKey)
  }
  if (input.query) {
    conditions.push('lower(content) LIKE ?')
    params.push(`%${input.query.toLowerCase()}%`)
  }
  // An unreadable cursor pages from the newest message rather than throwing: this is a read-only
  // view, and a stale link should show the transcript, not an error.
  const cursor = input.before ? decodeConversationCursor(input.before) : undefined
  const cursorCondition = '(occurred_at < ? OR (occurred_at = ? AND id < ?))'
  const cursorParams = (at: { occurredAt: string; id: number }) => [at.occurredAt, at.occurredAt, at.id]
  const withheldConditions = cursor ? [...conditions, cursorCondition] : [...conditions]
  const withheldParams = cursor ? [...params, ...cursorParams(cursor)] : [...params]
  // Fail closed. A row whose redaction state cannot be proved is treated as unredacted until proven
  // otherwise, never the reverse, so it is withheld from ordinary reads rather than served on the
  // assumption that redaction probably ran (contract gap G8). This costs the operator something
  // real - history readable yesterday stops being readable - and that is the correct direction for
  // the error, because the alternative hands out credentials pasted while the old flag was off.
  const readableCondition = "redaction_state = 'redacted'"
  const withheldSql = `SELECT COUNT(*) AS n, MIN(occurred_at) AS lo, MAX(occurred_at) AS hi FROM conversation_messages WHERE ${withheldConditions.join(' AND ')} AND redaction_state IS DISTINCT FROM 'redacted'`
  const withheldSqliteSql = `SELECT COUNT(*) AS n, MIN(occurred_at) AS lo, MAX(occurred_at) AS hi FROM conversation_messages WHERE ${withheldConditions.join(' AND ')} AND (redaction_state IS NULL OR redaction_state <> 'redacted')`

  conditions.push(readableCondition)

  // One extra row answers "is there more above" without a second count query.
  const selectNewestBefore = async (from: { occurredAt: string; id: number } | undefined): Promise<StoredConversationMessage[]> => {
    const batchConditions = from ? [...conditions, cursorCondition] : conditions
    const batchParams = [...params, ...(from ? cursorParams(from) : []), limit + 1]
    const sql = `SELECT * FROM conversation_messages WHERE ${batchConditions.join(' AND ')} ORDER BY occurred_at DESC, id DESC LIMIT ?`
    if (adapter.engine === 'postgres') {
      let index = 0
      const result = await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${index += 1}`), batchParams)
      return result.rows.map(mapRow)
    }
    return adapter.requireSqlite().prepare(sql).all(...batchParams as any[]).map(mapRow)
  }

  // Newest first until the reverse below.
  let page: StoredConversationMessage[] = []
  let hasOlder = false
  let scanCursor = cursor
  for (let batch = 0; batch < (input.audience ? AUDIENCE_SCAN_BATCHES : 1); batch += 1) {
    const rows = await selectNewestBefore(scanCursor)
    const scanned = rows.slice(0, limit)
    hasOlder = rows.length > limit
    if (scanned.length > 0) scanCursor = scanned[scanned.length - 1]
    if (input.audience) {
      const coverage = await loadLeadCoverage(adapter, input.workspaceId, scanned)
      page.push(...attachLeadAttribution(scanned, coverage).filter((row) => row.leadAttribution !== 'not-lead'))
    } else {
      page.push(...scanned)
    }
    if (!hasOlder || page.length >= limit) break
  }
  if (page.length > limit) {
    page = page.slice(0, limit)
    hasOlder = true
  }
  if (input.audience && page.length >= limit) scanCursor = page[page.length - 1]

  // The withheld count uses the same filters MINUS the readability condition and the page limit, so
  // it reports the whole matching interval rather than only what this page would have shown.
  let withheldRow: { n: number; lo: string | null; hi: string | null } | undefined
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    let wIndex = 0
    const wResult = await pool.query(withheldSql.replace(/\?/g, () => `$${wIndex += 1}`), withheldParams)
    const r = wResult.rows[0]
    if (r) withheldRow = { n: Number(r.n), lo: r.lo ? new Date(r.lo).toISOString() : null, hi: r.hi ? new Date(r.hi).toISOString() : null }
  } else {
    const r = adapter.requireSqlite().prepare(withheldSqliteSql).get(...withheldParams as any[]) as any
    if (r) withheldRow = { n: Number(r.n), lo: r.lo ?? null, hi: r.hi ?? null }
  }

  const markerConditions = ['workspace_id = ?']
  const markerParams: unknown[] = [input.workspaceId]
  if (lineageKey) {
    markerConditions.push('lineage_key = ?')
    markerParams.push(lineageKey)
  }
  const markerSql = `SELECT * FROM conversation_capture_markers WHERE ${markerConditions.join(' AND ')} ORDER BY source_stream, source_position, id`
  let truncationMarkers: StoredConversationTruncationMarker[]
  if (adapter.engine === 'postgres') {
    let markerIndex = 0
    const result = await adapter.requirePostgres().query(markerSql.replace(/\?/g, () => `$${markerIndex += 1}`), markerParams)
    truncationMarkers = result.rows.map(mapTruncationMarker)
  } else {
    truncationMarkers = adapter.requireSqlite().prepare(markerSql).all(...markerParams as any[]).map(mapTruncationMarker)
  }
  const allMarkers = truncationMarkers
  // A filtered search and a page without both same-source neighbours cannot place a marker
  // honestly. Returning it there would append an unrelated gap to the bottom of the view.
  truncationMarkers = input.query ? [] : truncationMarkers.filter((marker) =>
    page.some((row) => row.sourceStream === marker.sourceStream && typeof row.sourcePosition === 'number' && row.sourcePosition < marker.sourcePosition) &&
    page.some((row) => row.sourceStream === marker.sourceStream && typeof row.sourcePosition === 'number' && row.sourcePosition > marker.sourcePosition)
  )
  // The Operator <-> Lead view reports the current lead's own capture, not the newest capture of
  // any agent: a worker pane captured minutes ago made a never-captured lead look fresh (task
  // fa1eebf3). A lead with no capture state of its own reads as not recording.
  const captureState = input.audience && !lineageKey
    ? await currentLeadCaptureState(adapter, input.workspaceId)
    : await getCaptureState(adapter, input.workspaceId, lineageKey)
  const retainedMessageCount = lineageKey ? (await selectAllForLineage(adapter, input.workspaceId, lineageKey)).length : page.length + (hasOlder ? 1 : 0)
  const messages = page.reverse()
  const coverage = await loadLeadCoverage(adapter, input.workspaceId, messages)
  return {
    messages: attachLeadAttribution(messages, coverage),
    truncationMarkers,
    captureHealth: captureHealthFor(captureState, retainedMessageCount, allMarkers.length),
    olderCursor: hasOlder && scanCursor ? encodeConversationCursor(scanCursor) : undefined,
    hasOlder,
    withheld: withheldRow && withheldRow.n > 0 && withheldRow.lo && withheldRow.hi
      ? {
          reason: 'unprovable_redaction' as const,
          count: withheldRow.n,
          earliestOccurredAt: withheldRow.lo,
          latestOccurredAt: withheldRow.hi
        }
      : undefined
  }
}

/**
 * The rows an export may carry: provably redacted only, with no second redaction pass.
 *
 * G6 justifies skipping a second pass on the grounds that the first one happened, so that reasoning
 * cannot be stretched to cover rows that never had one. Exports therefore exclude unprovable rows
 * unconditionally - a stricter rule than reads, which merely withhold them behind a visible gap.
 */
export function isExportableConversationRow(message: StoredConversationMessage): boolean {
  return message.redactionState === 'redacted'
}

/**
 * How many transitions one page may pull. A page spans at most the retention window, so a real
 * workspace has a handful; the cap exists so a pathological history cannot make a read unbounded.
 * Hitting it marks the series incomplete rather than resolving against a possibly stale holder.
 */
const MAX_COVERING_TRANSITIONS = 500

/**
 * The transitions needed to attribute one page: those inside its interval, plus the last one
 * before it, which is what makes the page's oldest messages resolvable at all.
 *
 * The read reaches into `lead_transitions` directly, which the contract asks for explicitly - the
 * join already exists and was unused for this purpose - and keeps it to two bounded queries beside
 * the page query rather than threading lead-state plumbing through every conversation caller.
 */
async function loadLeadCoverage(
  adapter: StorageAdapter,
  workspaceId: string,
  messages: StoredConversationMessage[]
): Promise<LeadCoverage> {
  const interval = conversationPageInterval(messages)
  if (!interval) return { transitions: [] }

  const inRangeSql = `SELECT new_lead_agent_id, created_at FROM lead_transitions
    WHERE workspace_id = ? AND created_at >= ? AND created_at <= ?
    ORDER BY created_at ASC LIMIT ?`
  const predecessorSql = `SELECT new_lead_agent_id, created_at FROM lead_transitions
    WHERE workspace_id = ? AND created_at < ?
    ORDER BY created_at DESC LIMIT 1`

  const inRange = await queryTransitions(adapter, inRangeSql, [
    workspaceId,
    interval.from,
    interval.to,
    MAX_COVERING_TRANSITIONS + 1
  ])
  const predecessor = await queryTransitions(adapter, predecessorSql, [workspaceId, interval.from])

  const truncated = inRange.length > MAX_COVERING_TRANSITIONS
  const kept = truncated ? inRange.slice(0, MAX_COVERING_TRANSITIONS) : inRange
  return {
    transitions: [...predecessor, ...kept],
    truncatedAfter: truncated ? kept[kept.length - 1].createdAt : undefined
  }
}

async function queryTransitions(
  adapter: StorageAdapter,
  sql: string,
  params: unknown[]
): Promise<LeadTransitionPoint[]> {
  const rows = adapter.engine === 'postgres'
    ? (await (() => {
      let index = 0
      return adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${index += 1}`), params)
    })()).rows
    : adapter.requireSqlite().prepare(sql).all(...params as any[])
  return (rows as any[]).map((row) => ({
    newLeadAgentId: row.new_lead_agent_id ?? row.newLeadAgentId ?? null,
    createdAt: typeof row.created_at === 'string'
      ? row.created_at
      : (row.created_at ?? row.createdAt) instanceof Date
        ? (row.created_at ?? row.createdAt).toISOString()
        : String(row.created_at ?? row.createdAt)
  }))
}

export interface DeleteConversationInput {
  workspaceId: string
  /** Omit to delete the whole workspace's conversation; give it to delete one lineage. */
  lineageKey?: string
  actorAgentId?: string
  reason?: string
}

export interface ConversationDeletionAudit {
  action: string
  entity: string
  entityId: string
  actorAgentId?: string
  metadata: Record<string, unknown>
}

/**
 * Operator-requested deletion, bounded to a workspace or a lineage (contract gap G7).
 *
 * There is deliberately no per-message form. Allowing one message to be removed turns the
 * transcript into an editable record, and a record that can be quietly edited is worse evidence
 * than one that cannot; the scope is therefore the whole conversation or the whole lineage, and
 * the caller has to say which.
 *
 * Deletion is hard deletion, consistent with retention deleting rather than archiving. The audit
 * entry is returned rather than written here so the caller logs it through its own event path;
 * that keeps this module free of service plumbing while still making a silent deletion impossible
 * to perform through it accidentally.
 */
export async function deleteConversationAsync(
  deps: ConversationStoreDeps,
  input: DeleteConversationInput
): Promise<{ deleted: number; audit: ConversationDeletionAudit }> {
  const adapter = deps.getAdapter()
  const lineageKey = input.lineageKey?.trim() || undefined
  const conditions = ['workspace_id = ?']
  const params: unknown[] = [input.workspaceId]
  if (lineageKey) {
    conditions.push('lineage_key = ?')
    params.push(lineageKey)
  }
  const sql = `DELETE FROM conversation_messages WHERE ${conditions.join(' AND ')}`
  // Markers describe holes between deleted rows, so they go with them.
  const markerSql = `DELETE FROM conversation_capture_markers WHERE ${conditions.join(' AND ')}`

  const selectSql = `SELECT id FROM conversation_messages WHERE ${conditions.join(' AND ')}`
  let selectIndex = 0
  const messageRows = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query(selectSql.replace(/\?/g, () => `$${++selectIndex}`), params)).rows
    : adapter.requireSqlite().prepare(selectSql).all(...params as any[])
  const messageIds = (messageRows as any[]).map(row => Number(row.id))
  const attachmentIds = await conversationAttachmentIdsForMessages(adapter, messageIds)

  let deleted: number
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    let index = 0
    const result = await pool.query(sql.replace(/\?/g, () => `$${index += 1}`), params)
    deleted = result.rowCount ?? 0
    let markerIndex = 0
    await pool.query(markerSql.replace(/\?/g, () => `$${markerIndex += 1}`), params)
  } else {
    const sqlite = adapter.requireSqlite()
    deleted = sqlite.prepare(sql).run(...params as any[]).changes
    sqlite.prepare(markerSql).run(...params as any[])
  }
  removeConversationAttachmentFiles(deps, attachmentIds)
  if (deleted > 0) await markRetentionBoundary(adapter, input.workspaceId, lineageKey)

  return {
    deleted,
    audit: {
      action: 'conversation_deleted',
      entity: 'conversation',
      entityId: lineageKey ? `${input.workspaceId}/${lineageKey}` : input.workspaceId,
      actorAgentId: input.actorAgentId,
      metadata: {
        workspaceId: input.workspaceId,
        lineageKey: lineageKey ?? null,
        scope: lineageKey ? 'lineage' : 'workspace',
        deleted,
        reason: input.reason ?? null
      }
    }
  }
}
