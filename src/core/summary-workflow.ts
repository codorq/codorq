// Summary-task-workflow domain: workflow state, living brief, and roster slots
// (service.ts split slice 5). promoteSummaryWorkflowGateHeldChildrenAsync stays in
// service.ts (task CRUD orchestration) and is reached via deps; the workspace-briefs
// aggregators that consume this domain also stay — do not move them here without a
// dedicated slice.
import { randomUUID } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'
import {
  normalizeWorkflowType,
  readWorkflowState,
  writeWorkflowState,
  type SummaryWorkflowState,
  type WorkflowRosterEntry
} from '../shared-workflow-state.js'
import { readStringValue, parseJsonObject } from './metadata-utils.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { TaskRecord } from './task-record-types.js'
import type { WorkspaceRecord } from './workspaces.js'

interface SummaryTaskWorkflowRow {
  summaryTaskId: string
  workspaceId: string
  workflow: string
  phase: string
  planStatus: string | null
  reviewStatus: string | null
  analysisStatus: string | null
  executionReady: number
  starterSpec: string | null
  starterTitle: string | null
  starterRosterJson: string | null
  livingBrief: string | null
  metadataJson: string | null
  createdAt: string
  updatedAt: string
}

interface SummaryTaskRosterSlotRow {
  id: string
  summaryTaskId: string
  workspaceId: string
  phase: string
  family: string
  role: string
  label: string | null
  status: string | null
  assignedAgentId: string | null
  lastMatchedAt: string | null
  intervalSec: number | null
  model: string | null
  profile: string | null
  metadataJson: string | null
  createdAt: string
  updatedAt: string
}

export interface SummaryTaskWorkflowRecord extends SummaryWorkflowState {
  summaryTaskId: string
  workspaceId: string
  livingBrief?: string
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface SummaryTaskRosterSlotRecord {
  id: string
  summaryTaskId: string
  workspaceId: string
  phase: string
  family: string
  role: string
  label?: string
  status: 'expected' | 'assigned' | 'active' | 'cleared'
  assignedAgentId?: string
  lastMatchedAt?: string
  intervalSec?: number
  model?: string
  profile?: string
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface SummaryWorkflowServiceEvent {
  action: string
  entity: string
  entityId?: string
  metadata?: Record<string, unknown>
}

export interface SummaryWorkflowDeps {
  getAdapter: () => StorageAdapter
  getSqliteDb: () => any
  getTaskById: (taskId: string) => TaskRecord | null
  getTaskByIdAsync: (taskId: string) => Promise<TaskRecord | null>
  getWorkspaceById: (workspaceId: string) => WorkspaceRecord | null
  getWorkspaceByIdAsync: (workspaceId: string) => Promise<WorkspaceRecord | null>
  getAgentInstanceById: (agentId: string) => AgentInstanceRecord | null
  getAgentInstanceByIdAsync: (agentId: string) => Promise<AgentInstanceRecord | null>
  getSessionById: (sessionId: string) => { updatedAt: string } | null
  isStaleTimestamp: (timestamp: string | undefined) => boolean
  writeTaskFileMirrorsForTask: (task: TaskRecord) => void
  writeTaskFileMirrorsForTaskAsync: (task: TaskRecord) => Promise<void>
  invalidateCaches: (workspaceId?: string) => void
  logEvent: (event: SummaryWorkflowServiceEvent) => void
  promoteSummaryWorkflowGateHeldChildrenAsync: (input: {
    workspaceId: string
    summaryTaskId: string
  }) => Promise<{ promotedTaskIds: string[] }>
}

export function toSummaryTaskWorkflowRecord(row: SummaryTaskWorkflowRow): SummaryTaskWorkflowRecord {
  return {
    summaryTaskId: row.summaryTaskId,
    workspaceId: row.workspaceId,
    workflow: normalizeWorkflowType(row.workflow),
    phase:
      row.phase === 'execution' || row.phase === 'review' || row.phase === 'analysis'
        ? row.phase
        : 'planning',
    planStatus:
      row.planStatus === 'not_started' ||
      row.planStatus === 'in_progress' ||
      row.planStatus === 'approved' ||
      row.planStatus === 'changes_required'
        ? row.planStatus
        : undefined,
    reviewStatus:
      row.reviewStatus === 'not_started' || row.reviewStatus === 'in_progress' || row.reviewStatus === 'complete'
        ? row.reviewStatus
        : undefined,
    analysisStatus:
      row.analysisStatus === 'not_started' ||
      row.analysisStatus === 'in_progress' ||
      row.analysisStatus === 'complete'
        ? row.analysisStatus
        : undefined,
    executionReady: row.executionReady === 1 || (row.executionReady as unknown) === true,
    starterSpec: row.starterSpec || undefined,
    starterTitle: row.starterTitle || undefined,
    starterRoster: parseWorkflowRoster(row.starterRosterJson),
    livingBrief: row.livingBrief || undefined,
    metadata: parseJsonObject(row.metadataJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function toSummaryTaskRosterSlotRecord(row: SummaryTaskRosterSlotRow): SummaryTaskRosterSlotRecord {
  return {
    id: row.id,
    summaryTaskId: row.summaryTaskId,
    workspaceId: row.workspaceId,
    phase: row.phase,
    family: row.family,
    role: row.role,
    label: row.label || undefined,
    status:
      row.status === 'assigned' || row.status === 'active' || row.status === 'cleared'
        ? row.status
        : 'expected',
    assignedAgentId: row.assignedAgentId || undefined,
    lastMatchedAt: row.lastMatchedAt || undefined,
    intervalSec: row.intervalSec || undefined,
    model: row.model || undefined,
    profile: row.profile || undefined,
    metadata: parseJsonObject(row.metadataJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function parseWorkflowRoster(raw: string | null): WorkflowRosterEntry[] | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    const roster = parsed
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
      .map((entry) => ({
        family: readStringValue(entry.family) || 'codex',
        role: readStringValue(entry.role) || 'dev',
        label: readStringValue(entry.label),
        intervalSec:
          typeof entry.intervalSec === 'string' || typeof entry.intervalSec === 'number'
            ? entry.intervalSec
            : undefined,
        model: readStringValue(entry.model),
        profile: readStringValue(entry.profile)
      }))
    return roster.length > 0 ? roster : undefined
  } catch {
    return undefined
  }
}

type WorkflowReadDeps = Pick<SummaryWorkflowDeps, 'getAdapter' | 'getSqliteDb'>
type WorkflowOwner = { id: string; metadata: Record<string, unknown> }

// Both engines and both public read paths use this same bounded hierarchy contract.
// Parents establish ancestry; an explicit summary must agree with its terminal root.
function* workflowOwnerRequests(taskId: string): Generator<string, WorkflowOwner | null, WorkflowOwner | null> {
  let node = yield taskId
  const workspaceId = readStringValue(node?.metadata.workspaceId)
  if (!workspaceId) return null
  const namespace = readStringValue(node?.metadata.namespace)
  const seen = new Set<string>()
  const summaries = new Set<string>()
  for (let depth = 0; node && depth < 128; depth += 1) {
    if (seen.has(node.id) || readStringValue(node.metadata.workspaceId) !== workspaceId ||
      readStringValue(node.metadata.namespace) !== namespace) return null
    seen.add(node.id)
    const parent = readStringValue(node.metadata.parentTaskId)
    const summary = readStringValue(node.metadata.summaryTaskId)
    if (parent === node.id) return null
    if (summary && summary !== node.id) summaries.add(summary)
    const next = parent || (summary !== node.id ? summary : undefined)
    if (!next) return [...summaries].every(id => id === node!.id) ? node : null
    node = yield next
  }
  return null
}

// A bounded credential read can supply the same hierarchy from one transaction query.
// Keep parent/summary agreement, cycles and depth semantics identical to legacy reads.
export function resolveSummaryWorkflowOwnerFromRows(taskId: string, rows: ReadonlyMap<string, WorkflowOwner>): WorkflowOwner | null {
  const walk = workflowOwnerRequests(taskId)
  let step = walk.next()
  while (!step.done) step = walk.next(rows.get(step.value) || null)
  return step.value
}

function resolveWorkflowOwner(deps: WorkflowReadDeps, taskId: string): WorkflowOwner | null {
  const walk = workflowOwnerRequests(taskId)
  let step = walk.next()
  while (!step.done) {
    const row = deps.getSqliteDb().prepare('SELECT id, metadata_json AS metadataJson FROM tasks WHERE id = ?').get(step.value) as { id: string; metadataJson: string | null } | undefined
    step = walk.next(row ? { id: row.id, metadata: parseJsonObject(row.metadataJson) || {} } : null)
  }
  return step.value
}

async function resolveWorkflowOwnerAsync(deps: WorkflowReadDeps, taskId: string): Promise<WorkflowOwner | null> {
  const walk = workflowOwnerRequests(taskId)
  let step = walk.next()
  while (!step.done) {
    const result = await deps.getAdapter().requirePostgres().query<{ id: string; metadataJson: string | null }>(
      'SELECT id, metadata_json AS "metadataJson" FROM tasks WHERE id = $1', [step.value])
    const row = result.rows[0]
    step = walk.next(row ? { id: row.id, metadata: parseJsonObject(row.metadataJson) || {} } : null)
  }
  return step.value
}

export function getSummaryWorkflowState(deps: WorkflowReadDeps, summaryTaskId: string, fallbackMetadata?: Record<string, unknown>): SummaryTaskWorkflowRecord | null {
  const owner = resolveWorkflowOwner(deps, summaryTaskId)
  if (!owner) return null
  const row = deps.getSqliteDb().prepare(`
    SELECT
      summary_task_id as summaryTaskId,
      workspace_id as workspaceId,
      workflow,
      phase,
      plan_status as planStatus,
      review_status as reviewStatus,
      analysis_status as analysisStatus,
      execution_ready as executionReady,
      starter_spec as starterSpec,
      starter_title as starterTitle,
      starter_roster_json as starterRosterJson,
      living_brief as livingBrief,
      metadata_json as metadataJson,
      created_at as createdAt,
      updated_at as updatedAt
    FROM summary_task_workflows
    WHERE summary_task_id = ? AND workspace_id = ?
  `).get(owner.id, readStringValue(owner.metadata.workspaceId)) as SummaryTaskWorkflowRow | undefined
  if (row) return toSummaryTaskWorkflowRecord(row)
  const metadata = owner.id === summaryTaskId
    ? (fallbackMetadata ? { ...fallbackMetadata, ...owner.metadata } : undefined)
    : owner.metadata
  const fallback = readWorkflowState(metadata)
  if (!fallback) return null
  const workspaceId = readStringValue(owner.metadata.workspaceId)
  if (!workspaceId) return null
  const now = new Date().toISOString()
  return {
    summaryTaskId: owner.id,
    workspaceId,
    ...fallback,
    metadata: undefined,
    createdAt: now,
    updatedAt: now
  }
}

export async function getSummaryWorkflowStateAsync(
  deps: WorkflowReadDeps,
  summaryTaskId: string,
  fallbackMetadata?: Record<string, unknown>
): Promise<SummaryTaskWorkflowRecord | null> {
  if (deps.getAdapter().engine === 'sqlite') {
    return getSummaryWorkflowState(deps, summaryTaskId, fallbackMetadata)
  }
  const owner = await resolveWorkflowOwnerAsync(deps, summaryTaskId)
  if (!owner) return null
  const pool = deps.getAdapter().requirePostgres()
  const result = await pool.query<SummaryTaskWorkflowRow>(
    `
    SELECT summary_task_id as "summaryTaskId", workspace_id as "workspaceId", workflow, phase,
           plan_status as "planStatus", review_status as "reviewStatus", analysis_status as "analysisStatus",
           execution_ready as "executionReady", starter_spec as "starterSpec", starter_title as "starterTitle",
           starter_roster_json as "starterRosterJson", living_brief as "livingBrief", metadata_json as "metadataJson",
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
    FROM summary_task_workflows
    WHERE summary_task_id = $1 AND workspace_id = $2
    `,
    [owner.id, readStringValue(owner.metadata.workspaceId)]
  )
  const row = result.rows[0]
  if (row) return toSummaryTaskWorkflowRecord(row)
  const metadata = owner.id === summaryTaskId
    ? (fallbackMetadata ? { ...fallbackMetadata, ...owner.metadata } : undefined)
    : owner.metadata
  const fallback = readWorkflowState(metadata)
  if (!fallback) return null
  const workspaceId = readStringValue(owner.metadata.workspaceId)
  if (!workspaceId) return null
  const now = new Date().toISOString()
  return {
    summaryTaskId: owner.id,
    workspaceId,
    ...fallback,
    metadata: undefined,
    createdAt: now,
    updatedAt: now
  }
}

export function listSummaryWorkflowStates(deps: SummaryWorkflowDeps, workspaceId: string): SummaryTaskWorkflowRecord[] {
  const adapter = deps.getAdapter()
  if (adapter.engine !== 'sqlite') {
    throw new Error('listSummaryWorkflowStates called synchronously on non-sqlite engine. Use listSummaryWorkflowStatesAsync instead.')
  }
  const rows = adapter.requireSqlite().prepare(`
    SELECT
      summary_task_id as summaryTaskId,
      workspace_id as workspaceId,
      workflow,
      phase,
      plan_status as planStatus,
      review_status as reviewStatus,
      analysis_status as analysisStatus,
      execution_ready as executionReady,
      starter_spec as starterSpec,
      starter_title as starterTitle,
      starter_roster_json as starterRosterJson,
      living_brief as livingBrief,
      metadata_json as metadataJson,
      created_at as createdAt,
      updated_at as updatedAt
    FROM summary_task_workflows
    WHERE workspace_id = ?
  `).all(workspaceId) as SummaryTaskWorkflowRow[]
  return rows.map(toSummaryTaskWorkflowRecord)
}

export async function listSummaryWorkflowStatesAsync(deps: SummaryWorkflowDeps, workspaceId: string): Promise<SummaryTaskWorkflowRecord[]> {
  if (deps.getAdapter().engine === 'sqlite') {
    return listSummaryWorkflowStates(deps, workspaceId)
  }
  const pool = deps.getAdapter().requirePostgres()
  const result = await pool.query<SummaryTaskWorkflowRow>(
    `
    SELECT summary_task_id as "summaryTaskId", workspace_id as "workspaceId", workflow, phase,
           plan_status as "planStatus", review_status as "reviewStatus", analysis_status as "analysisStatus",
           execution_ready as "executionReady", starter_spec as "starterSpec", starter_title as "starterTitle",
           starter_roster_json as "starterRosterJson", living_brief as "livingBrief", metadata_json as "metadataJson",
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
    FROM summary_task_workflows
    WHERE workspace_id = $1
    `,
    [workspaceId]
  )
  return result.rows.map(toSummaryTaskWorkflowRecord)
}

// Workflow commands mutate only the addressed root. Inherited reads must never
// turn a child write into a successful result describing a different task.
export function assertSummaryWorkflowMutationOwner(task: Pick<TaskRecord, 'id' | 'metadata'>): void {
  const parentTaskId = readStringValue(task.metadata?.parentTaskId)
  const summaryTaskId = readStringValue(task.metadata?.summaryTaskId)
  if (parentTaskId || (summaryTaskId && summaryTaskId !== task.id)) {
    throw new Error(`Task ${task.id} inherits its workflow; address the root summary task explicitly before changing workflow state.`)
  }
}

export function upsertSummaryWorkflowState(deps: SummaryWorkflowDeps, input: {
  summaryTaskId: string
  workspaceId: string
  state: SummaryWorkflowState
  metadata?: Record<string, unknown>
}): SummaryTaskWorkflowRecord {
  const task = deps.getTaskById(input.summaryTaskId)
  if (!task) {
    throw new Error(`Task not found: ${input.summaryTaskId}`)
  }
  assertSummaryWorkflowMutationOwner(task)
  const taskWorkspaceId = readStringValue(task.metadata?.workspaceId)
  if (taskWorkspaceId && taskWorkspaceId !== input.workspaceId) {
    throw new Error(`Task ${input.summaryTaskId} belongs to workspace ${taskWorkspaceId}, not ${input.workspaceId}`)
  }
  const workspace = deps.getWorkspaceById(input.workspaceId)
  if (!workspace) {
    throw new Error(`Workspace not found: ${input.workspaceId}`)
  }
  const current = getSummaryWorkflowState(deps, input.summaryTaskId, task.metadata)
  const now = new Date().toISOString()
  deps.getSqliteDb().prepare(`
    INSERT INTO summary_task_workflows (
      summary_task_id, workspace_id, workflow, phase, plan_status, review_status, analysis_status,
      execution_ready, starter_spec, starter_title, starter_roster_json, metadata_json, living_brief, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(summary_task_id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      workflow = excluded.workflow,
      phase = excluded.phase,
      plan_status = excluded.plan_status,
      review_status = excluded.review_status,
      analysis_status = excluded.analysis_status,
      execution_ready = excluded.execution_ready,
      starter_spec = excluded.starter_spec,
      starter_title = excluded.starter_title,
      starter_roster_json = excluded.starter_roster_json,
      metadata_json = excluded.metadata_json,
      living_brief = COALESCE(excluded.living_brief, summary_task_workflows.living_brief),
      updated_at = excluded.updated_at
  `).run(
    input.summaryTaskId,
    input.workspaceId,
    normalizeWorkflowType(input.state.workflow),
    input.state.phase,
    input.state.planStatus || null,
    input.state.reviewStatus || null,
    input.state.analysisStatus || null,
    input.state.executionReady ? 1 : 0,
    input.state.starterSpec || null,
    input.state.starterTitle || null,
    input.state.starterRoster ? JSON.stringify(input.state.starterRoster) : null,
    input.metadata ? JSON.stringify(input.metadata) : null,
    input.state.livingBrief || null,
    current?.createdAt || now,
    now
  )

  const workflow = getSummaryWorkflowState(deps, input.summaryTaskId)
  if (!workflow) {
    throw new Error(`Unable to load summary workflow state: ${input.summaryTaskId}`)
  }
  const updatedTask = deps.getTaskById(input.summaryTaskId)
  if (updatedTask) deps.writeTaskFileMirrorsForTask(updatedTask)
  deps.invalidateCaches(input.workspaceId)
  deps.logEvent({ action: 'write', entity: 'summary_workflow', entityId: input.summaryTaskId, metadata: { workspaceId: input.workspaceId, workflow: workflow.workflow, phase: workflow.phase, executionReady: workflow.executionReady } })
  return workflow
}

export async function upsertSummaryWorkflowStateAsync(deps: SummaryWorkflowDeps, input: {
  summaryTaskId: string
  workspaceId: string
  state: SummaryWorkflowState
  metadata?: Record<string, unknown>
}): Promise<SummaryTaskWorkflowRecord> {
  if (deps.getAdapter().engine === 'sqlite') {
    const workflow = upsertSummaryWorkflowState(deps, input)
    if (workflow.executionReady === true) {
      await deps.promoteSummaryWorkflowGateHeldChildrenAsync({
        workspaceId: input.workspaceId,
        summaryTaskId: input.summaryTaskId
      })
    }
    return workflow
  }
  const task = await deps.getTaskByIdAsync(input.summaryTaskId)
  if (!task) {
    throw new Error(`Task not found: ${input.summaryTaskId}`)
  }
  assertSummaryWorkflowMutationOwner(task)
  const taskWorkspaceId = readStringValue(task.metadata?.workspaceId)
  if (taskWorkspaceId && taskWorkspaceId !== input.workspaceId) {
    throw new Error(`Task ${input.summaryTaskId} belongs to workspace ${taskWorkspaceId}, not ${input.workspaceId}`)
  }
  const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
  if (!workspace) {
    throw new Error(`Workspace not found: ${input.workspaceId}`)
  }
  const current = await getSummaryWorkflowStateAsync(deps, input.summaryTaskId, task.metadata)
  const now = new Date().toISOString()
  const pool = deps.getAdapter().requirePostgres()
  await pool.query(
    `
    INSERT INTO summary_task_workflows (
      summary_task_id, workspace_id, workflow, phase, plan_status, review_status, analysis_status,
      execution_ready, starter_spec, starter_title, starter_roster_json, metadata_json, living_brief, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
    ON CONFLICT(summary_task_id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      workflow = excluded.workflow,
      phase = excluded.phase,
      plan_status = excluded.plan_status,
      review_status = excluded.review_status,
      analysis_status = excluded.analysis_status,
      execution_ready = excluded.execution_ready,
      starter_spec = excluded.starter_spec,
      starter_title = excluded.starter_title,
      starter_roster_json = excluded.starter_roster_json,
      metadata_json = excluded.metadata_json,
      living_brief = COALESCE(excluded.living_brief, summary_task_workflows.living_brief),
      updated_at = excluded.updated_at
    `,
    [
      input.summaryTaskId,
      input.workspaceId,
      normalizeWorkflowType(input.state.workflow),
      input.state.phase,
      input.state.planStatus || null,
      input.state.reviewStatus || null,
      input.state.analysisStatus || null,
      input.state.executionReady ? 1 : 0,
      input.state.starterSpec || null,
      input.state.starterTitle || null,
      input.state.starterRoster ? JSON.stringify(input.state.starterRoster) : null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      input.state.livingBrief || null,
      current?.createdAt || now,
      now
    ]
  )

  const workflow = await getSummaryWorkflowStateAsync(deps, input.summaryTaskId)
  if (!workflow) {
    throw new Error(`Unable to load summary workflow state: ${input.summaryTaskId}`)
  }
  const updatedTask = await deps.getTaskByIdAsync(input.summaryTaskId)
  if (updatedTask) await deps.writeTaskFileMirrorsForTaskAsync(updatedTask)
  deps.invalidateCaches(input.workspaceId)
  deps.logEvent({ action: 'write', entity: 'summary_workflow', entityId: input.summaryTaskId, metadata: { workspaceId: input.workspaceId, workflow: workflow.workflow, phase: workflow.phase, executionReady: workflow.executionReady } })
  if (workflow.executionReady === true) {
    await deps.promoteSummaryWorkflowGateHeldChildrenAsync({
      workspaceId: input.workspaceId,
      summaryTaskId: input.summaryTaskId
    })
  }
  return workflow
}

export function getSummaryTaskBrief(deps: SummaryWorkflowDeps, summaryTaskId: string): { summaryTaskId: string; workspaceId: string; livingBrief: string | null; updatedAt: string } | null {
  const row = deps.getSqliteDb().prepare(`
    SELECT summary_task_id, workspace_id, living_brief, updated_at
    FROM summary_task_workflows
    WHERE summary_task_id = ?
  `).get(summaryTaskId) as { summary_task_id: string; workspace_id: string; living_brief: string | null; updated_at: string } | undefined
  if (!row) return null
  return {
    summaryTaskId: row.summary_task_id,
    workspaceId: row.workspace_id,
    livingBrief: row.living_brief,
    updatedAt: row.updated_at
  }
}

export async function getSummaryTaskBriefAsync(deps: SummaryWorkflowDeps, summaryTaskId: string): Promise<{ summaryTaskId: string; workspaceId: string; livingBrief: string | null; updatedAt: string } | null> {
  if (deps.getAdapter().engine === 'sqlite') {
    return getSummaryTaskBrief(deps, summaryTaskId)
  }
  const pool = deps.getAdapter().requirePostgres()
  const result = await pool.query<{
    summary_task_id: string
    workspace_id: string
    living_brief: string | null
    updated_at: string
  }>(
    `
    SELECT summary_task_id, workspace_id, living_brief,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at
    FROM summary_task_workflows
    WHERE summary_task_id = $1
    `,
    [summaryTaskId]
  )
  const row = result.rows[0]
  if (!row) return null
  return {
    summaryTaskId: row.summary_task_id,
    workspaceId: row.workspace_id,
    livingBrief: row.living_brief,
    updatedAt: row.updated_at
  }
}

export function updateSummaryTaskBrief(deps: SummaryWorkflowDeps, input: {
  summaryTaskId: string
  livingBrief: string
  actor?: string
}): { summaryTaskId: string; workspaceId: string; livingBrief: string; updatedAt: string } {
  const task = deps.getTaskById(input.summaryTaskId)
  if (!task) throw new Error(`Task not found: ${input.summaryTaskId}`)
  const db = deps.getSqliteDb()
  const existing = db.prepare(
    'SELECT workspace_id FROM summary_task_workflows WHERE summary_task_id = ?'
  ).get(input.summaryTaskId) as { workspace_id: string } | undefined
  if (!existing) {
    throw new Error(`No workflow state found for summary task ${input.summaryTaskId}. Call summary_workflow_start first, then retry summary_task_brief_update.`)
  }
  const now = new Date().toISOString()
  db.prepare(
    'UPDATE summary_task_workflows SET living_brief = ?, updated_at = ? WHERE summary_task_id = ?'
  ).run(input.livingBrief, now, input.summaryTaskId)

  // Also sync back to task metadata
  const nextMetadata = writeWorkflowState(task.metadata, { livingBrief: input.livingBrief })
  db.prepare(
    'UPDATE tasks SET metadata_json = ?, updated_at = ? WHERE id = ?'
  ).run(JSON.stringify(nextMetadata), now, input.summaryTaskId)

  deps.invalidateCaches(existing.workspace_id)

  deps.logEvent({
    action: 'write',
    entity: 'summary_task_brief',
    entityId: input.summaryTaskId,
    metadata: {
      workspaceId: existing.workspace_id,
      actor: input.actor,
      briefLength: input.livingBrief.length
    }
  })

  return {
    summaryTaskId: input.summaryTaskId,
    workspaceId: existing.workspace_id,
    livingBrief: input.livingBrief,
    updatedAt: now
  }
}

export async function updateSummaryTaskBriefAsync(deps: SummaryWorkflowDeps, input: {
  summaryTaskId: string
  livingBrief: string
  actor?: string
}): Promise<{ summaryTaskId: string; workspaceId: string; livingBrief: string; updatedAt: string }> {
  if (deps.getAdapter().engine === 'sqlite') {
    return updateSummaryTaskBrief(deps, input)
  }
  const task = await deps.getTaskByIdAsync(input.summaryTaskId)
  if (!task) throw new Error(`Task not found: ${input.summaryTaskId}`)
  const pool = deps.getAdapter().requirePostgres()
  const existingResult = await pool.query<{ workspace_id: string }>(
    'SELECT workspace_id FROM summary_task_workflows WHERE summary_task_id = $1',
    [input.summaryTaskId]
  )
  const existing = existingResult.rows[0]
  if (!existing) {
    throw new Error(`No workflow state found for summary task ${input.summaryTaskId}. Call summary_workflow_start first, then retry summary_task_brief_update.`)
  }
  const now = new Date().toISOString()
  await pool.query(
    'UPDATE summary_task_workflows SET living_brief = $1, updated_at = $2 WHERE summary_task_id = $3',
    [input.livingBrief, now, input.summaryTaskId]
  )

  const nextMetadata = writeWorkflowState(task.metadata, { livingBrief: input.livingBrief })
  await pool.query(
    'UPDATE tasks SET metadata_json = $1, updated_at = $2 WHERE id = $3',
    [JSON.stringify(nextMetadata), now, input.summaryTaskId]
  )

  deps.invalidateCaches(existing.workspace_id)

  deps.logEvent({
    action: 'write',
    entity: 'summary_task_brief',
    entityId: input.summaryTaskId,
    metadata: {
      workspaceId: existing.workspace_id,
      actor: input.actor,
      briefLength: input.livingBrief.length
    }
  })

  return {
    summaryTaskId: input.summaryTaskId,
    workspaceId: existing.workspace_id,
    livingBrief: input.livingBrief,
    updatedAt: now
  }
}

export function replaceSummaryWorkflowRosterSlots(deps: SummaryWorkflowDeps, input: {
  summaryTaskId: string
  workspaceId: string
  phase: string
  roster: WorkflowRosterEntry[]
}): SummaryTaskRosterSlotRecord[] {
  const now = new Date().toISOString()
  const task = deps.getTaskById(input.summaryTaskId)
  if (!task) throw new Error(`Task not found: ${input.summaryTaskId}`)
  const db = deps.getSqliteDb()
  const transaction = db.transaction(() => {
    db.prepare('DELETE FROM summary_task_roster_slots WHERE summary_task_id = ? AND phase = ?').run(input.summaryTaskId, input.phase)
    const insert = db.prepare(`
      INSERT INTO summary_task_roster_slots (
        id, summary_task_id, workspace_id, phase, family, role, label, status, assigned_agent_id, last_matched_at, interval_sec, model, profile, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'expected', NULL, NULL, ?, ?, ?, ?, ?, ?)
    `)
    for (const entry of input.roster) {
      const id = randomUUID()
      insert.run(
        id,
        input.summaryTaskId,
        input.workspaceId,
        input.phase,
        entry.family,
        entry.role,
        entry.label || null,
        typeof entry.intervalSec === 'number' ? entry.intervalSec : typeof entry.intervalSec === 'string' ? Number(entry.intervalSec) || null : null,
        entry.model || null,
        entry.profile || null,
        null,
        now,
        now
      )
    }
  })
  transaction()
  return listSummaryWorkflowRosterSlots(deps, input.summaryTaskId, input.phase)
}

export async function replaceSummaryWorkflowRosterSlotsAsync(deps: SummaryWorkflowDeps, input: {
  summaryTaskId: string
  workspaceId: string
  phase: string
  roster: WorkflowRosterEntry[]
}): Promise<SummaryTaskRosterSlotRecord[]> {
  if (deps.getAdapter().engine === 'sqlite') {
    return replaceSummaryWorkflowRosterSlots(deps, input)
  }
  const now = new Date().toISOString()
  const task = await deps.getTaskByIdAsync(input.summaryTaskId)
  if (!task) throw new Error(`Task not found: ${input.summaryTaskId}`)
  const pool = deps.getAdapter().requirePostgres()
  await pool.query('BEGIN')
  try {
    await pool.query(
      'DELETE FROM summary_task_roster_slots WHERE summary_task_id = $1 AND phase = $2',
      [input.summaryTaskId, input.phase]
    )
    for (const entry of input.roster) {
      await pool.query(
        `
        INSERT INTO summary_task_roster_slots (
          id, summary_task_id, workspace_id, phase, family, role, label, status, assigned_agent_id, last_matched_at, interval_sec, model, profile, metadata_json, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'expected', NULL, NULL, $8, $9, $10, $11, $12, $13)
        `,
        [
          randomUUID(),
          input.summaryTaskId,
          input.workspaceId,
          input.phase,
          entry.family,
          entry.role,
          entry.label || null,
          typeof entry.intervalSec === 'number' ? entry.intervalSec : typeof entry.intervalSec === 'string' ? Number(entry.intervalSec) || null : null,
          entry.model || null,
          entry.profile || null,
          null,
          now,
          now
        ]
      )
    }
    await pool.query('COMMIT')
  } catch (error) {
    await pool.query('ROLLBACK')
    throw error
  }
  return listSummaryWorkflowRosterSlotsForTaskAsync(deps, input.summaryTaskId, input.phase)
}

export function listSummaryWorkflowRosterSlots(deps: SummaryWorkflowDeps, summaryTaskId: string, phase?: string): SummaryTaskRosterSlotRecord[] {
  const rows = deps.getSqliteDb().prepare(`
    SELECT
      id,
      summary_task_id as summaryTaskId,
      workspace_id as workspaceId,
      phase,
      family,
      role,
      label,
      status,
      assigned_agent_id as assignedAgentId,
      last_matched_at as lastMatchedAt,
      interval_sec as intervalSec,
      model,
      profile,
      metadata_json as metadataJson,
      created_at as createdAt,
      updated_at as updatedAt
    FROM summary_task_roster_slots
    WHERE summary_task_id = ?
    ORDER BY created_at ASC
  `).all(summaryTaskId) as SummaryTaskRosterSlotRow[]
  return rows
    .filter((row) => !phase || row.phase === phase)
    .map((row) => {
      const slot = toSummaryTaskRosterSlotRecord(row)
      if (!slot.assignedAgentId) return slot
      const agent = deps.getAgentInstanceById(slot.assignedAgentId)
      if (!agent || agent.status !== 'active') return slot
      const session = agent.sessionId ? deps.getSessionById(agent.sessionId) : null
      if (session && !deps.isStaleTimestamp(session.updatedAt)) {
        return {
          ...slot,
          status: 'active',
          lastMatchedAt: session.updatedAt
        }
      }
      return slot
    })
}

export async function listSummaryWorkflowRosterSlotsForTaskAsync(deps: SummaryWorkflowDeps, summaryTaskId: string, phase?: string): Promise<SummaryTaskRosterSlotRecord[]> {
  if (deps.getAdapter().engine === 'sqlite') {
    return listSummaryWorkflowRosterSlots(deps, summaryTaskId, phase)
  }
  const pool = deps.getAdapter().requirePostgres()
  const result = await pool.query<SummaryTaskRosterSlotRow>(
    `
    SELECT
      id,
      summary_task_id as "summaryTaskId",
      workspace_id as "workspaceId",
      phase,
      family,
      role,
      label,
      status,
      assigned_agent_id as "assignedAgentId",
      to_char(last_matched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "lastMatchedAt",
      interval_sec as "intervalSec",
      model,
      profile,
      metadata_json as "metadataJson",
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
    FROM summary_task_roster_slots
    WHERE summary_task_id = $1
    ORDER BY created_at ASC
    `,
    [summaryTaskId]
  )
  return result.rows
    .filter((row) => !phase || row.phase === phase)
    .map(toSummaryTaskRosterSlotRecord)
}

export async function listSummaryWorkflowRosterSlotsAsync(deps: SummaryWorkflowDeps, workspaceId: string): Promise<SummaryTaskRosterSlotRecord[]> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const rows = adapter.requireSqlite().prepare(`
      SELECT
        id,
        summary_task_id as summaryTaskId,
        workspace_id as workspaceId,
        phase,
        family,
        role,
        label,
        status,
        assigned_agent_id as assignedAgentId,
        last_matched_at as lastMatchedAt,
        interval_sec as intervalSec,
        model,
        profile,
        metadata_json as metadataJson,
        created_at as createdAt,
        updated_at as updatedAt
      FROM summary_task_roster_slots
      WHERE workspace_id = ? AND assigned_agent_id IS NOT NULL AND assigned_agent_id != ''
    `).all(workspaceId) as SummaryTaskRosterSlotRow[]
    return rows.map(toSummaryTaskRosterSlotRecord)
  } else {
    const pool = adapter.requirePostgres()
    const result = await pool.query<SummaryTaskRosterSlotRow>(
      `
      SELECT
        id,
        summary_task_id as "summaryTaskId",
        workspace_id as "workspaceId",
        phase,
        family,
        role,
        label,
        status,
        assigned_agent_id as "assignedAgentId",
        to_char(last_matched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "lastMatchedAt",
        interval_sec as "intervalSec",
        model,
        profile,
        metadata_json as "metadataJson",
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
      FROM summary_task_roster_slots
      WHERE workspace_id = $1 AND assigned_agent_id IS NOT NULL AND assigned_agent_id != ''
      `,
      [workspaceId]
    )
    return result.rows.map(toSummaryTaskRosterSlotRecord)
  }
}

export async function updateSummaryWorkflowRosterSlotAsync(deps: SummaryWorkflowDeps, input: {
  slotId: string
  status?: 'expected' | 'assigned' | 'active' | 'cleared'
  assignedAgentId?: string | null
}): Promise<SummaryTaskRosterSlotRecord> {
  const adapter = deps.getAdapter()
  let row: SummaryTaskRosterSlotRow | undefined

  if (adapter.engine === 'sqlite') {
    row = adapter.requireSqlite().prepare(`
      SELECT
        id,
        summary_task_id as summaryTaskId,
        workspace_id as workspaceId,
        phase,
        family,
        role,
        label,
        status,
        assigned_agent_id as assignedAgentId,
        last_matched_at as lastMatchedAt,
        interval_sec as intervalSec,
        model,
        profile,
        metadata_json as metadataJson,
        created_at as createdAt,
        updated_at as updatedAt
      FROM summary_task_roster_slots
      WHERE id = ?
    `).get(input.slotId) as SummaryTaskRosterSlotRow | undefined
  } else {
    const pool = adapter.requirePostgres()
    const result = await pool.query<SummaryTaskRosterSlotRow>(
      `
      SELECT
        id,
        summary_task_id as "summaryTaskId",
        workspace_id as "workspaceId",
        phase,
        family,
        role,
        label,
        status,
        assigned_agent_id as "assignedAgentId",
        to_char(last_matched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "lastMatchedAt",
        interval_sec as "intervalSec",
        model,
        profile,
        metadata_json as "metadataJson",
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
      FROM summary_task_roster_slots
      WHERE id = $1
      `,
      [input.slotId]
    )
    row = result.rows[0]
  }

  if (!row) throw new Error(`Workflow roster slot not found: ${input.slotId}`)

  const assignedAgentId = input.assignedAgentId === undefined ? row.assignedAgentId : input.assignedAgentId
  if (assignedAgentId) {
    const agent = await deps.getAgentInstanceByIdAsync(assignedAgentId)
    if (!agent || agent.workspaceId !== row.workspaceId || agent.status !== 'active') {
      throw new Error(`Assigned agent is not an active workspace agent: ${assignedAgentId}`)
    }
  }

  const status = input.status || (assignedAgentId ? 'assigned' : ((row.status as SummaryTaskRosterSlotRecord['status'] | null) || 'expected'))
  const now = new Date().toISOString()
  const lastMatchedAt =
    status === 'active'
      ? now
      : status === 'expected' || status === 'cleared'
        ? null
        : row.lastMatchedAt

  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(`
      UPDATE summary_task_roster_slots
      SET status = ?, assigned_agent_id = ?, last_matched_at = ?, updated_at = ?
      WHERE id = ?
    `).run(status, assignedAgentId || null, lastMatchedAt, now, input.slotId)
  } else {
    const pool = adapter.requirePostgres()
    await pool.query(
      `
      UPDATE summary_task_roster_slots
      SET status = $1, assigned_agent_id = $2, last_matched_at = $3, updated_at = $4
      WHERE id = $5
      `,
      [status, assignedAgentId || null, lastMatchedAt, now, input.slotId]
    )
  }

  const updated = (await listSummaryWorkflowRosterSlotsForTaskAsync(deps, row.summaryTaskId)).find((entry) => entry.id === input.slotId)
  if (!updated) throw new Error(`Unable to reload workflow roster slot: ${input.slotId}`)

  deps.logEvent({
    action: 'write',
    entity: 'workflow_roster_slot',
    entityId: input.slotId,
    metadata: {
      summaryTaskId: row.summaryTaskId,
      workspaceId: row.workspaceId,
      status,
      assignedAgentId: assignedAgentId || null
    }
  })
  return updated
}

export function updateSummaryWorkflowRosterSlot(deps: SummaryWorkflowDeps, input: {
  slotId: string
  status?: 'expected' | 'assigned' | 'active' | 'cleared'
  assignedAgentId?: string | null
}): SummaryTaskRosterSlotRecord {
  const row = deps.getSqliteDb().prepare(`
    SELECT
      id,
      summary_task_id as summaryTaskId,
      workspace_id as workspaceId,
      phase,
      family,
      role,
      label,
      status,
      assigned_agent_id as assignedAgentId,
      last_matched_at as lastMatchedAt,
      interval_sec as intervalSec,
      model,
      profile,
      metadata_json as metadataJson,
      created_at as createdAt,
      updated_at as updatedAt
    FROM summary_task_roster_slots
    WHERE id = ?
  `).get(input.slotId) as SummaryTaskRosterSlotRow | undefined
  if (!row) throw new Error(`Workflow roster slot not found: ${input.slotId}`)

  const assignedAgentId = input.assignedAgentId === undefined ? row.assignedAgentId : input.assignedAgentId
  if (assignedAgentId) {
    const agent = deps.getAgentInstanceById(assignedAgentId)
    if (!agent || agent.workspaceId !== row.workspaceId || agent.status !== 'active') {
      throw new Error(`Assigned agent is not an active workspace agent: ${assignedAgentId}`)
    }
  }

  const status = input.status || (assignedAgentId ? 'assigned' : ((row.status as SummaryTaskRosterSlotRecord['status'] | null) || 'expected'))
  const now = new Date().toISOString()
  const lastMatchedAt =
    status === 'active'
      ? now
      : status === 'expected' || status === 'cleared'
        ? null
        : row.lastMatchedAt
  deps.getSqliteDb().prepare(`
    UPDATE summary_task_roster_slots
    SET status = ?, assigned_agent_id = ?, last_matched_at = ?, updated_at = ?
    WHERE id = ?
  `).run(status, assignedAgentId || null, lastMatchedAt, now, input.slotId)
  const updated = listSummaryWorkflowRosterSlots(deps, row.summaryTaskId).find((entry) => entry.id === input.slotId)
  if (!updated) throw new Error(`Unable to reload workflow roster slot: ${input.slotId}`)
  deps.logEvent({
    action: 'write',
    entity: 'workflow_roster_slot',
    entityId: input.slotId,
    metadata: {
      summaryTaskId: row.summaryTaskId,
      workspaceId: row.workspaceId,
      status,
      assignedAgentId: assignedAgentId || null
    }
  })
  return updated
}

// A task write re-syncs its summary workflow row on every update. Rewriting an identical row only
// bumps updated_at, yet each rewrite lands in the workspace change ledger as a material change, so a
// title edit showed up twice in every cursor delta. The comparison mirrors what the upsert writes:
// an absent living brief keeps the stored one, and the sync never passes metadata.
function storedWorkflowMatches(stored: SummaryTaskWorkflowRecord | null, workspaceId: string, state: SummaryWorkflowState): boolean {
  if (!stored || stored.workspaceId !== workspaceId || stored.metadata !== undefined) return false
  const written = (value: SummaryWorkflowState, livingBrief: string | undefined) => JSON.stringify([
    normalizeWorkflowType(value.workflow),
    value.phase,
    value.planStatus || null,
    value.reviewStatus || null,
    value.analysisStatus || null,
    value.executionReady === true,
    value.starterSpec || null,
    value.starterTitle || null,
    value.starterRoster ?? null,
    livingBrief || null
  ])
  return written(stored, stored.livingBrief) === written(state, state.livingBrief || stored.livingBrief)
}

export function syncSummaryWorkflowStateFromTask(deps: SummaryWorkflowDeps, taskId: string, metadata: Record<string, unknown> | undefined): void {
  const parentTaskId = readStringValue(metadata?.parentTaskId)
  const summaryTaskId = readStringValue(metadata?.summaryTaskId)
  if (parentTaskId || (summaryTaskId && summaryTaskId !== taskId)) {
    const owner = resolveWorkflowOwner(deps, taskId)
    if (owner && owner.id !== taskId) {
      // Retain authored state and brief evidence as history; only an empty
      // initial delivery/planning gate is safe to discard after reparenting.
      deps.getSqliteDb().prepare(`DELETE FROM summary_task_workflows
        WHERE summary_task_id = ? AND workspace_id = ?
          AND workflow = 'delivery' AND phase = 'planning' AND execution_ready = 0
          AND (plan_status IS NULL OR plan_status IN ('not_started', 'in_progress'))
          AND review_status IS NULL AND analysis_status IS NULL
          AND metadata_json IS NULL AND living_brief IS NULL
          AND starter_spec IS NULL AND starter_title IS NULL AND starter_roster_json IS NULL`)
        .run(taskId, readStringValue(owner.metadata.workspaceId))
    }
    return
  }
  const workspaceId = readStringValue(metadata?.workspaceId)
  const state = readWorkflowState(metadata)
  if (!workspaceId || !state) return
  if (storedWorkflowMatches(getSummaryWorkflowState(deps, taskId), workspaceId, state)) return
  upsertSummaryWorkflowState(deps, {
    summaryTaskId: taskId,
    workspaceId,
    state
  })
}

export async function syncSummaryWorkflowStateFromTaskAsync(deps: SummaryWorkflowDeps, taskId: string, metadata: Record<string, unknown> | undefined): Promise<void> {
  if (deps.getAdapter().engine === 'sqlite') {
    syncSummaryWorkflowStateFromTask(deps, taskId, metadata)
    return
  }
  const parentTaskId = readStringValue(metadata?.parentTaskId)
  const summaryTaskId = readStringValue(metadata?.summaryTaskId)
  if (parentTaskId || (summaryTaskId && summaryTaskId !== taskId)) {
    const owner = await resolveWorkflowOwnerAsync(deps, taskId)
    if (owner && owner.id !== taskId) {
      await deps.getAdapter().requirePostgres().query(`DELETE FROM summary_task_workflows
        WHERE summary_task_id = $1 AND workspace_id = $2
          AND workflow = 'delivery' AND phase = 'planning' AND execution_ready = 0
          AND (plan_status IS NULL OR plan_status IN ('not_started', 'in_progress'))
          AND review_status IS NULL AND analysis_status IS NULL
          AND metadata_json IS NULL AND living_brief IS NULL
          AND starter_spec IS NULL AND starter_title IS NULL AND starter_roster_json IS NULL`,
        [taskId, readStringValue(owner.metadata.workspaceId)])
    }
    return
  }
  const workspaceId = readStringValue(metadata?.workspaceId)
  const state = readWorkflowState(metadata)
  if (!workspaceId || !state) return
  if (storedWorkflowMatches(await getSummaryWorkflowStateAsync(deps, taskId), workspaceId, state)) return
  await upsertSummaryWorkflowStateAsync(deps, {
    summaryTaskId: taskId,
    workspaceId,
    state
  })
}
