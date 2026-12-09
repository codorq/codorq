// Lesson persistence/listing domain extracted from MemoryService (service.ts
// split: memory-domain continuation after memory-candidate extraction). Holds the
// lessons schema, row/record types, row mapper, and the save/list helpers driven
// by an explicit MemoryLessonsDeps object rather than MemoryService method
// coupling. MemoryService keeps thin delegators so its public API is unchanged.

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parseJsonObject } from './metadata-utils.js'

const MemorySourceRefSchema = z.object({
  kind: z.string().min(1),
  id: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  line: z.number().int().positive().optional()
})

export const LessonInputSchema = z.object({
  id: z.string().optional(),
  sessionId: z.string().optional(),
  key: z.string().optional(),
  category: z.string().min(1),
  title: z.string().min(1),
  insight: z.string().min(1),
  confidence: z.number().min(0).max(1).optional(),
  importance: z.number().int().min(0).max(3).optional(),
  sensitivity: z.enum(['public', 'private', 'confidential']).optional(),
  supersedesId: z.string().optional(),
  memoryType: z.string().min(1).optional(),
  topic: z.string().min(1).optional(),
  sourceRef: MemorySourceRefSchema.optional(),
  metadata: z.record(z.unknown()).optional(),
  distillRunId: z.string().optional(),
  // Legacy input alias accepted for pre-distill service callers.
  dreamRunId: z.string().optional(),
  evidenceRefs: z.array(z.string()).optional(),
  generation: z.number().int().min(0).optional().default(0)
})

export interface LessonRow {
  id: string
  sessionId: string | null
  category: string
  title: string
  insight: string
  confidence: number
  importance: number
  sensitivity: string
  supersedesId: string | null
  createdAt: string
  updatedAt: string
  metadataJson: string | null
  key: string | null
  status: 'active' | 'expired'
  distillRunId: string | null
  evidenceRefsJson: string | null
  generation: number
}

export interface LessonRecord {
  id: string
  sessionId: string | null
  category: string
  title: string
  insight: string
  confidence: number
  importance: number
  sensitivity: string
  supersedesId: string | null
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
  key?: string
  status: 'active' | 'expired'
  distillRunId?: string
  evidenceRefs?: string[]
  generation: number
}

export function toLessonRecord(row: LessonRow): LessonRecord {
  return {
    ...row,
    metadata: parseJsonObject(row.metadataJson) || undefined,
    key: row.key || undefined,
    distillRunId: row.distillRunId || undefined,
    evidenceRefs: row.evidenceRefsJson ? JSON.parse(row.evidenceRefsJson) : undefined,
    generation: row.generation ?? 0
  }
}

const TRANSIENT_ROUTING_TERMS = /\b(route|routing|routed|send|sent|dispatch|dispatching|assign|assigned|reassign|handoff|handover|claim|claiming)\b/i
const EPHEMERAL_ROUTING_MARKERS = /\b(batch|phase\s+\d+|today|tonight|current|now|this run|this session|pane|callsign)\b/i
const AGENT_CALLSIGN_MARKER = /\b(?:cx|cl|gm|ag|agy)-[a-z0-9_-]+-[a-z0-9_-]+\b|\b(?:codex|claude|gemini|antigravity)-[a-z0-9_-]+-\d+\b/i
const ONE_OFF_ROUTING_START_PATTERN = /^\s*(?:route|send|assign|reassign|dispatch|handoff|handover|claim)\b/i
const REUSABLE_PRINCIPLE_SHAPE = /\b(?:prefer\s+.+\s+over\s+.+|always\s+.+|never\s+.+|avoid\s+.+|must\s+.+|should\s+.+|instead of\s+.+|reusable\s+principle|recurring\s+pattern|general\s+rule)\b/i

interface MemoryLessonsAdapter {
  engine: 'sqlite' | 'postgres'
  requireSqlite: () => { prepare: (sql: string) => any }
  requirePostgres: () => { query: <T = any>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount?: number | null }> }
}

export interface MemoryLessonsDeps {
  getAdapter: () => MemoryLessonsAdapter
  namespace: string
  mergeMetadata: (
    base: Record<string, unknown> | undefined,
    extra: Record<string, unknown> | undefined
  ) => Record<string, unknown> | undefined
  withNamespace: (metadata: Record<string, unknown> | undefined, namespace: string) => Record<string, unknown>
  evidenceRefsHaveFreshNonDistillSync: (refs: string[]) => boolean
  classifyEvidenceRefs: (refs: string[]) => Promise<{ hasFreshNonDistill: boolean }>
  invalidateCaches: () => void
  logEvent: (event: {
    action: string
    entity: string
    entityId?: string
    sessionId?: string
    metadata?: Record<string, unknown>
  }) => void
  runtimeLogger?: { warn: (component: string, event: string, data?: Record<string, unknown>) => void }
}

function buildLessonMetadata(
  deps: MemoryLessonsDeps,
  parsed: z.infer<typeof LessonInputSchema>
): Record<string, unknown> {
  return deps.withNamespace(
    deps.mergeMetadata(
      parsed.metadata,
      {
        ...(parsed.sensitivity ? { sensitivity: parsed.sensitivity } : {}),
        ...(parsed.importance !== undefined ? { importance: parsed.importance } : {}),
        ...(parsed.supersedesId ? { supersedesId: parsed.supersedesId } : {}),
        ...(parsed.memoryType ? { memoryType: parsed.memoryType } : {}),
        ...(parsed.topic ? { topic: parsed.topic } : {}),
        ...(parsed.sourceRef ? { sourceRef: parsed.sourceRef } : {})
      }
    ),
    deps.namespace
  )
}

function logLessonWrite(deps: MemoryLessonsDeps, id: string, parsed: z.infer<typeof LessonInputSchema>): void {
  deps.invalidateCaches()
  deps.logEvent({
    action: 'write',
    entity: 'lesson',
    entityId: id,
    sessionId: parsed.sessionId,
    metadata: {
      category: parsed.category,
      title: parsed.title,
      importance: parsed.importance ?? 0,
      sensitivity: parsed.sensitivity ?? 'public',
      supersedesId: parsed.supersedesId || null
    }
  })
}

function validateLessonScope(parsed: z.infer<typeof LessonInputSchema>): void {
  const body = `${parsed.title} ${parsed.insight}`
  const haystack = `${parsed.category} ${body}`
  const looksLikeEphemeralRouting =
    TRANSIENT_ROUTING_TERMS.test(haystack) &&
    (EPHEMERAL_ROUTING_MARKERS.test(haystack) || AGENT_CALLSIGN_MARKER.test(haystack))
  if (!looksLikeEphemeralRouting) return
  if (parsed.sourceRef) return
  if (!ONE_OFF_ROUTING_START_PATTERN.test(parsed.title) && REUSABLE_PRINCIPLE_SHAPE.test(body)) return

  throw new Error(
    'save_lesson is for reusable lessons, durable decisions, and recurring patterns. ' +
    'Transient routing or callsign-specific decisions belong in memory_post_status, channel_post, capture_checkpoint, or task metadata. ' +
    'Add sourceRef or phrase the entry as a reusable principle if it should be a lesson.'
  )
}

export function saveLesson(deps: MemoryLessonsDeps, input: unknown): string {
  const parsed = LessonInputSchema.parse(input)
  validateLessonScope(parsed)
  const metadata = buildLessonMetadata(deps, parsed)
  const id = parsed.id || randomUUID()
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  const distillRunId = parsed.distillRunId || parsed.dreamRunId

  let driftRisk = false
  if ((parsed.generation ?? 0) > 2) {
    if (!parsed.evidenceRefs || parsed.evidenceRefs.length === 0) {
      driftRisk = true
    } else if (!deps.evidenceRefsHaveFreshNonDistillSync(parsed.evidenceRefs)) {
      driftRisk = true
    }
  }
  if (driftRisk) {
    metadata.driftRisk = true
    deps.runtimeLogger?.warn('memory-service', 'lesson-drift-risk', {
      id,
      generation: parsed.generation,
      title: parsed.title
    })
  }

  if (adapter.engine === 'sqlite') {
    // Key Uniqueness: if a key is provided, archive any existing active lessons with the same key
    if (parsed.key) {
      adapter.requireSqlite().prepare(`
        UPDATE lessons SET status = 'expired', updated_at = ? WHERE key = ? AND status = 'active'
      `).run(now, parsed.key)
    }

    adapter.requireSqlite()
      .prepare(
        `
        INSERT INTO lessons (
          id, session_id, category, title, insight, confidence, importance, sensitivity, supersedes_id,
          created_at, updated_at, metadata_json, key, status, dream_run_id, evidence_refs_json, generation
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
        `
      )
      .run(
        id,
        parsed.sessionId || null,
        parsed.category,
        parsed.title,
        parsed.insight,
        parsed.confidence ?? 0.5,
        parsed.importance ?? 0,
        parsed.sensitivity ?? 'public',
        parsed.supersedesId || null,
        now,
        now,
        metadata ? JSON.stringify(metadata) : null,
        parsed.key || null,
        distillRunId || null,
        parsed.evidenceRefs ? JSON.stringify(parsed.evidenceRefs) : null,
        parsed.generation
      )
  } else {
    throw new Error('saveLesson called synchronously on non-sqlite engine. Use saveLessonAsync instead.')
  }

  // Workspace Cache Invalidation: lessons are global but often impact workspace context
  logLessonWrite(deps, id, parsed)
  return id
}

export async function saveLessonAsync(deps: MemoryLessonsDeps, input: unknown): Promise<string> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    return saveLesson(deps, input)
  }
  const parsed = LessonInputSchema.parse(input)
  validateLessonScope(parsed)
  const metadata = buildLessonMetadata(deps, parsed)
  const id = parsed.id || randomUUID()
  const now = new Date().toISOString()
  const pool = adapter.requirePostgres()
  const distillRunId = parsed.distillRunId || parsed.dreamRunId

  let driftRisk = false
  if ((parsed.generation ?? 0) > 2) {
    if (!parsed.evidenceRefs || parsed.evidenceRefs.length === 0) {
      driftRisk = true
    } else {
      const { hasFreshNonDistill } = await deps.classifyEvidenceRefs(parsed.evidenceRefs)
      if (!hasFreshNonDistill) driftRisk = true
    }
  }
  if (driftRisk) {
    metadata.driftRisk = true
    deps.runtimeLogger?.warn('memory-service', 'lesson-drift-risk', {
      id,
      generation: parsed.generation,
      title: parsed.title
    })
  }

  if (parsed.key) {
    await pool.query(
      `UPDATE lessons SET status = 'expired', updated_at = $1 WHERE key = $2 AND status = 'active'`,
      [now, parsed.key]
    )
  }

  await pool.query(
    `
    INSERT INTO lessons (
      id, session_id, category, title, insight, confidence, importance, sensitivity, supersedes_id,
      created_at, updated_at, metadata_json, key, status, dream_run_id, evidence_refs_json, generation
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'active', $14, $15, $16)
    `,
    [
      id,
      parsed.sessionId || null,
      parsed.category,
      parsed.title,
      parsed.insight,
      parsed.confidence ?? 0.5,
      parsed.importance ?? 0,
      parsed.sensitivity ?? 'public',
      parsed.supersedesId || null,
      now,
      now,
      metadata ? JSON.stringify(metadata) : null,
      parsed.key || null,
      distillRunId || null,
      parsed.evidenceRefs ? JSON.stringify(parsed.evidenceRefs) : null,
      parsed.generation
    ]
  )

  logLessonWrite(deps, id, parsed)
  return id
}

interface LessonDocRow {
  path: string
  projectPath: string | null
  content: string
  updatedAt: string
  sensitivity: string | null
  importance: number | null
  key: string | null
  supersedesId: string | null
  memoryType: string | null
  topic: string | null
  confidence: number | string | null
}

function parseLessonDocConfidence(raw: number | string | null | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.min(1, Math.max(0, raw))
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === 'high') return 0.9
    if (trimmed === 'medium') return 0.6
    if (trimmed === 'low') return 0.3
    const parsed = Number(trimmed)
    if (trimmed !== '' && Number.isFinite(parsed)) return Math.min(1, Math.max(0, parsed))
  }
  return 0.5
}

function lessonDocTitle(doc: LessonDocRow): string {
  if (doc.key && doc.key.trim()) return doc.key.trim()
  if (doc.topic && doc.topic.trim()) return doc.topic.trim()
  const firstLine = doc.content
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find(Boolean)
  return firstLine ? firstLine.slice(0, 120) : doc.path
}

function toLessonRecordFromDoc(doc: LessonDocRow): LessonRecord {
  const metadata: Record<string, unknown> = {
    scope: 'lessons',
    path: doc.path,
    source: 'memory_doc'
  }
  if (doc.topic) metadata.topic = doc.topic
  if (doc.projectPath) metadata.projectPath = doc.projectPath
  return {
    id: `doc:${doc.path}`,
    sessionId: null,
    category: doc.memoryType || 'lesson',
    title: lessonDocTitle(doc),
    insight: doc.content,
    confidence: parseLessonDocConfidence(doc.confidence),
    importance: doc.importance ?? 0,
    sensitivity: doc.sensitivity || 'public',
    supersedesId: doc.supersedesId || null,
    createdAt: doc.updatedAt,
    updatedAt: doc.updatedAt,
    metadata,
    key: doc.key || undefined,
    status: 'active',
    generation: 0
  }
}

function mergeLessonRecords(lessonRows: LessonRow[], docRows: LessonDocRow[], limit: number): LessonRecord[] {
  const lessons = [
    ...lessonRows.map(toLessonRecord),
    ...docRows.map(toLessonRecordFromDoc)
  ]
  lessons.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return lessons.slice(0, limit)
}

export async function listRecentLessonsAsync(deps: MemoryLessonsDeps, limit = 10): Promise<LessonRecord[]> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    const rows = db.prepare(`
      SELECT id, session_id as sessionId, category, title, insight, confidence, importance, sensitivity,
             supersedes_id as supersedesId, created_at as createdAt, updated_at as updatedAt,
             metadata_json as metadataJson, key, status, dream_run_id as distillRunId,
             evidence_refs_json as evidenceRefsJson, generation
      FROM lessons
      WHERE status = 'active'
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(limit) as LessonRow[]
    const docRows = db.prepare(`
      SELECT d.path, d.project_path as projectPath, d.content, d.updated_at as updatedAt,
             d.sensitivity, d.importance, d.key, d.supersedes_id as supersedesId,
             d.memory_type as memoryType, d.topic, d.confidence
      FROM memory_docs d
      WHERE d.scope = 'lessons' AND d.archived = 0
        AND (d.key IS NULL OR NOT EXISTS (
          SELECT 1 FROM lessons l
          WHERE l.status = 'active' AND l.key = d.key AND l.project_path IS d.project_path
        ))
      ORDER BY d.updated_at DESC
      LIMIT ?
    `).all(limit) as LessonDocRow[]
    return mergeLessonRecords(rows, docRows, limit)
  } else {
    const pool = adapter.requirePostgres()
    const result = await pool.query<LessonRow>(
      `
      SELECT id, session_id as "sessionId", category, title, insight, confidence, importance, sensitivity,
             supersedes_id as "supersedesId",
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
             metadata_json as "metadataJson", key, status, dream_run_id as "distillRunId",
             evidence_refs_json as "evidenceRefsJson", generation
      FROM lessons
      WHERE status = 'active'
      ORDER BY updated_at DESC
      LIMIT $1
      `,
      [limit]
    )
    const docResult = await pool.query<LessonDocRow>(
      `
      SELECT d.path, d.project_path as "projectPath", d.content,
             to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
             d.sensitivity, d.importance, d.key, d.supersedes_id as "supersedesId",
             d.memory_type as "memoryType", d.topic, d.confidence
      FROM memory_docs d
      WHERE d.scope = 'lessons' AND d.archived = 0
        AND (d.key IS NULL OR NOT EXISTS (
          SELECT 1 FROM lessons l
          WHERE l.status = 'active' AND l.key = d.key AND l.project_path IS NOT DISTINCT FROM d.project_path
        ))
      ORDER BY d.updated_at DESC
      LIMIT $1
      `,
      [limit]
    )
    return mergeLessonRecords(result.rows, docResult.rows, limit)
  }
}
