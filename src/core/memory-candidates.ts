// Memory-candidate domain extracted from MemoryService (service.ts split:
// memory-domain continuation). Pure-ish helpers + schema + row mapper + CRUD
// over the `memory_candidates` table, driven by an explicit MemoryCandidatesDeps
// object rather than MemoryService method coupling. MemoryService keeps thin
// delegators so its public API is unchanged.

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { AllowedAgentSchema } from '../agents.js'

const MEMORY_CANDIDATE_SOURCES = ['session_end', 'pre_compact', 'manual_clear', 'context_overflow', 'distill', 'dream', 'operator', 'stale_recovery'] as const
type MemoryCandidateInputSource = typeof MEMORY_CANDIDATE_SOURCES[number]
type MemoryCandidateSource = Exclude<MemoryCandidateInputSource, 'dream'>

export interface MemoryCandidateRecord {
  id: string
  createdAt: string
  source: MemoryCandidateSource
  sourceSessionId?: string
  agentFamily?: string
  agentId?: string
  workspaceId?: string
  taskId?: string
  scope: string
  candidateType: string
  confidence: number
  summary: string
  evidenceRefs?: string[]
  recommendedTransition?: string
  status: 'candidate' | 'accepted' | 'rejected' | 'superseded' | 'expired'
  supersedesCandidateId?: string
  supersedesMemoryRef?: string
  decidedBy?: string
  decidedAt?: string
  metadata?: Record<string, unknown>
  distillRunId?: string
  generation: number
  appliedMemoryRefs?: string[]
}

export const MemoryCandidateInputSchema = z.object({
  id: z.string().optional(),
  source: z.enum(MEMORY_CANDIDATE_SOURCES),
  sourceSessionId: z.string().optional(),
  agentFamily: AllowedAgentSchema.optional(),
  agentId: z.string().optional(),
  workspaceId: z.string().optional(),
  taskId: z.string().optional(),
  scope: z.string().min(1),
  candidateType: z.string().min(1),
  confidence: z.number().min(0).max(1).optional(),
  summary: z.string().min(1),
  evidenceRefs: z.array(z.string()).optional(),
  recommendedTransition: z.enum(['accept', 'reject', 'supersede', 'expire']).optional(),
  status: z.enum(['candidate', 'accepted', 'rejected', 'superseded', 'expired']).optional(),
  supersedesCandidateId: z.string().optional(),
  supersedesMemoryRef: z.string().optional(),
  decidedBy: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  distillRunId: z.string().optional(),
  // Legacy input alias accepted for pre-distill MCP/service callers.
  dreamRunId: z.string().optional(),
  generation: z.number().int().min(0).optional().default(0),
  appliedMemoryRefs: z.array(z.string()).optional()
})

interface MemoryCandidatesAdapter {
  engine: 'sqlite' | 'postgres'
  requireSqlite: () => { prepare: (sql: string) => any }
  requirePostgres: () => { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }
}

export interface MemoryCandidatesDeps {
  getAdapter: () => MemoryCandidatesAdapter
  classifyEvidenceRefs: (refs: string[]) => Promise<{ hasFreshNonDistill: boolean }>
  runtimeLogger?: { warn: (component: string, event: string, data?: Record<string, unknown>) => void }
}

function normalizeMemoryCandidateSource(source: MemoryCandidateInputSource): MemoryCandidateSource {
  return source === 'dream' ? 'distill' : source
}

export function mapMemoryCandidateRow(row: any): MemoryCandidateRecord {
  return {
    id: row.id,
    createdAt: row.created_at || row.createdAt,
    source: normalizeMemoryCandidateSource(row.source),
    sourceSessionId: row.source_session_id || row.sourceSessionId || undefined,
    agentFamily: row.agent_family || row.agentFamily || undefined,
    agentId: row.agent_id || row.agentId || undefined,
    workspaceId: row.workspace_id || row.workspaceId || undefined,
    taskId: row.task_id || row.taskId || undefined,
    scope: row.scope,
    candidateType: row.candidate_type || row.candidateType,
    confidence: row.confidence,
    summary: row.summary,
    evidenceRefs: (row.evidence_refs_json || row.evidenceRefsJson) ? JSON.parse(row.evidence_refs_json || row.evidenceRefsJson) : undefined,
    recommendedTransition: row.recommended_transition || row.recommendedTransition || undefined,
    status: row.status,
    supersedesCandidateId: row.supersedes_candidate_id || row.supersedesCandidateId || undefined,
    supersedesMemoryRef: row.supersedes_memory_ref || row.supersedesMemoryRef || undefined,
    decidedBy: row.decided_by || row.decidedBy || undefined,
    decidedAt: row.decided_at || row.decidedAt || undefined,
    metadata: (row.metadata_json || row.metadataJson) ? JSON.parse(row.metadata_json || row.metadataJson) : undefined,
    distillRunId: row.dream_run_id || row.distillRunId || row.dreamRunId || undefined,
    generation: row.generation || 0,
    appliedMemoryRefs: (row.applied_memory_refs_json || row.appliedMemoryRefsJson)
      ? JSON.parse(row.applied_memory_refs_json || row.appliedMemoryRefsJson)
      : undefined
  }
}

export async function createMemoryCandidate(deps: MemoryCandidatesDeps, input: unknown): Promise<MemoryCandidateRecord> {
  const parsed = MemoryCandidateInputSchema.parse(input)
  const id = parsed.id || randomUUID()
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  const source = normalizeMemoryCandidateSource(parsed.source)
  const distillRunId = parsed.distillRunId || parsed.dreamRunId

  const metadata = { ...(parsed.metadata || {}) }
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
    deps.runtimeLogger?.warn('memory-service', 'candidate-drift-risk', {
      id,
      generation: parsed.generation,
      summary: parsed.summary
    })
  }

  const appliedRefsJson = parsed.appliedMemoryRefs && parsed.appliedMemoryRefs.length > 0
    ? JSON.stringify(parsed.appliedMemoryRefs)
    : null

  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(`
      INSERT INTO memory_candidates (
        id, created_at, source, source_session_id, agent_family, agent_id, workspace_id, task_id,
        scope, candidate_type, confidence, summary, evidence_refs_json, recommended_transition,
        status, supersedes_candidate_id, supersedes_memory_ref, decided_by, decided_at,
        metadata_json, dream_run_id, generation, applied_memory_refs_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, now, source, parsed.sourceSessionId || null, parsed.agentFamily || null,
      parsed.agentId || null, parsed.workspaceId || null, parsed.taskId || null,
      parsed.scope, parsed.candidateType, parsed.confidence ?? 0.5, parsed.summary,
      parsed.evidenceRefs ? JSON.stringify(parsed.evidenceRefs) : null,
      parsed.recommendedTransition || null,
      parsed.supersedesCandidateId || null,
      parsed.supersedesMemoryRef || null,
      parsed.decidedBy || null,
      null,
      JSON.stringify(metadata),
      distillRunId || null,
      parsed.generation ?? 0,
      appliedRefsJson
    )
  } else {
    const pool = adapter.requirePostgres()
    await pool.query(`
      INSERT INTO memory_candidates (
        id, created_at, source, source_session_id, agent_family, agent_id, workspace_id, task_id,
        scope, candidate_type, confidence, summary, evidence_refs_json, recommended_transition,
        status, supersedes_candidate_id, supersedes_memory_ref, decided_by, decided_at,
        metadata_json, dream_run_id, generation, applied_memory_refs_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'candidate', $15, $16, $17, $18, $19, $20, $21, $22)
    `, [
      id, now, source, parsed.sourceSessionId || null, parsed.agentFamily || null,
      parsed.agentId || null, parsed.workspaceId || null, parsed.taskId || null,
      parsed.scope, parsed.candidateType, parsed.confidence ?? 0.5, parsed.summary,
      parsed.evidenceRefs ? JSON.stringify(parsed.evidenceRefs) : null,
      parsed.recommendedTransition || null,
      parsed.supersedesCandidateId || null,
      parsed.supersedesMemoryRef || null,
      parsed.decidedBy || null,
      null,
      JSON.stringify(metadata),
      distillRunId || null,
      parsed.generation ?? 0,
      appliedRefsJson
    ])
  }

  return {
    id,
    createdAt: now,
    source,
    sourceSessionId: parsed.sourceSessionId,
    agentFamily: parsed.agentFamily,
    agentId: parsed.agentId,
    workspaceId: parsed.workspaceId,
    taskId: parsed.taskId,
    scope: parsed.scope,
    candidateType: parsed.candidateType,
    confidence: parsed.confidence ?? 0.5,
    summary: parsed.summary,
    evidenceRefs: parsed.evidenceRefs,
    recommendedTransition: parsed.recommendedTransition,
    status: 'candidate',
    supersedesCandidateId: parsed.supersedesCandidateId,
    supersedesMemoryRef: parsed.supersedesMemoryRef,
    decidedBy: parsed.decidedBy,
    metadata,
    distillRunId,
    generation: parsed.generation ?? 0,
    appliedMemoryRefs: parsed.appliedMemoryRefs
  }
}

export async function getMemoryCandidate(deps: MemoryCandidatesDeps, id: string): Promise<MemoryCandidateRecord | null> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const row = adapter.requireSqlite().prepare(`
      SELECT * FROM memory_candidates WHERE id = ?
    `).get(id) as any
    if (!row) return null
    return mapMemoryCandidateRow(row)
  } else {
    const result = await adapter.requirePostgres().query(`
      SELECT * FROM memory_candidates WHERE id = $1
    `, [id])
    if (result.rowCount === 0) return null
    return mapMemoryCandidateRow(result.rows[0])
  }
}

export async function listMemoryCandidates(deps: MemoryCandidatesDeps, filters: { workspaceId?: string; status?: string; distillRunId?: string; dreamRunId?: string }): Promise<MemoryCandidateRecord[]> {
  const adapter = deps.getAdapter()
  let sql = 'SELECT * FROM memory_candidates WHERE 1=1'
  const params: any[] = []
  const distillRunId = filters.distillRunId || filters.dreamRunId
  if (filters.workspaceId) {
    sql += adapter.engine === 'sqlite' ? ' AND workspace_id = ?' : ` AND workspace_id = $${params.length + 1}`
    params.push(filters.workspaceId)
  }
  if (filters.status) {
    sql += adapter.engine === 'sqlite' ? ' AND status = ?' : ` AND status = $${params.length + 1}`
    params.push(filters.status)
  }
  if (distillRunId) {
    sql += adapter.engine === 'sqlite' ? ' AND dream_run_id = ?' : ` AND dream_run_id = $${params.length + 1}`
    params.push(distillRunId)
  }
  sql += ' ORDER BY created_at DESC'

  if (adapter.engine === 'sqlite') {
    const rows = adapter.requireSqlite().prepare(sql).all(...params) as any[]
    return rows.map(mapMemoryCandidateRow)
  } else {
    const result = await adapter.requirePostgres().query(sql, params)
    return result.rows.map(mapMemoryCandidateRow)
  }
}

export async function updateMemoryCandidate(deps: MemoryCandidatesDeps, id: string, updates: any): Promise<MemoryCandidateRecord> {
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  const existing = await getMemoryCandidate(deps, id)
  if (!existing) throw new Error(`Memory candidate not found: ${id}`)

  const clauses: string[] = []
  const params: any[] = []

  if (updates.status) {
    if (updates.status !== existing.status) {
      if (existing.status !== 'candidate') {
        throw new Error(
          `Invalid transition: cannot move memory candidate from "${existing.status}" back to "${updates.status}". ` +
          `Terminal statuses cannot drift.`
        )
      }
      const allowedTerminal = ['accepted', 'rejected', 'superseded', 'expired']
      if (!allowedTerminal.includes(updates.status)) {
        throw new Error(`Invalid transition: cannot move memory candidate to "${updates.status}"`)
      }
    }

    clauses.push('status = ?')
    params.push(updates.status)
    if (updates.status !== existing.status && !updates.decidedAt) {
      clauses.push('decided_at = ?')
      params.push(now)
    }
  }
  if (updates.decidedBy) {
    clauses.push('decided_by = ?')
    params.push(updates.decidedBy)
  }
  if (updates.decidedAt) {
    clauses.push('decided_at = ?')
    params.push(updates.decidedAt)
  }
  if (updates.summary) {
    clauses.push('summary = ?')
    params.push(updates.summary)
  }
  if (updates.metadata) {
    clauses.push('metadata_json = ?')
    params.push(JSON.stringify(updates.metadata))
  }
  if (updates.appliedMemoryRefs) {
    clauses.push('applied_memory_refs_json = ?')
    params.push(JSON.stringify(updates.appliedMemoryRefs))
  }

  if (clauses.length === 0) return existing

  if (adapter.engine === 'sqlite') {
    const sql = `UPDATE memory_candidates SET ${clauses.join(', ')} WHERE id = ?`
    params.push(id)
    adapter.requireSqlite().prepare(sql).run(...params)
  } else {
    const pgClauses = clauses.map((c, i) => c.replace('?', `$${i + 1}`))
    const sql = `UPDATE memory_candidates SET ${pgClauses.join(', ')} WHERE id = $${params.length + 1}`
    params.push(id)
    await adapter.requirePostgres().query(sql, params)
  }

  return (await getMemoryCandidate(deps, id))!
}
