import { randomUUID } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'
import type { MemorySensitivity } from '../memory/sensitivity.js'
import { parseJsonObject } from './metadata-utils.js'

export interface MemoryMaintenanceDeps {
  getAdapter: () => StorageAdapter
  logEvent: (event: {
    action: string
    entity: string
    metadata?: Record<string, unknown>
  }) => void
}

export interface MemoryDocGcCandidate {
  path: string
  updatedAt: string
  importance: number
  accessCount: number
  sensitivity: MemorySensitivity
  archived: boolean
}

export interface DistillRunRecord {
  id: string
  workspaceId?: string
  agentId?: string
  agentFamily?: string
  status: 'running' | 'completed' | 'failed'
  startedAt: string
  endedAt?: string
  inputSessionCount: number
  inputCandidateCount: number
  outputCandidateCount: number
  metadata?: Record<string, unknown>
}

export interface DistillRunInput {
  id?: string
  workspaceId?: string
  agentId?: string
  agentFamily?: string
  metadata?: Record<string, unknown>
}

export interface DistillRunUpdates {
  status?: 'running' | 'completed' | 'failed'
  endedAt?: string
  outputCandidateCount?: number
}

export interface MemoryGcInput {
  olderThanDays: number
  maxImportance: number
  maxAccessCount: number
  limit?: number
  dryRun?: boolean
}

export interface MemoryStats {
  docs: { total: number; byScope: Record<string, number> }
  lessons: { total: number; byCategory: Record<string, number> }
  topTopics: Array<{ topic: string; count: number }>
}

type MemoryGcRow = Omit<MemoryDocGcCandidate, 'archived'> & {
  archived: number | boolean
}

type DistillRunRow = {
  id: string
  workspace_id?: string | null
  workspaceId?: string | null
  agent_id?: string | null
  agentId?: string | null
  agent_family?: string | null
  agentFamily?: string | null
  status: string
  started_at?: string
  startedAt?: string
  ended_at?: string | null
  endedAt?: string | null
  input_session_count?: number
  inputSessionCount?: number
  input_candidate_count?: number
  inputCandidateCount?: number
  output_candidate_count?: number
  outputCandidateCount?: number
  metadata_json?: string | null
  metadataJson?: string | null
}

export async function getMemoryStats(deps: MemoryMaintenanceDeps): Promise<MemoryStats> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    const docsCount = db.prepare('SELECT count(*) as total FROM memory_docs WHERE archived = 0').get() as { total: number }
    const docsByScope = db.prepare('SELECT scope, count(*) as count FROM memory_docs WHERE archived = 0 GROUP BY scope').all() as Array<{ scope: string; count: number }>
    const lessonsCount = db.prepare("SELECT count(*) as total FROM lessons WHERE status = 'active'").get() as { total: number }
    const lessonsByCategory = db.prepare("SELECT category, count(*) as count FROM lessons WHERE status = 'active' GROUP BY category").all() as Array<{ category: string; count: number }>
    const lessonDocsCount = db.prepare("SELECT count(*) as total FROM memory_docs d WHERE d.scope = 'lessons' AND d.archived = 0 AND (d.key IS NULL OR NOT EXISTS (SELECT 1 FROM lessons l WHERE l.status = 'active' AND l.key = d.key AND l.project_path IS d.project_path))").get() as { total: number }
    const lessonDocsByCategory = db.prepare("SELECT COALESCE(NULLIF(d.memory_type, ''), 'lesson') as category, count(*) as count FROM memory_docs d WHERE d.scope = 'lessons' AND d.archived = 0 AND (d.key IS NULL OR NOT EXISTS (SELECT 1 FROM lessons l WHERE l.status = 'active' AND l.key = d.key AND l.project_path IS d.project_path)) GROUP BY COALESCE(NULLIF(d.memory_type, ''), 'lesson')").all() as Array<{ category: string; count: number }>
    const topTopics = db.prepare("SELECT topic, count(*) as count FROM memory_docs WHERE topic IS NOT NULL AND topic != '' AND archived = 0 GROUP BY topic ORDER BY count DESC LIMIT 10").all() as Array<{ topic: string; count: number }>

    const byCategory = Object.fromEntries(lessonsByCategory.map((row) => [row.category, row.count]))
    for (const row of lessonDocsByCategory) {
      byCategory[row.category] = (byCategory[row.category] || 0) + row.count
    }

    return {
      docs: {
        total: docsCount.total,
        byScope: Object.fromEntries(docsByScope.map((row) => [row.scope, row.count]))
      },
      lessons: {
        total: lessonsCount.total + lessonDocsCount.total,
        byCategory
      },
      topTopics
    }
  }

  const pool = adapter.requirePostgres()
  const docsCount = await pool.query('SELECT count(*) as total FROM memory_docs WHERE archived = 0')
  const docsByScope = await pool.query('SELECT scope, count(*) as count FROM memory_docs WHERE archived = 0 GROUP BY scope')
  const lessonsCount = await pool.query("SELECT count(*) as total FROM lessons WHERE status = 'active'")
  const lessonsByCategory = await pool.query("SELECT category, count(*) as count FROM lessons WHERE status = 'active' GROUP BY category")
  const lessonDocsCount = await pool.query("SELECT count(*) as total FROM memory_docs d WHERE d.scope = 'lessons' AND d.archived = 0 AND (d.key IS NULL OR NOT EXISTS (SELECT 1 FROM lessons l WHERE l.status = 'active' AND l.key = d.key AND l.project_path IS NOT DISTINCT FROM d.project_path))")
  const lessonDocsByCategory = await pool.query("SELECT COALESCE(NULLIF(d.memory_type, ''), 'lesson') as category, count(*) as count FROM memory_docs d WHERE d.scope = 'lessons' AND d.archived = 0 AND (d.key IS NULL OR NOT EXISTS (SELECT 1 FROM lessons l WHERE l.status = 'active' AND l.key = d.key AND l.project_path IS NOT DISTINCT FROM d.project_path)) GROUP BY COALESCE(NULLIF(d.memory_type, ''), 'lesson')")
  const topTopics = await pool.query("SELECT topic, count(*) as count FROM memory_docs WHERE topic IS NOT NULL AND topic != '' AND archived = 0 GROUP BY topic ORDER BY count DESC LIMIT 10")

  const byCategory = Object.fromEntries(lessonsByCategory.rows.map((row) => [row.category, parseInt(row.count, 10)]))
  for (const row of lessonDocsByCategory.rows) {
    byCategory[row.category] = (byCategory[row.category] || 0) + parseInt(row.count, 10)
  }

  return {
    docs: {
      total: parseInt(docsCount.rows[0].total, 10),
      byScope: Object.fromEntries(docsByScope.rows.map((row) => [row.scope, parseInt(row.count, 10)]))
    },
    lessons: {
      total: parseInt(lessonsCount.rows[0].total, 10) + parseInt(lessonDocsCount.rows[0].total, 10),
      byCategory
    },
    topTopics: topTopics.rows.map((row) => ({ topic: row.topic, count: parseInt(row.count, 10) }))
  }
}

export function archiveMemoryDocs(deps: MemoryMaintenanceDeps, paths: string[], archived: boolean): number {
  const unique = [...new Set(paths.filter((path) => path))]
  if (unique.length === 0) return 0
  const db = deps.getAdapter().requireSqlite()
  const update = db.prepare(`
    UPDATE memory_docs
    SET archived = ?
    WHERE path = ?
  `)
  const transaction = db.transaction((items: string[]) => {
    let count = 0
    for (const path of items) {
      count += update.run(archived ? 1 : 0, path).changes
    }
    return count
  })
  const changes = transaction(unique) as number
  deps.logEvent({
    action: archived ? 'archive' : 'unarchive',
    entity: 'memory_doc',
    metadata: { paths: unique, changes }
  })
  return changes
}

export async function archiveMemoryDocsAsync(
  deps: MemoryMaintenanceDeps,
  paths: string[],
  archived: boolean
): Promise<number> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') return archiveMemoryDocs(deps, paths, archived)
  const unique = [...new Set(paths.filter((path) => path))]
  if (unique.length === 0) return 0
  const result = await adapter.requirePostgres().query(
    `
    UPDATE memory_docs
    SET archived = $1
    WHERE path = ANY($2::text[])
    `,
    [archived ? 1 : 0, unique]
  )
  const changes = result.rowCount ?? 0
  deps.logEvent({
    action: archived ? 'archive' : 'unarchive',
    entity: 'memory_doc',
    metadata: { paths: unique, changes }
  })
  return changes
}

function normalizeGcInput(input: MemoryGcInput): {
  olderThanDays: number
  maxImportance: number
  maxAccess: number
  limit: number
  threshold?: string
} {
  const olderThanDays = Math.max(0, Math.floor(input.olderThanDays))
  const maxImportance = Math.max(0, Math.floor(input.maxImportance))
  const maxAccess = Math.max(0, Math.floor(input.maxAccessCount))
  const limit = input.limit && input.limit > 0 ? Math.floor(input.limit) : 200
  return {
    olderThanDays,
    maxImportance,
    maxAccess,
    limit,
    threshold: olderThanDays > 0
      ? new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString()
      : undefined
  }
}

function logGc(
  deps: MemoryMaintenanceDeps,
  input: MemoryGcInput,
  normalized: ReturnType<typeof normalizeGcInput>,
  candidates: MemoryDocGcCandidate[],
  archived: number
): void {
  deps.logEvent({
    action: 'gc',
    entity: 'memory_doc',
    metadata: {
      olderThanDays: normalized.olderThanDays,
      maxImportance: normalized.maxImportance,
      maxAccessCount: normalized.maxAccess,
      limit: normalized.limit,
      dryRun: Boolean(input.dryRun),
      candidates: candidates.length,
      archived
    }
  })
}

export function gcMemoryDocs(
  deps: MemoryMaintenanceDeps,
  input: MemoryGcInput
): { archived: number; candidates: MemoryDocGcCandidate[] } {
  const normalized = normalizeGcInput(input)
  if (!normalized.threshold) return { archived: 0, candidates: [] }
  const rows = deps.getAdapter().requireSqlite().prepare(`
    SELECT path, updated_at as updatedAt, importance, access_count as accessCount,
           sensitivity, archived
    FROM memory_docs
    WHERE archived = 0
      AND updated_at < ?
      AND importance <= ?
      AND access_count <= ?
    ORDER BY updated_at ASC
    LIMIT ?
  `).all(
    normalized.threshold,
    normalized.maxImportance,
    normalized.maxAccess,
    normalized.limit
  ) as MemoryGcRow[]
  const candidates = rows.map((row) => ({ ...row, archived: Boolean(row.archived) }))
  const archived = !input.dryRun && candidates.length > 0
    ? archiveMemoryDocs(deps, candidates.map((candidate) => candidate.path), true)
    : 0
  logGc(deps, input, normalized, candidates, archived)
  return { archived, candidates }
}

export async function gcMemoryDocsAsync(
  deps: MemoryMaintenanceDeps,
  input: MemoryGcInput
): Promise<{ archived: number; candidates: MemoryDocGcCandidate[] }> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') return gcMemoryDocs(deps, input)
  const normalized = normalizeGcInput(input)
  if (!normalized.threshold) return { archived: 0, candidates: [] }
  const result = await adapter.requirePostgres().query<MemoryGcRow>(
    `
    SELECT path,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           importance, access_count as "accessCount", sensitivity, archived
    FROM memory_docs
    WHERE archived = 0
      AND updated_at < $1
      AND importance <= $2
      AND access_count <= $3
    ORDER BY updated_at ASC
    LIMIT $4
    `,
    [normalized.threshold, normalized.maxImportance, normalized.maxAccess, normalized.limit]
  )
  const candidates = result.rows.map((row) => ({ ...row, archived: Boolean(row.archived) }))
  const archived = !input.dryRun && candidates.length > 0
    ? await archiveMemoryDocsAsync(deps, candidates.map((candidate) => candidate.path), true)
    : 0
  logGc(deps, input, normalized, candidates, archived)
  return { archived, candidates }
}

export async function createDistillRun(
  deps: MemoryMaintenanceDeps,
  input: DistillRunInput
): Promise<DistillRunRecord> {
  const id = input.id || randomUUID()
  const startedAt = new Date().toISOString()
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(`
      INSERT INTO dream_runs (id, workspace_id, agent_id, agent_family, status, started_at, input_session_count, input_candidate_count, output_candidate_count, metadata_json)
      VALUES (?, ?, ?, ?, 'running', ?, 0, 0, 0, ?)
    `).run(id, input.workspaceId ?? null, input.agentId ?? null, input.agentFamily ?? null, startedAt, metadataJson)
  } else {
    await adapter.requirePostgres().query(
      `INSERT INTO dream_runs (id, workspace_id, agent_id, agent_family, status, started_at, input_session_count, input_candidate_count, output_candidate_count, metadata_json)
       VALUES ($1, $2, $3, $4, 'running', $5, 0, 0, 0, $6)`,
      [id, input.workspaceId ?? null, input.agentId ?? null, input.agentFamily ?? null, startedAt, metadataJson]
    )
  }
  return {
    id,
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    agentFamily: input.agentFamily,
    status: 'running',
    startedAt,
    inputSessionCount: 0,
    inputCandidateCount: 0,
    outputCandidateCount: 0,
    metadata: input.metadata
  }
}

function mapDistillRunRow(row: DistillRunRow): DistillRunRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id ?? row.workspaceId ?? undefined,
    agentId: row.agent_id ?? row.agentId ?? undefined,
    agentFamily: row.agent_family ?? row.agentFamily ?? undefined,
    status: row.status as DistillRunRecord['status'],
    startedAt: row.started_at ?? row.startedAt ?? '',
    endedAt: row.ended_at ?? row.endedAt ?? undefined,
    inputSessionCount: row.input_session_count ?? row.inputSessionCount ?? 0,
    inputCandidateCount: row.input_candidate_count ?? row.inputCandidateCount ?? 0,
    outputCandidateCount: row.output_candidate_count ?? row.outputCandidateCount ?? 0,
    metadata: parseJsonObject(row.metadata_json ?? row.metadataJson ?? null) ?? undefined
  }
}

export async function updateDistillRun(
  deps: MemoryMaintenanceDeps,
  id: string,
  updates: DistillRunUpdates
): Promise<void> {
  const fields: string[] = []
  const values: unknown[] = []
  if (updates.status !== undefined) { fields.push('status'); values.push(updates.status) }
  if (updates.endedAt !== undefined) { fields.push('ended_at'); values.push(updates.endedAt) }
  if (updates.outputCandidateCount !== undefined) { fields.push('output_candidate_count'); values.push(updates.outputCandidateCount) }
  if (fields.length === 0) return
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const setClause = fields.map((field) => `${field} = ?`).join(', ')
    adapter.requireSqlite().prepare(`UPDATE dream_runs SET ${setClause} WHERE id = ?`).run(...values, id)
  } else {
    const setClause = fields.map((field, index) => `${field} = $${index + 1}`).join(', ')
    await adapter.requirePostgres().query(
      `UPDATE dream_runs SET ${setClause} WHERE id = $${fields.length + 1}`,
      [...values, id]
    )
  }
}

export async function getDistillRunById(
  deps: MemoryMaintenanceDeps,
  id: string
): Promise<DistillRunRecord | null> {
  const adapter = deps.getAdapter()
  const row = adapter.engine === 'sqlite'
    ? adapter.requireSqlite().prepare('SELECT * FROM dream_runs WHERE id = ?').get(id) as DistillRunRow | undefined
    : (await adapter.requirePostgres().query<DistillRunRow>('SELECT * FROM dream_runs WHERE id = $1', [id])).rows[0]
  return row ? mapDistillRunRow(row) : null
}

export async function getLatestDistillRun(
  deps: MemoryMaintenanceDeps,
  workspaceId?: string
): Promise<DistillRunRecord | null> {
  const adapter = deps.getAdapter()
  const sql = workspaceId
    ? `SELECT * FROM dream_runs WHERE workspace_id = ${adapter.engine === 'sqlite' ? '?' : '$1'} ORDER BY started_at DESC LIMIT 1`
    : 'SELECT * FROM dream_runs ORDER BY started_at DESC LIMIT 1'
  const row = adapter.engine === 'sqlite'
    ? (workspaceId
        ? adapter.requireSqlite().prepare(sql).get(workspaceId)
        : adapter.requireSqlite().prepare(sql).get()) as DistillRunRow | undefined
    : (workspaceId
        ? await adapter.requirePostgres().query<DistillRunRow>(sql, [workspaceId])
        : await adapter.requirePostgres().query<DistillRunRow>(sql)).rows[0]
  return row ? mapDistillRunRow(row) : null
}

export async function getLastSuccessfulDistillRun(
  deps: MemoryMaintenanceDeps,
  workspaceId?: string
): Promise<DistillRunRecord | null> {
  const adapter = deps.getAdapter()
  const sql = workspaceId
    ? `SELECT * FROM dream_runs WHERE status = 'completed' AND workspace_id = ${adapter.engine === 'sqlite' ? '?' : '$1'} ORDER BY ended_at DESC LIMIT 1`
    : `SELECT * FROM dream_runs WHERE status = 'completed' ORDER BY ended_at DESC LIMIT 1`
  const row = adapter.engine === 'sqlite'
    ? (workspaceId
        ? adapter.requireSqlite().prepare(sql).get(workspaceId)
        : adapter.requireSqlite().prepare(sql).get()) as DistillRunRow | undefined
    : (workspaceId
        ? await adapter.requirePostgres().query<DistillRunRow>(sql, [workspaceId])
        : await adapter.requirePostgres().query<DistillRunRow>(sql)).rows[0]
  return row ? mapDistillRunRow(row) : null
}

export async function countDistillOnlyMemory(
  deps: MemoryMaintenanceDeps,
  workspaceId?: string
): Promise<number> {
  const globalSql = `
    SELECT count(*) as total
    FROM memory_docs
    WHERE dream_run_id IS NOT NULL
      AND generation > 0
      AND (evidence_refs_json IS NULL OR evidence_refs_json = '[]' OR evidence_refs_json = '')
  `
  const workspaceSql = `
    SELECT count(*) as total
    FROM memory_docs md
    JOIN dream_runs dr ON md.dream_run_id = dr.id
    WHERE md.dream_run_id IS NOT NULL
      AND md.generation > 0
      AND (md.evidence_refs_json IS NULL OR md.evidence_refs_json = '[]' OR md.evidence_refs_json = '')
      AND dr.workspace_id = ?
  `
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const row = workspaceId
      ? adapter.requireSqlite().prepare(workspaceSql).get(workspaceId) as { total: number } | undefined
      : adapter.requireSqlite().prepare(globalSql).get() as { total: number } | undefined
    return row?.total || 0
  }
  const result = workspaceId
    ? await adapter.requirePostgres().query(workspaceSql.replace('?', '$1'), [workspaceId])
    : await adapter.requirePostgres().query(globalSql)
  return parseInt(result.rows[0]?.total || '0', 10)
}

function collectDistillDerivedIds(
  candidateRows: Array<{ id: string }>,
  docRows: Array<{ id: string }>
): Set<string> {
  return new Set([...candidateRows, ...docRows].map((row) => row.id))
}

export function evidenceRefsHaveFreshNonDistill(
  deps: MemoryMaintenanceDeps,
  refs: string[]
): boolean {
  if (refs.length === 0) return false
  const adapter = deps.getAdapter()
  if (adapter.engine !== 'sqlite') {
    throw new Error('evidenceRefsHaveFreshNonDistillSync called on non-sqlite engine')
  }
  const db = adapter.requireSqlite()
  const placeholders = refs.map(() => '?').join(',')
  const candidateRows = db.prepare(
    `SELECT id FROM memory_candidates WHERE id IN (${placeholders}) AND dream_run_id IS NOT NULL`
  ).all(...refs) as Array<{ id: string }>
  const docRows = db.prepare(
    `SELECT id FROM memory_docs WHERE id IN (${placeholders}) AND dream_run_id IS NOT NULL`
  ).all(...refs) as Array<{ id: string }>
  const distillDerivedIds = collectDistillDerivedIds(candidateRows, docRows)
  return refs.some((ref) => !distillDerivedIds.has(ref))
}

export async function classifyEvidenceRefs(
  deps: MemoryMaintenanceDeps,
  refs: string[]
): Promise<{ distillDerivedIds: Set<string>; hasFreshNonDistill: boolean }> {
  if (refs.length === 0) {
    return { distillDerivedIds: new Set(), hasFreshNonDistill: false }
  }
  const adapter = deps.getAdapter()
  let candidateRows: Array<{ id: string }>
  let docRows: Array<{ id: string }>
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    const placeholders = refs.map(() => '?').join(',')
    candidateRows = db.prepare(
      `SELECT id FROM memory_candidates WHERE id IN (${placeholders}) AND dream_run_id IS NOT NULL`
    ).all(...refs) as Array<{ id: string }>
    docRows = db.prepare(
      `SELECT id FROM memory_docs WHERE id IN (${placeholders}) AND dream_run_id IS NOT NULL`
    ).all(...refs) as Array<{ id: string }>
  } else {
    const pool = adapter.requirePostgres()
    candidateRows = (await pool.query<{ id: string }>(
      'SELECT id FROM memory_candidates WHERE id = ANY($1::text[]) AND dream_run_id IS NOT NULL',
      [refs]
    )).rows
    docRows = (await pool.query<{ id: string }>(
      'SELECT id FROM memory_docs WHERE id = ANY($1::text[]) AND dream_run_id IS NOT NULL',
      [refs]
    )).rows
  }
  const distillDerivedIds = collectDistillDerivedIds(candidateRows, docRows)
  return {
    distillDerivedIds,
    hasFreshNonDistill: refs.some((ref) => !distillDerivedIds.has(ref))
  }
}
