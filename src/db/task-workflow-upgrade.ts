import { createHash, randomUUID } from 'node:crypto'
import type pg from 'pg'
import type Database from 'better-sqlite3'
import {
  nextActionForAmbiguity,
  planTaskWorkflowMapping,
  TASK_WORKFLOW_MAPPING_VERSION,
  type PlannedDeliveryRequest,
  type PlannedTaskWorkflowMapping,
  type TaskWorkflowMappingState,
  type UpgradeSourceEvidence,
  type UpgradeSourceTask
} from '../tasks/workflow-upgrade.js'

// Applies the five-phase mapping to an existing installation. Existing task rows, findings, QA
// results, events, dependencies and receipts are read, never written. The only task rows it adds
// are linked delivery tasks for proven tested Git work, created held so they never dispatch until
// an operator or lead clears the hold. Each task is mapped in its own transaction, keyed by an
// evidence fingerprint, so an interrupted run resumes and an unchanged second run is a no-op.

type Engine = 'postgres' | 'sqlite'
type Row = Record<string, unknown>

interface Executor {
  all(sql: string, params?: unknown[]): Promise<Row[]>
  run(sql: string, params?: unknown[]): Promise<void>
}

export interface TaskWorkflowUpgradeException {
  taskId: string
  workspaceId: string | null
  status: string
  state: TaskWorkflowMappingState
  ambiguity: string
  nextAction: string
}

export interface TaskWorkflowUpgradeReport {
  mode: 'dry_run' | 'apply'
  mappingVersion: string
  runId: string | null
  scanned: number
  alreadyMapped: number
  newlyMapped: number
  /** Current state of every scanned task, whether mapped by this run or an earlier one. */
  states: Record<TaskWorkflowMappingState, number>
  /** Linked delivery tasks created or found by this run; a dry run counts the ones it would create. */
  deliveryTasks: { created: number; linked: number }
  /** Every scanned task whose current mapping is held or needs claim recovery. */
  exceptions: TaskWorkflowUpgradeException[]
}

const TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS task_workflow_upgrade_runs (
    id TEXT PRIMARY KEY,
    mapping_version TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    summary_json TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS task_delivery_links (
    source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    candidate_commit TEXT NOT NULL,
    delivery_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
    qa_result_id TEXT NOT NULL,
    mapping_version TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (source_task_id, candidate_commit)
  )`,
  `CREATE TABLE IF NOT EXISTS task_workflow_mappings (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    mapping_version TEXT NOT NULL,
    source_fingerprint TEXT NOT NULL,
    source_updated_at TEXT NOT NULL,
    source_status TEXT NOT NULL,
    workspace_id TEXT,
    state TEXT NOT NULL,
    lifecycle_phase TEXT,
    translation_json TEXT,
    ambiguity TEXT,
    delivery_task_id TEXT,
    run_id TEXT NOT NULL,
    mapped_at TEXT NOT NULL,
    PRIMARY KEY (task_id, mapping_version, source_fingerprint)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_task_workflow_mappings_task ON task_workflow_mappings(task_id, mapping_version, mapped_at)'
]

// Postgres returns TIMESTAMPTZ columns as Date objects; mappings compare them as ISO text.
function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value)
}

function sqliteExecutor(db: Database.Database): Executor {
  return {
    async all(sql, params = []) { return db.prepare(sql).all(...params) as Row[] },
    async run(sql, params = []) { db.prepare(sql).run(...params) }
  }
}

function postgresExecutor(client: pg.Pool | pg.PoolClient): Executor {
  const numbered = (sql: string) => { let index = 0; return sql.replace(/\?/g, () => `$${++index}`) }
  return {
    async all(sql, params = []) { return (await client.query(numbered(sql), params)).rows as Row[] },
    async run(sql, params = []) { await client.query(numbered(sql), params) }
  }
}

async function tablesExist(executor: Executor, engine: Engine): Promise<boolean> {
  const rows = engine === 'postgres'
    ? await executor.all("SELECT to_regclass('task_workflow_mappings') IS NOT NULL AND to_regclass('task_delivery_links') IS NOT NULL AS present")
    : await executor.all("SELECT COUNT(*) AS present FROM sqlite_master WHERE type = 'table' AND name IN ('task_workflow_mappings', 'task_delivery_links')")
  return engine === 'postgres' ? rows[0]?.present === true : Number(rows[0]?.present) === 2
}

// A dry run may read a database whose earlier migrations are still pending: 0.5.x lacks
// qa_results.candidate_commit and 0.4.0 also lacks tasks.release_id. Those values are then unrecorded.
async function hasColumn(executor: Executor, engine: Engine, table: string, column: string): Promise<boolean> {
  const rows = engine === 'postgres'
    ? await executor.all('SELECT 1 AS present FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?', [table, column])
    : await executor.all('SELECT 1 AS present FROM pragma_table_info(?) WHERE name = ?', [table, column])
  return rows.length > 0
}

function parseMetadata(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || !value) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

interface LoadedTask {
  row: Row
  task: UpgradeSourceTask
  evidence: UpgradeSourceEvidence
  deliveryTaskId: string | null
  fingerprint: string
}

interface LoadOptions { lock: boolean; links: boolean; columns: SourceColumns }

/** Columns that later migrations add and a pre-upgrade (dry-run) schema may still lack. */
interface SourceColumns { qaCandidate: boolean; releaseId: boolean }

async function loadTask(executor: Executor, engine: Engine, taskId: string, options: LoadOptions): Promise<LoadedTask | null> {
  const rows = await executor.all(
    `SELECT id, list_id, title, status, updated_at, metadata_json, ${options.columns.releaseId ? 'release_id' : 'NULL AS release_id'} FROM tasks WHERE id = ?${options.lock && engine === 'postgres' ? ' FOR UPDATE' : ''}`,
    [taskId]
  )
  const row = rows[0]
  if (!row) return null
  const findings = await executor.all(
    'SELECT id, status, blocking, severity, category, title, detail, proposed_fix, updated_at FROM review_findings WHERE task_id = ? ORDER BY id', [taskId]
  )
  const qaResults = await executor.all(
    `SELECT id, outcome, ${options.columns.qaCandidate ? 'candidate_commit' : 'NULL AS candidate_commit'}, created_at FROM qa_results WHERE task_id = ? ORDER BY id`, [taskId]
  )
  const link = options.links
    ? (await executor.all(
      'SELECT l.delivery_task_id FROM task_delivery_links l JOIN tasks d ON d.id = l.delivery_task_id WHERE l.source_task_id = ? ORDER BY l.created_at DESC, l.delivery_task_id', [taskId]
    ))[0]
    : undefined
  const deliveryTaskId = link ? String(link.delivery_task_id) : null
  const task: UpgradeSourceTask = {
    id: String(row.id),
    listId: String(row.list_id),
    status: String(row.status),
    updatedAt: iso(row.updated_at),
    metadata: parseMetadata(row.metadata_json)
  }
  const evidence: UpgradeSourceEvidence = {
    findings: findings.map(finding => ({
      id: String(finding.id),
      status: finding.status as 'open',
      blocking: finding.blocking === null || finding.blocking === undefined ? undefined : Boolean(Number(finding.blocking)),
      severity: finding.severity as 'low',
      category: finding.category as 'risk',
      title: String(finding.title ?? ''),
      detail: String(finding.detail ?? ''),
      proposedFix: finding.proposed_fix ? String(finding.proposed_fix) : undefined
    })),
    qaResults: qaResults.map(result => ({
      id: String(result.id),
      outcome: String(result.outcome),
      candidateCommit: result.candidate_commit ? String(result.candidate_commit) : null,
      createdAt: iso(result.created_at)
    }))
  }
  // Everything the plan reads. Evidence-only reconciliation (a new finding or QA result, which
  // does not touch tasks.updated_at) therefore produces a new mapping instead of a skipped one.
  const fingerprint = createHash('sha256').update(JSON.stringify([
    task.status, task.updatedAt, row.metadata_json ?? null, deliveryTaskId,
    findings.map(finding => [finding.id, finding.status, finding.blocking ?? null, iso(finding.updated_at)]),
    qaResults.map(result => [result.id, result.outcome, result.candidate_commit ?? null, iso(result.created_at)])
  ])).digest('hex')
  return { row, task, evidence, deliveryTaskId, fingerprint }
}

async function existingMapping(executor: Executor, taskId: string, fingerprint: string): Promise<Row | null> {
  const rows = await executor.all(
    'SELECT source_status, workspace_id, state, ambiguity FROM task_workflow_mappings WHERE task_id = ? AND mapping_version = ? AND source_fingerprint = ?',
    [taskId, TASK_WORKFLOW_MAPPING_VERSION, fingerprint]
  )
  return rows[0] ?? null
}

/** Stable id per source task and candidate, so concurrent or repeated upgrades converge on one task. */
export function deliveryTaskIdFor(sourceTaskId: string, candidateCommit: string): string {
  const hex = createHash('sha256').update(`codorq:delivery:${sourceTaskId}:${candidateCommit}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function deliveryTaskMetadata(source: LoadedTask, workspaceId: string, request: PlannedDeliveryRequest): Record<string, unknown> {
  const sourceMetadata = source.task.metadata
  const namespace = typeof sourceMetadata.namespace === 'string' ? sourceMetadata.namespace : source.task.listId.split('::workspace-')[0]
  return {
    workspaceId,
    namespace,
    kind: 'release_coordination',
    requiredRoles: ['dev'],
    ...(typeof sourceMetadata.parentTaskId === 'string' ? { parentTaskId: sourceMetadata.parentTaskId } : {}),
    ...(typeof sourceMetadata.summaryTaskId === 'string' ? { summaryTaskId: sourceMetadata.summaryTaskId } : {}),
    relatedTasks: [source.task.id],
    acceptanceCriteria: [
      `The accepted candidate ${request.candidateCommit} of task ${source.task.id} is integrated, pushed and passes its required hosted checks, with receipts recorded on that task`,
      'Installation or release follows the existing delivery gates; nothing is recorded as delivered without its receipt'
    ],
    testPlan: [
      'Follow the existing serial integration lane and delivery receipt path for the source task',
      'Verify each receipt against the accepted candidate before closing'
    ],
    evidence: {
      deliveryFor: {
        sourceTaskId: source.task.id,
        candidateCommit: request.candidateCommit,
        qaResultId: request.qaResultId,
        integrationOwnerAgentId: request.integrationOwnerAgentId,
        existingReceiptKeys: request.existingReceiptKeys,
        createdBy: `workflow_upgrade:${TASK_WORKFLOW_MAPPING_VERSION}`
      }
    }
  }
}

/**
 * Create or find the held delivery task for a proven tested Git row. Returns null when it cannot
 * be represented safely, which leaves the source row held as tested_delivery_unlinked.
 */
async function deliveryTaskRepresentable(executor: Executor, source: LoadedTask, plan: PlannedTaskWorkflowMapping): Promise<boolean> {
  const request = plan.deliveryRequest
  if (!request || !plan.workspaceId) return false
  if (!(await executor.all('SELECT id FROM workspaces WHERE id = ?', [plan.workspaceId])).length) return false
  const existing = await executor.all('SELECT list_id FROM tasks WHERE id = ?', [deliveryTaskIdFor(source.task.id, request.candidateCommit)])
  return !existing.length || existing[0].list_id === source.task.listId
}

async function linkDeliveryTask(executor: Executor, source: LoadedTask, plan: PlannedTaskWorkflowMapping, now: string): Promise<{ id: string; created: boolean } | null> {
  const request = plan.deliveryRequest
  if (!request || !plan.workspaceId || !await deliveryTaskRepresentable(executor, source, plan)) return null
  const id = deliveryTaskIdFor(source.task.id, request.candidateCommit)
  const existing = await executor.all('SELECT id FROM tasks WHERE id = ?', [id])
  const title = `Deliver: ${String(source.row.title ?? source.task.id)}`.slice(0, 200)
  await executor.run(
    `INSERT INTO tasks (id, list_id, title, description, status, priority, complexity, created_at, updated_at, metadata_json, release_id, release_execution)
     VALUES (?, ?, ?, ?, 'ready', 2, 1, ?, ?, ?, ?, 'hold') ON CONFLICT (id) DO NOTHING`,
    [id, source.task.listId, title,
      `Separately tracked delivery for task ${source.task.id}, created when this installation was upgraded to the five-phase model. Development of that task passed review and QA on candidate ${request.candidateCommit} (QA result ${request.qaResultId}). Integration, push, hosted checks and installation have NOT been recorded by this task; existing receipts stay on the source task. It is held from dispatch until an operator or lead clears the hold.`,
      now, now, JSON.stringify(deliveryTaskMetadata(source, plan.workspaceId, request)), source.row.release_id ?? null]
  )
  await executor.run(
    `INSERT INTO task_delivery_links (source_task_id, candidate_commit, delivery_task_id, qa_result_id, mapping_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (source_task_id, candidate_commit) DO NOTHING`,
    [source.task.id, request.candidateCommit, id, request.qaResultId, TASK_WORKFLOW_MAPPING_VERSION, now]
  )
  const link = await executor.all('SELECT delivery_task_id FROM task_delivery_links WHERE source_task_id = ? AND candidate_commit = ?', [source.task.id, request.candidateCommit])
  const linkedId = String(link[0].delivery_task_id)
  return { id: linkedId, created: !existing.length && linkedId === id }
}

async function insertMapping(executor: Executor, loaded: LoadedTask, plan: PlannedTaskWorkflowMapping, runId: string, now: string): Promise<void> {
  await executor.run(
    `INSERT INTO task_workflow_mappings (task_id, mapping_version, source_fingerprint, source_updated_at, source_status, workspace_id, state, lifecycle_phase, translation_json, ambiguity, delivery_task_id, run_id, mapped_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (task_id, mapping_version, source_fingerprint) DO NOTHING`,
    [plan.taskId, TASK_WORKFLOW_MAPPING_VERSION, loaded.fingerprint, plan.sourceUpdatedAt, plan.sourceStatus, plan.workspaceId, plan.state, plan.phase,
      plan.translation ? JSON.stringify(plan.translation) : null, plan.ambiguity, plan.translation?.delivery.taskId ?? null, runId, now]
  )
}

type TaskOutcome =
  | { kind: 'already'; state: TaskWorkflowMappingState; ambiguity: string | null; status: string; workspaceId: string | null }
  | { kind: 'mapped'; plan: PlannedTaskWorkflowMapping; delivery: 'created' | 'linked' | null }

async function applyOne(executor: Executor, engine: Engine, taskId: string, runId: string, now: () => string, columns: SourceColumns): Promise<TaskOutcome | null> {
  const loaded = await loadTask(executor, engine, taskId, { lock: true, links: true, columns })
  if (!loaded) return null
  const existing = await existingMapping(executor, taskId, loaded.fingerprint)
  if (existing) {
    return { kind: 'already', state: existing.state as TaskWorkflowMappingState, ambiguity: existing.ambiguity ? String(existing.ambiguity) : null, status: String(existing.source_status), workspaceId: existing.workspace_id ? String(existing.workspace_id) : null }
  }
  let plan = planTaskWorkflowMapping(loaded.task, loaded.evidence, { deliveryTaskId: loaded.deliveryTaskId })
  let delivery: 'created' | 'linked' | null = loaded.deliveryTaskId && plan.translation?.delivery.taskId ? 'linked' : null
  if (plan.deliveryRequest) {
    const timestamp = now()
    const linked = await linkDeliveryTask(executor, loaded, plan, timestamp)
    if (linked) {
      plan = planTaskWorkflowMapping(loaded.task, loaded.evidence, { deliveryTaskId: linked.id })
      delivery = linked.created ? 'created' : 'linked'
      const reloaded = { ...loaded, deliveryTaskId: linked.id }
      reloaded.fingerprint = (await loadTask(executor, engine, taskId, { lock: false, links: true, columns }))!.fingerprint
      await insertMapping(executor, reloaded, plan, runId, timestamp)
      // The new delivery task is mapped in the same transaction, so a second run stays a no-op.
      const deliveryLoaded = await loadTask(executor, engine, linked.id, { lock: false, links: true, columns })
      if (deliveryLoaded && !await existingMapping(executor, linked.id, deliveryLoaded.fingerprint)) {
        await insertMapping(executor, deliveryLoaded, planTaskWorkflowMapping(deliveryLoaded.task, deliveryLoaded.evidence), runId, timestamp)
      }
      return { kind: 'mapped', plan, delivery }
    }
  }
  await insertMapping(executor, loaded, plan, runId, now())
  return { kind: 'mapped', plan, delivery }
}

async function inTransaction<T>(engine: Engine, db: pg.Pool | Database.Database, work: (executor: Executor) => Promise<T>): Promise<T> {
  if (engine === 'sqlite') {
    const sqlite = db as Database.Database
    sqlite.exec('BEGIN IMMEDIATE')
    try {
      const result = await work(sqliteExecutor(sqlite))
      sqlite.exec('COMMIT')
      return result
    } catch (error) {
      if (sqlite.inTransaction) sqlite.exec('ROLLBACK')
      throw error
    }
  }
  const client = await (db as pg.Pool).connect()
  try {
    await client.query('BEGIN')
    const result = await work(postgresExecutor(client))
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export async function ensureTaskWorkflowUpgradeTables(engine: Engine, db: pg.Pool | Database.Database): Promise<void> {
  for (const sql of TABLE_SQL) {
    if (engine === 'postgres') await (db as pg.Pool).query(sql)
    else (db as Database.Database).exec(sql)
  }
}

/**
 * Map every task to the accepted five-phase model and report every task that is currently held
 * or needs claim recovery. With dryRun nothing is written, including the upgrade tables.
 */
export async function runTaskWorkflowUpgrade(
  engine: Engine,
  db: pg.Pool | Database.Database,
  options: { dryRun?: boolean; now?: () => string } = {}
): Promise<TaskWorkflowUpgradeReport> {
  const dryRun = options.dryRun === true
  const now = options.now ?? (() => new Date().toISOString())
  const reader = engine === 'postgres' ? postgresExecutor(db as pg.Pool) : sqliteExecutor(db as Database.Database)
  if (!dryRun) await ensureTaskWorkflowUpgradeTables(engine, db)
  const hasTables = dryRun ? await tablesExist(reader, engine) : true
  const columns: SourceColumns = {
    qaCandidate: await hasColumn(reader, engine, 'qa_results', 'candidate_commit'),
    releaseId: await hasColumn(reader, engine, 'tasks', 'release_id')
  }
  const ids = (await reader.all('SELECT id FROM tasks ORDER BY id')).map(row => String(row.id))
  // A fresh install has nothing to map, so it records no run and leaves the upgrade tables empty.
  const runId = dryRun || ids.length === 0 ? null : randomUUID()
  if (runId) {
    await reader.run('INSERT INTO task_workflow_upgrade_runs (id, mapping_version, started_at) VALUES (?, ?, ?)', [runId, TASK_WORKFLOW_MAPPING_VERSION, now()])
  }
  const report: TaskWorkflowUpgradeReport = {
    mode: dryRun ? 'dry_run' : 'apply',
    mappingVersion: TASK_WORKFLOW_MAPPING_VERSION,
    runId,
    scanned: 0,
    alreadyMapped: 0,
    newlyMapped: 0,
    states: { mapped: 0, claim_recovery_required: 0, held: 0, summary_excluded: 0 },
    deliveryTasks: { created: 0, linked: 0 },
    exceptions: []
  }
  const seen = new Set<string>()
  for (const taskId of ids) {
    if (seen.has(taskId)) continue
    const outcome: TaskOutcome | null = dryRun
      ? await (async () => {
        const loaded = await loadTask(reader, engine, taskId, { lock: false, links: hasTables, columns })
        if (!loaded) return null
        const existing = hasTables ? await existingMapping(reader, taskId, loaded.fingerprint) : null
        if (existing) {
          return { kind: 'already' as const, state: existing.state as TaskWorkflowMappingState, ambiguity: existing.ambiguity ? String(existing.ambiguity) : null, status: String(existing.source_status), workspaceId: existing.workspace_id ? String(existing.workspace_id) : null }
        }
        const plan = planTaskWorkflowMapping(loaded.task, loaded.evidence, { deliveryTaskId: loaded.deliveryTaskId })
        // Report what the apply would produce: a resolvable delivery request becomes a linked task.
        if (plan.deliveryRequest && await deliveryTaskRepresentable(reader, loaded, plan)) {
          const resolved = planTaskWorkflowMapping(loaded.task, loaded.evidence, { deliveryTaskId: deliveryTaskIdFor(taskId, plan.deliveryRequest.candidateCommit) })
          return { kind: 'mapped' as const, plan: resolved, delivery: 'created' as const }
        }
        return { kind: 'mapped' as const, plan, delivery: loaded.deliveryTaskId && plan.translation?.delivery.taskId ? 'linked' as const : null }
      })()
      : await inTransaction(engine, db, executor => applyOne(executor, engine, taskId, runId!, now, columns))
    if (outcome === null) continue
    seen.add(taskId)
    report.scanned += 1
    const current = outcome.kind === 'already'
      ? { state: outcome.state, ambiguity: outcome.ambiguity, status: outcome.status, workspaceId: outcome.workspaceId }
      : { state: outcome.plan.state, ambiguity: outcome.plan.ambiguity, status: outcome.plan.sourceStatus, workspaceId: outcome.plan.workspaceId }
    if (outcome.kind === 'already') report.alreadyMapped += 1
    else {
      report.newlyMapped += 1
      if (outcome.delivery) report.deliveryTasks[outcome.delivery] += 1
      // A delivery task created by this run is already mapped in its own transaction.
      if (outcome.delivery === 'created' && outcome.plan.translation?.delivery.taskId) seen.add(outcome.plan.translation.delivery.taskId)
    }
    report.states[current.state] += 1
    if (current.ambiguity) {
      report.exceptions.push({
        taskId,
        workspaceId: current.workspaceId,
        status: current.status,
        state: current.state,
        ambiguity: current.ambiguity,
        nextAction: nextActionForAmbiguity(current.ambiguity)
      })
    }
  }
  if (runId) {
    await reader.run('UPDATE task_workflow_upgrade_runs SET finished_at = ?, summary_json = ? WHERE id = ?', [now(), JSON.stringify(report), runId])
  }
  return report
}
