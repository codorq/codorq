import { ignorePostCommitEvidenceConflict, ignorePostCommitEvidenceConflictAsync } from './task-update-conflict.js'
import { sodExceptionFor } from './sod-exception.js'
import { assertReplacementStageIndependence, assertReplacementStageIndependenceAsync } from './replacement-lineage.js'
import { violatesStageSeparationOfDuties } from './task-stage-routing.js'
import { randomUUID, createHash } from 'node:crypto'
import { z } from 'zod'
import type pg from 'pg'
import type { StorageAdapter } from '../db/adapter.js'
import { type LiveEventType } from './event-bus.js'
import { isTerminalTaskStatus, type TaskStatus } from '../tasks/status.js'
import { withFindingStatePostgres, withFindingStateSqlite } from './finding-state-transaction.js'
import { pruneClosedFindingPostgres, pruneClosedFindingSqlite } from './finding-events.js'

// ---- Exported record interfaces ----

export interface ReviewFindingRecord {
  id: string
  workspaceId: string
  taskId: string
  authorAgentId: string
  severity: 'critical' | 'high' | 'medium' | 'low'
  category: 'bug' | 'risk' | 'test_gap' | 'design' | 'docs' | 'security'
  title: string
  detail: string
  filePath?: string
  line?: number
  proposedFix?: string
  status: 'open' | 'accepted' | 'rejected' | 'fixed'
  /**
   * Explicit author intent: does this finding require rework before the task may
   * advance? `undefined` means the author did not say, which is the entire
   * pre-existing population, and those fall back to the severity/category
   * heuristic in finding-routing.ts.
   */
  blocking?: boolean
  createdAt: string
  updatedAt: string
  upserted?: boolean
  dedupKey?: string
}

export interface QaResultRecord {
  id: string
  workspaceId: string
  taskId: string
  agentId: string
  outcome: 'pass' | 'fail'
  executedChecks: string[]
  failingChecks?: string[]
  notes?: string
  /** The full Git commit the QA run executed; absent on non-Git and legacy results. */
  candidateCommit?: string
  createdAt: string
}

// ---- Deps interface ----

export interface FindingsDeps {
  adapter: StorageAdapter
  namespace: string
  getWorkspaceById(id: string): { id: string } | null
  getWorkspaceByIdAsync(id: string): Promise<{ id: string } | null>
  getTaskById(id: string): { listId: string; status: TaskStatus; metadata?: Record<string, unknown> } | null
  getTaskByIdAsync(id: string): Promise<{ listId: string; status: TaskStatus; metadata?: Record<string, unknown> } | null>
  getAgentInstanceById(id: string): { workspaceId: string; status?: string; roles?: string[]; displayName?: string } | null
  getAgentInstanceByIdAsync(id: string): Promise<{ workspaceId: string; status?: string; roles?: string[]; displayName?: string } | null>
  validateQaResultActor?(workspaceId: string, taskId: string, agentId: string): void
  validateQaResultActorAsync?(workspaceId: string, taskId: string, agentId: string): Promise<void>
  recordTaskExecutionEvidence(taskId: string, source: 'review_finding' | 'qa_result', occurredAt?: string): void
  recordTaskExecutionEvidenceAsync(taskId: string, source: 'review_finding' | 'qa_result', occurredAt?: string): Promise<void>
  recordReviewFindingStatusTransition?(finding: ReviewFindingRecord, fromStatus: ReviewFindingRecord['status'], actorAgentId: string | undefined, occurredAt: string, generation?: string): void
  recordReviewFindingStatusTransitionAsync?(finding: ReviewFindingRecord, fromStatus: ReviewFindingRecord['status'], actorAgentId: string | undefined, occurredAt: string, generation?: string): Promise<void>
  recordReviewFindingOpened?(finding: ReviewFindingRecord, occurredAt: string): void
  recordReviewFindingOpenedAsync?(finding: ReviewFindingRecord, occurredAt: string): Promise<void>
  invalidateCaches(workspaceId: string): void
  publishLiveEvent(type: LiveEventType, workspaceId: string | undefined, payload: Record<string, unknown>): void
  logEvent(event: {
    action: string
    entity: string
    entityId?: string
    metadata?: Record<string, unknown>
  }): void
}

// ---- Schemas ----

export const ReviewFindingCreateInputSchema = z.object({
  id: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  authorAgentId: z.string().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  category: z.enum(['bug', 'risk', 'test_gap', 'design', 'docs', 'security']),
  title: z.string().min(1),
  detail: z.string().min(1),
  filePath: z.string().optional(),
  line: z.number().int().positive().optional(),
  proposedFix: z.string().optional(),
  status: z.enum(['open', 'accepted', 'rejected', 'fixed']).optional(),
  blocking: z.boolean().optional()
})

export const ReviewFindingUpdateInputSchema = z.object({
  id: z.string().min(1),
  actorAgentId: z.string().min(1).optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  category: z.enum(['bug', 'risk', 'test_gap', 'design', 'docs', 'security']).optional(),
  title: z.string().min(1).optional(),
  detail: z.string().min(1).optional(),
  proposedFix: z.string().optional(),
  status: z.enum(['open', 'accepted', 'rejected', 'fixed']).optional(),
  line: z.number().int().positive().optional(),
  filePath: z.string().optional(),
  blocking: z.boolean().optional()
})

export const QaResultAddInputSchema = z.object({
  id: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  outcome: z.enum(['pass', 'fail']),
  executedChecks: z.array(z.string().min(1)).min(1),
  failingChecks: z.array(z.string().min(1)).optional(),
  notes: z.string().optional(),
  candidateCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i, 'candidateCommit must be the full Git object ID the QA run executed').optional()
})

// ---- Row interfaces ----

interface ReviewFindingRow {
  id: string
  workspaceId: string
  taskId: string
  authorAgentId: string
  severity: 'critical' | 'high' | 'medium' | 'low'
  category: 'bug' | 'risk' | 'test_gap' | 'design' | 'docs' | 'security'
  title: string
  detail: string
  filePath: string | null
  line: number | null
  proposedFix: string | null
  status: 'open' | 'accepted' | 'rejected' | 'fixed'
  dedup_key: string | null
  blocking: number | boolean | null
  createdAt: string
  updatedAt: string
}

interface QaResultRow {
  id: string
  workspaceId: string
  taskId: string
  agentId: string
  outcome: 'pass' | 'fail'
  executedChecksJson: string
  failingChecksJson: string | null
  notes: string | null
  candidateCommit: string | null
  createdAt: string
}

// ---- Utilities ----

function parseJsonArray(input: string | null): unknown[] {
  if (!input) return []
  try {
    const parsed = JSON.parse(input)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function computeReviewFindingDedupKey(authorAgentId: string, title: string, workspaceId: string, taskId: string): string {
  const hash = createHash('sha256')
  hash.update(authorAgentId)
  hash.update('|')
  hash.update(title.trim().toLowerCase())
  hash.update('|')
  hash.update(workspaceId)
  hash.update('|')
  hash.update(taskId)
  return hash.digest('hex').slice(0, 32)
}

// ---- Row mappers ----

function toReviewFindingRecord(row: ReviewFindingRow): ReviewFindingRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    authorAgentId: row.authorAgentId,
    severity: row.severity,
    category: row.category,
    title: row.title,
    detail: row.detail,
    filePath: row.filePath || undefined,
    line: row.line || undefined,
    proposedFix: row.proposedFix || undefined,
    status: row.status,
    // NULL means the author did not state an intent; keep it undefined rather than
    // coercing to false, so routing can tell "said non-blocking" from "said nothing".
    blocking: row.blocking === null || row.blocking === undefined ? undefined : Boolean(row.blocking),
    dedupKey: row.dedup_key || undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function toQaResultRecord(row: QaResultRow): QaResultRecord {
  const executedChecks = parseJsonArray(row.executedChecksJson)
    .filter((value): value is string => typeof value === 'string')
  const failingChecks = parseJsonArray(row.failingChecksJson)
    .filter((value): value is string => typeof value === 'string')
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    agentId: row.agentId,
    outcome: row.outcome,
    executedChecks,
    failingChecks: failingChecks.length > 0 ? failingChecks : undefined,
    notes: row.notes || undefined,
    candidateCommit: row.candidateCommit || undefined,
    createdAt: row.createdAt
  }
}

// ---- Private getters ----

function getReviewFindingById(deps: FindingsDeps, findingId: string): ReviewFindingRecord | null {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('getReviewFindingById called synchronously on non-sqlite engine. Use getReviewFindingByIdAsync instead.')
  }
  const row = deps.adapter.requireSqlite().prepare(`
    SELECT id, workspace_id as workspaceId, task_id as taskId, author_agent_id as authorAgentId,
           severity, category, title, detail, file_path as filePath, line, proposed_fix as proposedFix,
           status, dedup_key, blocking, created_at as createdAt, updated_at as updatedAt
    FROM review_findings
    WHERE id = ?
  `).get(findingId) as ReviewFindingRow | undefined
  if (!row) return null
  return toReviewFindingRecord(row)
}

async function getReviewFindingByIdAsync(deps: FindingsDeps, findingId: string, client?: pg.PoolClient): Promise<ReviewFindingRecord | null> {
  if (deps.adapter.engine === 'sqlite') {
    return getReviewFindingById(deps, findingId)
  }
  const pool = client || deps.adapter.requirePostgres()
  const result = await pool.query<ReviewFindingRow>(
    `
    SELECT id, workspace_id as "workspaceId", task_id as "taskId", author_agent_id as "authorAgentId",
           severity, category, title, detail, file_path as "filePath", line, proposed_fix as "proposedFix",
           status, dedup_key, blocking,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
    FROM review_findings
    WHERE id = $1
    `,
    [findingId]
  )
  const row = result.rows[0]
  if (!row) return null
  return toReviewFindingRecord(row)
}

function getQaResultById(deps: FindingsDeps, resultId: string): QaResultRecord | null {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('getQaResultById called synchronously on non-sqlite engine. Use getQaResultByIdAsync instead.')
  }
  const row = deps.adapter.requireSqlite().prepare(`
    SELECT id, workspace_id as workspaceId, task_id as taskId, agent_id as agentId, outcome,
           executed_checks_json as executedChecksJson, failing_checks_json as failingChecksJson,
           notes, candidate_commit as candidateCommit, created_at as createdAt
    FROM qa_results
    WHERE id = ?
  `).get(resultId) as QaResultRow | undefined
  if (!row) return null
  return toQaResultRecord(row)
}

async function getQaResultByIdAsync(deps: FindingsDeps, resultId: string): Promise<QaResultRecord | null> {
  if (deps.adapter.engine === 'sqlite') {
    return getQaResultById(deps, resultId)
  }
  const pool = deps.adapter.requirePostgres()
  const result = await pool.query<QaResultRow>(
    `
    SELECT id, workspace_id as "workspaceId", task_id as "taskId", agent_id as "agentId", outcome,
           executed_checks_json as "executedChecksJson", failing_checks_json as "failingChecksJson",
           notes, candidate_commit as "candidateCommit", to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt"
    FROM qa_results
    WHERE id = $1
    `,
    [resultId]
  )
  const row = result.rows[0]
  if (!row) return null
  return toQaResultRecord(row)
}

// ---- Actionability filter helpers ----

function isFindingActionableForTask(
  deps: FindingsDeps,
  task: { listId: string; status: TaskStatus; metadata?: Record<string, unknown> } | null | undefined,
  workspaceId: string
): boolean {
  if (!task) return false
  if (isTerminalTaskStatus(task.status)) return false
  const taskWorkspaceId = typeof task.metadata?.workspaceId === 'string' ? task.metadata.workspaceId : undefined
  if (taskWorkspaceId) return taskWorkspaceId === workspaceId
  return task.listId === `${deps.namespace}::workspace-${workspaceId}`
}

function filterActionableFindings(
  deps: FindingsDeps,
  workspaceId: string,
  findings: ReviewFindingRecord[]
): ReviewFindingRecord[] {
  return findings.filter((finding) => {
    const task = deps.getTaskById(finding.taskId)
    return isFindingActionableForTask(deps, task, workspaceId)
  })
}

async function filterActionableFindingsAsync(
  deps: FindingsDeps,
  workspaceId: string,
  findings: ReviewFindingRecord[]
): Promise<ReviewFindingRecord[]> {
  const uniqueTaskIds = [...new Set(findings.map((f) => f.taskId).filter(Boolean))]
  const taskEntries = await Promise.all(
    uniqueTaskIds.map(async (taskId) => [taskId, await deps.getTaskByIdAsync(taskId)] as const)
  )
  const taskMap = new Map(taskEntries)
  return findings.filter((finding) => isFindingActionableForTask(deps, taskMap.get(finding.taskId), workspaceId))
}

// ---- Public functions ----

function deferredFindingEffects(deps: FindingsDeps, effects: Array<() => void>, generation: () => string | undefined): FindingsDeps {
  return {
    ...deps,
    recordReviewFindingOpened: (finding, at) => { effects.push(() => deps.recordReviewFindingOpened?.(finding, at)) },
    recordReviewFindingStatusTransition: (finding, from, actor, at) => { effects.push(() => deps.recordReviewFindingStatusTransition?.(finding, from, actor, at, generation())) },
    recordTaskExecutionEvidence: (taskId, source, at) => { effects.push(() => ignorePostCommitEvidenceConflict(() => deps.recordTaskExecutionEvidence(taskId, source, at), taskId)) },
    invalidateCaches: (workspaceId) => { effects.push(() => deps.invalidateCaches(workspaceId)) },
    publishLiveEvent: (type, workspaceId, payload) => { effects.push(() => deps.publishLiveEvent(type, workspaceId, payload)) },
    logEvent: (event) => { effects.push(() => deps.logEvent(event)) }
  }
}

export function createReviewFinding(deps: FindingsDeps, input: unknown): ReviewFindingRecord {
  const parsed = ReviewFindingCreateInputSchema.parse(input)
  const effects: Array<() => void> = []
  let committedGeneration: string | undefined
  const finding = withFindingStateSqlite(deps.adapter.requireSqlite(), parsed.taskId, (_db, generation, advance) => {
    const result = createReviewFindingInTransaction(deferredFindingEffects(deps, effects, () => committedGeneration), parsed)
    advance()
    committedGeneration = (BigInt(generation) + 1n).toString()
    return result
  })
  for (const effect of effects) effect()
  return finding
}

function createReviewFindingInTransaction(deps: FindingsDeps, input: unknown): ReviewFindingRecord {
  const parsed = ReviewFindingCreateInputSchema.parse(input)
  const workspace = deps.getWorkspaceById(parsed.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${parsed.workspaceId}`)
  const task = deps.getTaskById(parsed.taskId)
  if (!task) throw new Error(`Task not found: ${parsed.taskId}`)
  const taskWorkspaceId = typeof task.metadata?.workspaceId === 'string' ? task.metadata.workspaceId : undefined
  if (taskWorkspaceId && taskWorkspaceId !== parsed.workspaceId) {
    throw new Error(`Task ${parsed.taskId} belongs to workspace ${taskWorkspaceId}, not ${parsed.workspaceId}`)
  }
  const author = deps.getAgentInstanceById(parsed.authorAgentId)
  if (!author) throw new Error(`Agent instance not found: ${parsed.authorAgentId}`)
  if (author.workspaceId !== parsed.workspaceId) {
    throw new Error(`Agent instance ${parsed.authorAgentId} does not belong to workspace ${parsed.workspaceId}`)
  }

  if (task.status !== 'in_progress' || (parsed.status !== undefined && parsed.status !== 'open')) {
    assertReplacementStageIndependence(deps.adapter, parsed.workspaceId, parsed.authorAgentId, parsed.taskId, task.metadata, 'review_in_progress')
  }

  if (author.status !== undefined && author.status !== 'active') throw new Error('Review finding actor is not active in workspace')

  const dedupKey = computeReviewFindingDedupKey(parsed.authorAgentId, parsed.title, parsed.workspaceId, parsed.taskId)

  const existing = deps.adapter.requireSqlite().prepare(
    'SELECT id FROM review_findings WHERE workspace_id = ? AND task_id = ? AND dedup_key = ? AND status != ?'
  ).get(parsed.workspaceId, parsed.taskId, dedupKey, 'resolved') as { id: string } | undefined

  if (existing) {
    const updated = updateReviewFindingInTransaction(deps, {
      id: existing.id,
      severity: parsed.severity,
      category: parsed.category,
      detail: parsed.detail,
      filePath: parsed.filePath,
      line: parsed.line,
      proposedFix: parsed.proposedFix,
      // Must be forwarded. A create that dedups into an existing finding is still the
      // author stating an intent, and dropping it here silently reverted the caller to
      // the heuristic - reinstating the exact "my explicit blocking:false was ignored"
      // failure this task exists to remove, only on the second create instead of the
      // first. Omitted stays omitted: updateReviewFinding preserves the current value.
      blocking: parsed.blocking
    })
    return { ...updated, upserted: false }
  }

  const id = parsed.id || randomUUID()
  const now = new Date().toISOString()
  deps.adapter.requireSqlite().prepare(`
    INSERT INTO review_findings (
      id, workspace_id, task_id, author_agent_id, severity, category, title, detail,
      file_path, line, proposed_fix, status, dedup_key, blocking, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    parsed.workspaceId,
    parsed.taskId,
    parsed.authorAgentId,
    parsed.severity,
    parsed.category,
    parsed.title,
    parsed.detail,
    parsed.filePath || null,
    parsed.line || null,
    parsed.proposedFix || null,
    parsed.status || 'open',
    dedupKey,
    parsed.blocking === undefined ? null : (parsed.blocking ? 1 : 0),
    now,
    now
  )
  const finding = getReviewFindingById(deps, id)
  if (!finding) throw new Error(`Unable to load review finding: ${id}`)
  deps.recordReviewFindingOpened?.(finding, now)
  deps.recordTaskExecutionEvidence(parsed.taskId, 'review_finding', now)
  deps.invalidateCaches(finding.workspaceId)
  deps.publishLiveEvent('finding.created', finding.workspaceId, {
    findingId: finding.id,
    taskId: finding.taskId,
    severity: finding.severity,
    status: finding.status
  })
  deps.logEvent({ action: 'write', entity: 'review_finding', entityId: id, metadata: { workspaceId: parsed.workspaceId, taskId: parsed.taskId, severity: parsed.severity } })
  return { ...finding, upserted: true }
}

export async function createReviewFindingAsync(deps: FindingsDeps, input: unknown): Promise<ReviewFindingRecord> {
  if (deps.adapter.engine === 'sqlite') {
    return createReviewFinding(deps, input)
  }

  const parsed = ReviewFindingCreateInputSchema.parse(input)
  const effects: Array<() => Promise<void> | void> = []
  let committedGeneration: string | undefined
  const finding = await withFindingStatePostgres(deps.adapter.requirePostgres(), parsed.taskId, async (client, generation, advance) => {
    const result = await createReviewFindingInTransactionAsync(deferredFindingEffectsAsync(deps, effects, () => committedGeneration), parsed, client)
    await advance()
    committedGeneration = (BigInt(generation) + 1n).toString()
    return result
  })
  for (const effect of effects) await effect()
  return finding
}

function deferredFindingEffectsAsync(deps: FindingsDeps, effects: Array<() => Promise<void> | void>, generation: () => string | undefined): FindingsDeps {
  return {
    ...deps,
    recordReviewFindingOpenedAsync: async (finding, at) => { effects.push(() => deps.recordReviewFindingOpenedAsync?.(finding, at)) },
    recordReviewFindingStatusTransitionAsync: async (finding, from, actor, at) => { effects.push(() => deps.recordReviewFindingStatusTransitionAsync?.(finding, from, actor, at, generation())) },
    recordTaskExecutionEvidenceAsync: async (taskId, source, at) => { effects.push(() => ignorePostCommitEvidenceConflictAsync(() => deps.recordTaskExecutionEvidenceAsync(taskId, source, at), taskId)) },
    invalidateCaches: (workspaceId) => { effects.push(() => deps.invalidateCaches(workspaceId)) },
    publishLiveEvent: (type, workspaceId, payload) => { effects.push(() => deps.publishLiveEvent(type, workspaceId, payload)) },
    logEvent: (event) => { effects.push(() => deps.logEvent(event)) }
  }
}

async function createReviewFindingInTransactionAsync(deps: FindingsDeps, input: unknown, client: pg.PoolClient): Promise<ReviewFindingRecord> {

  const parsed = ReviewFindingCreateInputSchema.parse(input)
  const workspace = await deps.getWorkspaceByIdAsync(parsed.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${parsed.workspaceId}`)
  const task = await deps.getTaskByIdAsync(parsed.taskId)
  if (!task) throw new Error(`Task not found: ${parsed.taskId}`)
  const taskWorkspaceId = typeof task.metadata?.workspaceId === 'string' ? task.metadata.workspaceId : undefined
  if (taskWorkspaceId && taskWorkspaceId !== parsed.workspaceId) {
    throw new Error(`Task ${parsed.taskId} belongs to workspace ${taskWorkspaceId}, not ${parsed.workspaceId}`)
  }
  const author = await deps.getAgentInstanceByIdAsync(parsed.authorAgentId)
  if (!author) throw new Error(`Agent instance not found: ${parsed.authorAgentId}`)
  if (author.workspaceId !== parsed.workspaceId) {
    throw new Error(`Agent instance ${parsed.authorAgentId} does not belong to workspace ${parsed.workspaceId}`)
  }

  if (task.status !== 'in_progress' || (parsed.status !== undefined && parsed.status !== 'open')) {
    await assertReplacementStageIndependenceAsync(deps.adapter, parsed.workspaceId, parsed.authorAgentId, parsed.taskId, task.metadata, 'review_in_progress')
  }

  if (author.status !== undefined && author.status !== 'active') throw new Error('Review finding actor is not active in workspace')

  const dedupKey = computeReviewFindingDedupKey(parsed.authorAgentId, parsed.title, parsed.workspaceId, parsed.taskId)

  const pool = client
  const existingResult = await pool.query<{ id: string }>(
    `
    SELECT id
    FROM review_findings
    WHERE workspace_id = $1 AND task_id = $2 AND dedup_key = $3 AND status != $4
    LIMIT 1
    `,
    [parsed.workspaceId, parsed.taskId, dedupKey, 'resolved']
  )
  const existing = existingResult.rows[0]

  if (existing) {
    const updated = await updateReviewFindingInTransactionAsync(deps, {
      id: existing.id,
      severity: parsed.severity,
      category: parsed.category,
      detail: parsed.detail,
      filePath: parsed.filePath,
      line: parsed.line,
      proposedFix: parsed.proposedFix,
      // Must be forwarded. A create that dedups into an existing finding is still the
      // author stating an intent, and dropping it here silently reverted the caller to
      // the heuristic - reinstating the exact "my explicit blocking:false was ignored"
      // failure this task exists to remove, only on the second create instead of the
      // first. Omitted stays omitted: updateReviewFinding preserves the current value.
      blocking: parsed.blocking
    }, client)
    return { ...updated, upserted: false }
  }

  const id = parsed.id || randomUUID()
  const now = new Date().toISOString()
  await pool.query(
    `
    INSERT INTO review_findings (
      id, workspace_id, task_id, author_agent_id, severity, category, title, detail,
      file_path, line, proposed_fix, status, dedup_key, blocking, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
    `,
    [
      id,
      parsed.workspaceId,
      parsed.taskId,
      parsed.authorAgentId,
      parsed.severity,
      parsed.category,
      parsed.title,
      parsed.detail,
      parsed.filePath || null,
      parsed.line || null,
      parsed.proposedFix || null,
      parsed.status || 'open',
      dedupKey,
      parsed.blocking === undefined ? null : parsed.blocking,
      now,
      now
    ]
  )
  const finding = await getReviewFindingByIdAsync(deps, id, client)
  if (!finding) throw new Error(`Unable to load review finding: ${id}`)
  await deps.recordReviewFindingOpenedAsync?.(finding, now)
  await deps.recordTaskExecutionEvidenceAsync(parsed.taskId, 'review_finding', now)
  deps.invalidateCaches(finding.workspaceId)
  deps.publishLiveEvent('finding.created', finding.workspaceId, {
    findingId: finding.id,
    taskId: finding.taskId,
    severity: finding.severity,
    status: finding.status
  })
  deps.logEvent({
    action: 'write',
    entity: 'review_finding',
    entityId: id,
    metadata: { workspaceId: parsed.workspaceId, taskId: parsed.taskId, severity: parsed.severity }
  })
  return { ...finding, upserted: true }
}

/**
 * Resolving, unblocking or re-grading a finding is a review decision. The task's implementer may
 * add fix evidence to it, but deciding it is the reviewer's or the lead's (task fc02429e); a
 * finding the implementer filed on its own task stays its own to settle. Replacement identities are
 * covered by the lineage guard.
 */
function assertFindingDecisionIndependent(
  parsed: { status?: unknown; blocking?: unknown; severity?: unknown; category?: unknown },
  finding: ReviewFindingRecord,
  actor: { id: string; displayName?: string; roles?: string[] },
  taskMetadata: Record<string, unknown> | undefined
): void {
  const decision = parsed.status !== undefined || parsed.blocking !== undefined || parsed.severity !== undefined || parsed.category !== undefined
  if (!decision || finding.authorAgentId === actor.id || actor.roles?.includes('lead')) return
  if (violatesStageSeparationOfDuties(taskMetadata, 'review_in_progress', actor.id) === 'implementer_review') {
    throw new Error(`Agent ${actor.displayName || actor.id} cannot decide finding ${finding.id} on their own implementation of task ${finding.taskId}; the reviewer or the lead verifies it. Record fix evidence in the finding detail instead.`)
  }
}

export function updateReviewFinding(deps: FindingsDeps, input: unknown): ReviewFindingRecord {
  const parsed = ReviewFindingUpdateInputSchema.parse(input)
  const before = getReviewFindingById(deps, parsed.id)
  if (!before) throw new Error(`Review finding not found: ${parsed.id}`)
  const effects: Array<() => void> = []
  let committedGeneration: string | undefined
  const finding = withFindingStateSqlite(deps.adapter.requireSqlite(), before.taskId, (_db, generation, advance) => {
    const current = getReviewFindingById(deps, parsed.id)
    if (!current || current.taskId !== before.taskId) throw new Error(`Review finding changed task: ${parsed.id}`)
    const result = updateReviewFindingInTransaction(deferredFindingEffects(deps, effects, () => committedGeneration), parsed)
    advance()
    committedGeneration = (BigInt(generation) + 1n).toString()
    return result
  })
  for (const effect of effects) effect()
  return finding
}

function updateReviewFindingInTransaction(deps: FindingsDeps, input: unknown): ReviewFindingRecord {
  const parsed = ReviewFindingUpdateInputSchema.parse(input)
  const current = getReviewFindingById(deps, parsed.id)
  if (!current) throw new Error(`Review finding not found: ${parsed.id}`)
  if (parsed.actorAgentId) {
    const actor = deps.getAgentInstanceById(parsed.actorAgentId)
    if (!actor || actor.workspaceId !== current.workspaceId) {
      throw new Error(`Review finding actor does not belong to workspace ${current.workspaceId}: ${parsed.actorAgentId}`)
    }
    if (actor.status !== undefined && actor.status !== 'active') throw new Error('Review finding actor is not active in workspace')
    const task = deps.getTaskById(current.taskId)
    if (task) assertFindingDecisionIndependent(parsed, current, { ...actor, id: parsed.actorAgentId }, task.metadata)
    if (task && (parsed.status !== undefined || parsed.blocking !== undefined || parsed.severity !== undefined || parsed.category !== undefined || task.status === 'ready_for_review' || task.status === 'review_in_progress')) {
      assertReplacementStageIndependence(deps.adapter, current.workspaceId, parsed.actorAgentId, current.taskId, task.metadata, 'review_in_progress')
    }
  }
  const next = {
    severity: parsed.severity ?? current.severity,
    category: parsed.category ?? current.category,
    title: parsed.title ?? current.title,
    detail: parsed.detail ?? current.detail,
    proposedFix: parsed.proposedFix ?? current.proposedFix,
    status: parsed.status ?? current.status,
    line: parsed.line ?? current.line,
    filePath: parsed.filePath ?? current.filePath,
    blocking: parsed.blocking ?? current.blocking
  }

  const dedupKey = computeReviewFindingDedupKey(current.authorAgentId, next.title, current.workspaceId, current.taskId)

  const now = new Date().toISOString()
  deps.adapter.requireSqlite().prepare(`
    UPDATE review_findings
    SET severity = ?, category = ?, title = ?, detail = ?, proposed_fix = ?, status = ?, line = ?, file_path = ?, dedup_key = ?, blocking = ?, updated_at = ?
    WHERE id = ?
  `).run(
    next.severity,
    next.category,
    next.title,
    next.detail,
    next.proposedFix || null,
    next.status,
    next.line || null,
    next.filePath || null,
    dedupKey,
    next.blocking === undefined ? null : (next.blocking ? 1 : 0),
    now,
    parsed.id
  )
  const finding = getReviewFindingById(deps, parsed.id)
  if (!finding) throw new Error(`Unable to load review finding: ${parsed.id}`)
  if (current.status === 'open' && finding.status !== 'open') pruneClosedFindingSqlite(deps.adapter.requireSqlite(), finding)
  if (finding.status !== current.status) {
    deps.recordReviewFindingStatusTransition?.(finding, current.status, parsed.actorAgentId, now)
  }
  deps.invalidateCaches(finding.workspaceId)
  deps.publishLiveEvent('finding.updated', finding.workspaceId, {
    findingId: finding.id,
    taskId: finding.taskId,
    severity: finding.severity,
    status: finding.status
  })
  deps.logEvent({ action: 'write', entity: 'review_finding', entityId: parsed.id, metadata: { status: finding.status } })
  return { ...finding, upserted: false }
}

export async function updateReviewFindingAsync(deps: FindingsDeps, input: unknown): Promise<ReviewFindingRecord> {
  if (deps.adapter.engine === 'sqlite') {
    return updateReviewFinding(deps, input)
  }
  const parsed = ReviewFindingUpdateInputSchema.parse(input)
  const before = await getReviewFindingByIdAsync(deps, parsed.id)
  if (!before) throw new Error(`Review finding not found: ${parsed.id}`)
  const effects: Array<() => Promise<void> | void> = []
  let committedGeneration: string | undefined
  const finding = await withFindingStatePostgres(deps.adapter.requirePostgres(), before.taskId, async (client, generation, advance) => {
    const current = await getReviewFindingByIdAsync(deps, parsed.id, client)
    if (!current || current.taskId !== before.taskId) throw new Error(`Review finding changed task: ${parsed.id}`)
    const result = await updateReviewFindingInTransactionAsync(deferredFindingEffectsAsync(deps, effects, () => committedGeneration), parsed, client)
    await advance()
    committedGeneration = (BigInt(generation) + 1n).toString()
    return result
  })
  for (const effect of effects) await effect()
  return finding
}

async function updateReviewFindingInTransactionAsync(deps: FindingsDeps, input: unknown, client: pg.PoolClient): Promise<ReviewFindingRecord> {
  const parsed = ReviewFindingUpdateInputSchema.parse(input)
  const current = await getReviewFindingByIdAsync(deps, parsed.id, client)
  if (!current) throw new Error(`Review finding not found: ${parsed.id}`)
  if (parsed.actorAgentId) {
    const actor = await deps.getAgentInstanceByIdAsync(parsed.actorAgentId)
    if (!actor || actor.workspaceId !== current.workspaceId) {
      throw new Error(`Review finding actor does not belong to workspace ${current.workspaceId}: ${parsed.actorAgentId}`)
    }
    if (actor.status !== undefined && actor.status !== 'active') throw new Error('Review finding actor is not active in workspace')
    const task = await deps.getTaskByIdAsync(current.taskId)
    if (task) assertFindingDecisionIndependent(parsed, current, { ...actor, id: parsed.actorAgentId }, task.metadata)
    if (task && (parsed.status !== undefined || parsed.blocking !== undefined || parsed.severity !== undefined || parsed.category !== undefined || task.status === 'ready_for_review' || task.status === 'review_in_progress')) {
      await assertReplacementStageIndependenceAsync(deps.adapter, current.workspaceId, parsed.actorAgentId, current.taskId, task.metadata, 'review_in_progress')
    }
  }
  const next = {
    severity: parsed.severity ?? current.severity,
    category: parsed.category ?? current.category,
    title: parsed.title ?? current.title,
    detail: parsed.detail ?? current.detail,
    proposedFix: parsed.proposedFix ?? current.proposedFix,
    status: parsed.status ?? current.status,
    line: parsed.line ?? current.line,
    filePath: parsed.filePath ?? current.filePath,
    blocking: parsed.blocking ?? current.blocking
  }

  const dedupKey = computeReviewFindingDedupKey(current.authorAgentId, next.title, current.workspaceId, current.taskId)

  const now = new Date().toISOString()
  const pool = client
  await pool.query(
    `
    UPDATE review_findings
    SET severity = $1, category = $2, title = $3, detail = $4, proposed_fix = $5, status = $6, line = $7, file_path = $8, dedup_key = $9, blocking = $10, updated_at = $11
    WHERE id = $12
    `,
    [
      next.severity,
      next.category,
      next.title,
      next.detail,
      next.proposedFix || null,
      next.status,
      next.line || null,
      next.filePath || null,
      dedupKey,
      next.blocking === undefined ? null : next.blocking,
      now,
      parsed.id
    ]
  )
  const finding = await getReviewFindingByIdAsync(deps, parsed.id, client)
  if (!finding) throw new Error(`Unable to load review finding: ${parsed.id}`)
  if (current.status === 'open' && finding.status !== 'open') await pruneClosedFindingPostgres(client, finding)
  if (finding.status !== current.status) {
    await deps.recordReviewFindingStatusTransitionAsync?.(finding, current.status, parsed.actorAgentId, now)
  }
  deps.invalidateCaches(finding.workspaceId)
  deps.publishLiveEvent('finding.updated', finding.workspaceId, {
    findingId: finding.id,
    taskId: finding.taskId,
    severity: finding.severity,
    status: finding.status
  })
  deps.logEvent({ action: 'write', entity: 'review_finding', entityId: parsed.id, metadata: { status: finding.status } })
  return { ...finding, upserted: false }
}

export function listReviewFindings(
  deps: FindingsDeps,
  workspaceId: string,
  options: { taskId?: string; status?: ReviewFindingRecord['status']; scope?: 'raw' | 'actionable' } = {}
): ReviewFindingRecord[] {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('listReviewFindings called synchronously on non-sqlite engine. Use listReviewFindingsAsync instead.')
  }
  const rows = deps.adapter.requireSqlite().prepare(`
    SELECT id, workspace_id as workspaceId, task_id as taskId, author_agent_id as authorAgentId,
           severity, category, title, detail, file_path as filePath, line, proposed_fix as proposedFix,
           status, blocking, created_at as createdAt, updated_at as updatedAt
    FROM review_findings
    WHERE workspace_id = ?
    ORDER BY updated_at DESC
  `).all(workspaceId) as Array<ReviewFindingRow>
  const findings = rows
    .map(toReviewFindingRecord)
    .filter((row) => !options.taskId || row.taskId === options.taskId)
    .filter((row) => !options.status || row.status === options.status)
  return options.scope === 'actionable'
    ? filterActionableFindings(deps, workspaceId, findings)
    : findings
}

export async function listReviewFindingsAsync(
  deps: FindingsDeps,
  workspaceId: string,
  options: { taskId?: string; status?: ReviewFindingRecord['status']; scope?: 'raw' | 'actionable' } = {}
): Promise<ReviewFindingRecord[]> {
  if (deps.adapter.engine === 'sqlite') {
    return listReviewFindings(deps, workspaceId, options)
  }
  const pool = deps.adapter.requirePostgres()
  const result = await pool.query<ReviewFindingRow>(
    `
    SELECT id, workspace_id as "workspaceId", task_id as "taskId", author_agent_id as "authorAgentId",
           severity, category, title, detail, file_path as "filePath", line, proposed_fix as "proposedFix",
           status, blocking,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
    FROM review_findings
    WHERE workspace_id = $1
    ORDER BY updated_at DESC
    `,
    [workspaceId]
  )
  const findings = result.rows
    .map(toReviewFindingRecord)
    .filter((row) => !options.taskId || row.taskId === options.taskId)
    .filter((row) => !options.status || row.status === options.status)
  return options.scope === 'actionable'
    ? filterActionableFindingsAsync(deps, workspaceId, findings)
    : findings
}

export function addQaResult(deps: FindingsDeps, input: unknown): QaResultRecord {
  const parsed = QaResultAddInputSchema.parse(input)
  const workspace = deps.getWorkspaceById(parsed.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${parsed.workspaceId}`)
  const task = deps.getTaskById(parsed.taskId)
  if (!task) throw new Error(`Task not found: ${parsed.taskId}`)
  const taskWorkspaceId = typeof task.metadata?.workspaceId === 'string' ? task.metadata.workspaceId : undefined
  if (taskWorkspaceId && taskWorkspaceId !== parsed.workspaceId) {
    throw new Error(`Task ${parsed.taskId} belongs to workspace ${taskWorkspaceId}, not ${parsed.workspaceId}`)
  }
  const agent = deps.getAgentInstanceById(parsed.agentId)
  if (!agent) throw new Error(`Agent instance not found: ${parsed.agentId}`)
  if (agent.workspaceId !== parsed.workspaceId) {
    throw new Error(`Agent instance ${parsed.agentId} does not belong to workspace ${parsed.workspaceId}`)
  }
  deps.validateQaResultActor?.(parsed.workspaceId, parsed.taskId, parsed.agentId)
  const id = parsed.id || randomUUID()
  const now = new Date().toISOString()
  const db = deps.adapter.requireSqlite()
  db.transaction(() => {
    db.prepare(`
      INSERT INTO qa_results (
        id, workspace_id, task_id, agent_id, outcome, executed_checks_json, failing_checks_json, notes, candidate_commit, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      parsed.workspaceId,
      parsed.taskId,
      parsed.agentId,
      parsed.outcome,
      JSON.stringify(parsed.executedChecks),
      parsed.failingChecks ? JSON.stringify(parsed.failingChecks) : null,
      [parsed.notes, sodExceptionFor(task.metadata, 'qa_in_progress', parsed.agentId) ? `SoD exception used (not independent): ${JSON.stringify(sodExceptionFor(task.metadata, 'qa_in_progress', parsed.agentId))}` : undefined].filter(Boolean).join('\n') || null,
      parsed.candidateCommit?.toLowerCase() ?? null,
      now
    )
    db.prepare(`
      INSERT INTO task_events (list_id, task_id, event_type, actor_agent_id, payload_json, created_at)
      SELECT list_id, id, 'qa_result_recorded', ?, ?, ? FROM tasks WHERE id = ?
    `).run(parsed.agentId, JSON.stringify({ qaResultId: id }), now, parsed.taskId)
  }).immediate()
  const result = getQaResultById(deps, id)
  if (!result) throw new Error(`Unable to load QA result: ${id}`)
  ignorePostCommitEvidenceConflict(() => deps.recordTaskExecutionEvidence(parsed.taskId, 'qa_result', now), parsed.taskId)
  deps.invalidateCaches(result.workspaceId)
  deps.publishLiveEvent('qa.added', result.workspaceId, {
    qaResultId: result.id,
    taskId: result.taskId,
    agentId: result.agentId,
    outcome: result.outcome
  })
  deps.logEvent({ action: 'write', entity: 'qa_result', entityId: id, metadata: { workspaceId: parsed.workspaceId, taskId: parsed.taskId, outcome: parsed.outcome } })
  return result
}

export async function addQaResultAsync(deps: FindingsDeps, input: unknown): Promise<QaResultRecord> {
  if (deps.adapter.engine === 'sqlite') {
    return addQaResult(deps, input)
  }
  const parsed = QaResultAddInputSchema.parse(input)
  const workspace = await deps.getWorkspaceByIdAsync(parsed.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${parsed.workspaceId}`)
  const task = await deps.getTaskByIdAsync(parsed.taskId)
  if (!task) throw new Error(`Task not found: ${parsed.taskId}`)
  const taskWorkspaceId = typeof task.metadata?.workspaceId === 'string' ? task.metadata.workspaceId : undefined
  if (taskWorkspaceId && taskWorkspaceId !== parsed.workspaceId) {
    throw new Error(`Task ${parsed.taskId} belongs to workspace ${taskWorkspaceId}, not ${parsed.workspaceId}`)
  }
  const agent = await deps.getAgentInstanceByIdAsync(parsed.agentId)
  if (!agent) throw new Error(`Agent instance not found: ${parsed.agentId}`)
  if (agent.workspaceId !== parsed.workspaceId) {
    throw new Error(`Agent instance ${parsed.agentId} does not belong to workspace ${parsed.workspaceId}`)
  }
  await deps.validateQaResultActorAsync?.(parsed.workspaceId, parsed.taskId, parsed.agentId)
  const id = parsed.id || randomUUID()
  const now = new Date().toISOString()
  const pool = deps.adapter.requirePostgres()
  await pool.query(
    `
    WITH source_task AS (
      SELECT id, list_id FROM tasks WHERE id = $3 FOR UPDATE
    ), recorded AS (
      INSERT INTO qa_results (
        id, workspace_id, task_id, agent_id, outcome, executed_checks_json, failing_checks_json, notes, candidate_commit, created_at
      ) SELECT $1, $2, id, $4, $5, $6, $7, $8, $9, $10 FROM source_task RETURNING id
    )
    INSERT INTO task_events (list_id, task_id, event_type, actor_agent_id, payload_json, created_at)
    SELECT source_task.list_id, source_task.id, 'qa_result_recorded', $4, $11, $10
    FROM source_task CROSS JOIN recorded
    `,
    [
      id,
      parsed.workspaceId,
      parsed.taskId,
      parsed.agentId,
      parsed.outcome,
      JSON.stringify(parsed.executedChecks),
      parsed.failingChecks ? JSON.stringify(parsed.failingChecks) : null,
      [parsed.notes, sodExceptionFor(task.metadata, 'qa_in_progress', parsed.agentId) ? `SoD exception used (not independent): ${JSON.stringify(sodExceptionFor(task.metadata, 'qa_in_progress', parsed.agentId))}` : undefined].filter(Boolean).join('\n') || null,
      parsed.candidateCommit?.toLowerCase() ?? null,
      now,
      JSON.stringify({ qaResultId: id })
    ]
  )
  const result = await getQaResultByIdAsync(deps, id)
  if (!result) throw new Error(`Unable to load QA result: ${id}`)
  await ignorePostCommitEvidenceConflictAsync(() => deps.recordTaskExecutionEvidenceAsync(parsed.taskId, 'qa_result', now), parsed.taskId)
  deps.invalidateCaches(result.workspaceId)
  deps.publishLiveEvent('qa.added', result.workspaceId, {
    qaResultId: result.id,
    taskId: result.taskId,
    agentId: result.agentId,
    outcome: result.outcome
  })
  deps.logEvent({ action: 'write', entity: 'qa_result', entityId: id, metadata: { workspaceId: parsed.workspaceId, taskId: parsed.taskId, outcome: parsed.outcome } })
  return result
}

export function listQaResults(
  deps: FindingsDeps,
  workspaceId: string,
  options: { taskId?: string; limit?: number } = {}
): QaResultRecord[] {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('listQaResults called synchronously on non-sqlite engine. Use listQaResultsAsync instead.')
  }
  const rows = deps.adapter.requireSqlite().prepare(`
    SELECT id, workspace_id as workspaceId, task_id as taskId, agent_id as agentId, outcome,
           executed_checks_json as executedChecksJson, failing_checks_json as failingChecksJson,
           notes, candidate_commit as candidateCommit, created_at as createdAt
    FROM qa_results
    WHERE workspace_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(workspaceId, options.limit || 100) as Array<QaResultRow>
  return rows
    .map(toQaResultRecord)
    .filter((row) => !options.taskId || row.taskId === options.taskId)
}

export async function listQaResultsAsync(
  deps: FindingsDeps,
  workspaceId: string,
  options: { taskId?: string; limit?: number } = {}
): Promise<QaResultRecord[]> {
  if (deps.adapter.engine === 'sqlite') {
    return listQaResults(deps, workspaceId, options)
  }
  const pool = deps.adapter.requirePostgres()
  const result = await pool.query<QaResultRow>(
    `
    SELECT id, workspace_id as "workspaceId", task_id as "taskId", agent_id as "agentId", outcome,
           executed_checks_json as "executedChecksJson", failing_checks_json as "failingChecksJson",
           notes, candidate_commit as "candidateCommit", to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt"
    FROM qa_results
    WHERE workspace_id = $1 ${options.taskId ? 'AND task_id = $3' : ''}
    ORDER BY created_at DESC
    LIMIT $2
    `,
    options.taskId ? [workspaceId, options.limit || 100, options.taskId] : [workspaceId, options.limit || 100]
  )
  return result.rows.map(toQaResultRecord)
}

export async function listLatestQaResultsForTasksAsync(
  deps: FindingsDeps,
  workspaceId: string
): Promise<Map<string, QaResultRecord>> {
  const results = new Map<string, QaResultRecord>()
  if (deps.adapter.engine === 'sqlite') {
    const rows = deps.adapter.requireSqlite().prepare(`
      SELECT q1.id, q1.workspace_id as workspaceId, q1.task_id as taskId, q1.agent_id as agentId,
             q1.outcome, q1.executed_checks_json as executedChecksJson,
             q1.failing_checks_json as failingChecksJson, q1.notes, q1.candidate_commit as candidateCommit, q1.created_at as createdAt
      FROM qa_results q1
      INNER JOIN (
          SELECT task_id, MAX(created_at) as max_created_at
          FROM qa_results
          WHERE workspace_id = ?
          GROUP BY task_id
      ) q2 ON q1.task_id = q2.task_id AND q1.created_at = q2.max_created_at
      WHERE q1.workspace_id = ?
    `).all(workspaceId, workspaceId) as QaResultRow[]
    for (const row of rows) {
      results.set(row.taskId, toQaResultRecord(row))
    }
  } else {
    const pool = deps.adapter.requirePostgres()
    const result = await pool.query<QaResultRow>(
      `
      SELECT DISTINCT ON (task_id) id, workspace_id as "workspaceId", task_id as "taskId", agent_id as "agentId", outcome,
             executed_checks_json as "executedChecksJson", failing_checks_json as "failingChecksJson",
             notes, candidate_commit as "candidateCommit", to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt"
      FROM qa_results
      WHERE workspace_id = $1
      ORDER BY task_id, created_at DESC
      `,
      [workspaceId]
    )
    for (const row of result.rows) {
      results.set(row.taskId, toQaResultRecord(row))
    }
  }
  return results
}
