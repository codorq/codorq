import { createHash, randomUUID } from 'node:crypto'
import type { ContextLifecycleCycle } from './context-lifecycle.js'
import type { StorageAdapter } from '../db/adapter.js'

// Pillar 2 Slice 6: per-agent structured checkpoint. capture_checkpoint persists these
// fields keyed by (workspaceId, agentId) so the SessionStart trigger=compact hook can
// re-inject the agent's OWN active task + next steps deterministically (not prose). This
// is the durable continuation contract; the workspace-level last_activity_digest stays as
// the free-form back-compat digest.

export interface AgentCheckpoint {
  recordId?: string
  sessionId?: string
  lifecycleCycleId?: string
  activeTaskId?: string
  status?: string
  touchedFiles: string[]
  nextSteps: string[]
  openQuestions: string[]
  updatedAt: string
}

export interface AgentCheckpointStoreDeps {
  adapter: StorageAdapter
}

export interface UpsertAgentCheckpointInput {
  sessionId?: string
  workspaceId: string
  agentId: string
  activeTaskId?: string
  status?: string
  touchedFiles?: string[]
  nextSteps?: string[]
  openQuestions?: string[]
}

function normalizeList(value: string[] | undefined): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim())
}

// True when the input carries at least one structured continuation field worth persisting
// per-agent. A pure free-form workspace checkpoint (no agent-specific continuation) returns
// false so we never write an empty per-agent row.
export function hasStructuredCheckpointFields(input: UpsertAgentCheckpointInput): boolean {
  return Boolean(
    (input.activeTaskId && input.activeTaskId.trim()) ||
    (input.status && input.status.trim()) ||
    normalizeList(input.touchedFiles).length > 0 ||
    normalizeList(input.nextSteps).length > 0 ||
    normalizeList(input.openQuestions).length > 0
  )
}

export async function upsertAgentCheckpoint(
  deps: AgentCheckpointStoreDeps,
  input: UpsertAgentCheckpointInput
): Promise<AgentCheckpoint> {
  const now = new Date().toISOString()
  const checkpoint: AgentCheckpoint = {
    recordId: randomUUID(),
    sessionId: input.sessionId,
    activeTaskId: input.activeTaskId && input.activeTaskId.trim() ? input.activeTaskId.trim() : undefined,
    status: input.status && input.status.trim() ? input.status.trim() : undefined,
    touchedFiles: normalizeList(input.touchedFiles),
    nextSteps: normalizeList(input.nextSteps),
    openQuestions: normalizeList(input.openQuestions),
    updatedAt: now
  }

  if (deps.adapter.engine === 'sqlite') {
    deps.adapter.requireSqlite().prepare(`
      INSERT INTO agent_checkpoint (
        workspace_id, agent_id, active_task_id, status, touched_files_json, next_steps_json, open_questions_json, updated_at, record_id, session_id, lifecycle_cycle_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(workspace_id, agent_id) DO UPDATE SET
        active_task_id = excluded.active_task_id,
        status = excluded.status,
        touched_files_json = excluded.touched_files_json,
        next_steps_json = excluded.next_steps_json,
        open_questions_json = excluded.open_questions_json,
        updated_at = excluded.updated_at,
        record_id = excluded.record_id, session_id = excluded.session_id, lifecycle_cycle_id = NULL
    `).run(
      input.workspaceId,
      input.agentId,
      checkpoint.activeTaskId || null,
      checkpoint.status || null,
      JSON.stringify(checkpoint.touchedFiles),
      JSON.stringify(checkpoint.nextSteps),
      JSON.stringify(checkpoint.openQuestions),
      now, checkpoint.recordId, checkpoint.sessionId || null
    )
  } else {
    const pool = deps.adapter.requirePostgres()
    await pool.query(`
      INSERT INTO agent_checkpoint (
        workspace_id, agent_id, active_task_id, status, touched_files_json, next_steps_json, open_questions_json, updated_at, record_id, session_id, lifecycle_cycle_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)
      ON CONFLICT(workspace_id, agent_id) DO UPDATE SET
        active_task_id = EXCLUDED.active_task_id,
        status = EXCLUDED.status,
        touched_files_json = EXCLUDED.touched_files_json,
        next_steps_json = EXCLUDED.next_steps_json,
        open_questions_json = EXCLUDED.open_questions_json,
        updated_at = EXCLUDED.updated_at,
        record_id = EXCLUDED.record_id, session_id = EXCLUDED.session_id, lifecycle_cycle_id = NULL
    `, [
      input.workspaceId,
      input.agentId,
      checkpoint.activeTaskId || null,
      checkpoint.status || null,
      JSON.stringify(checkpoint.touchedFiles),
      JSON.stringify(checkpoint.nextSteps),
      JSON.stringify(checkpoint.openQuestions),
      now, checkpoint.recordId, checkpoint.sessionId || null
    ])
  }

  return checkpoint
}

function parseList(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    return normalizeList(Array.isArray(parsed) ? parsed : [])
  } catch {
    return []
  }
}

interface AgentCheckpointRow {
  record_id?: string | null
  session_id?: string | null
  lifecycle_cycle_id?: string | null
  active_task_id?: string | null
  status?: string | null
  touched_files_json?: string | null
  next_steps_json?: string | null
  open_questions_json?: string | null
  updated_at?: string | null
}

function toAgentCheckpoint(row: AgentCheckpointRow | undefined): AgentCheckpoint | null {
  if (!row) return null
  return {
    recordId: row.record_id || undefined,
    sessionId: row.session_id || undefined,
    lifecycleCycleId: row.lifecycle_cycle_id || undefined,
    activeTaskId: row.active_task_id || undefined,
    status: row.status || undefined,
    touchedFiles: parseList(row.touched_files_json),
    nextSteps: parseList(row.next_steps_json),
    openQuestions: parseList(row.open_questions_json),
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : ''
  }
}

export async function getLatestAgentCheckpoint(
  deps: AgentCheckpointStoreDeps,
  input: { workspaceId: string; agentId: string }
): Promise<AgentCheckpoint | null> {
  if (deps.adapter.engine === 'sqlite') {
    const row = deps.adapter.requireSqlite().prepare(`
      SELECT active_task_id, status, touched_files_json, next_steps_json, open_questions_json, updated_at, record_id, session_id, lifecycle_cycle_id
      FROM agent_checkpoint WHERE workspace_id = ? AND agent_id = ?
    `).get(input.workspaceId, input.agentId) as AgentCheckpointRow | undefined
    return toAgentCheckpoint(row)
  }
  const pool = deps.adapter.requirePostgres()
  const res = await pool.query(`
    SELECT active_task_id, status, touched_files_json, next_steps_json, open_questions_json, updated_at, record_id, session_id, lifecycle_cycle_id
    FROM agent_checkpoint WHERE workspace_id = $1 AND agent_id = $2
  `, [input.workspaceId, input.agentId])
  return toAgentCheckpoint(res.rows[0] as AgentCheckpointRow | undefined)
}

// Identity and content, not moving markdown line numbers, identify the exact stored record.
export function describeAgentContinuation(input: {
  workspaceId: string
  agentId: string
  runtimeSessionId?: string
  checkpoint: AgentCheckpoint | null
  cycle?: ContextLifecycleCycle | null
  nowMs?: number
}) {
  const { workspaceId, agentId, checkpoint, cycle } = input
  const ref = { tool: 'agent_checkpoint_get', args: { workspaceId } }
  if (!checkpoint) return { state: 'absent' as const, workspaceId, agentId, checkpointId: undefined, checkpoint: null, ref }
  const checkpointId = checkpoint.recordId || createHash('sha256').update(JSON.stringify({ workspaceId, agentId, checkpoint })).digest('hex')
  const warnings: string[] = []
  const ageMs = (input.nowMs ?? Date.now()) - Date.parse(checkpoint.updatedAt)
  if (!Number.isFinite(ageMs) || ageMs > 24 * 60 * 60 * 1000) warnings.push('checkpoint_age_requires_reconciliation')
  if (cycle?.status === 'superseded' || cycle?.status === 'expired') warnings.push(`lifecycle_${cycle.status}`)
  if ((checkpoint.sessionId || cycle?.sessionId) && input.runtimeSessionId && (checkpoint.sessionId || cycle?.sessionId) !== input.runtimeSessionId) warnings.push('checkpoint_from_prior_runtime_session')
  return {
    state: warnings.length ? 'stale' as const : 'available' as const,
    workspaceId, agentId, checkpointId,
    sessionCorrelation: checkpoint.sessionId ? 'checkpoint_record' : cycle ? 'lifecycle_record' : 'unrecorded',
    ...(cycle ? { lifecycle: { cycleId: cycle.id, sessionId: cycle.sessionId, action: cycle.action, status: cycle.status, checkpointAt: cycle.checkpointAt } } : {}),
    warnings,
    instruction: 'Read the complete checkpoint before resuming or claiming work. Reconcile its status and next steps with current durable tasks; it is continuation context, never identity or claim authority. An absent checkpoint does not block autonomous work.',
    checkpoint,
    ref: { tool: 'agent_checkpoint_get', args: { workspaceId, expectedCheckpointId: checkpointId } }
  }
}

// Attach only the checkpoint actually acknowledged. A concurrent newer record must not
// inherit an older reset cycle, even when their timestamps are identical.
export async function attachCheckpointCycle(deps: AgentCheckpointStoreDeps, input: {
  workspaceId: string; agentId: string; recordId: string; cycleId: string
}): Promise<void> {
  const params = [input.cycleId, input.workspaceId, input.agentId, input.recordId]
  if (deps.adapter.engine === 'sqlite') {
    deps.adapter.requireSqlite().prepare(`UPDATE agent_checkpoint SET lifecycle_cycle_id = ?
      WHERE workspace_id = ? AND agent_id = ? AND record_id = ?`).run(...params)
  } else {
    await deps.adapter.requirePostgres().query(`UPDATE agent_checkpoint SET lifecycle_cycle_id = $1
      WHERE workspace_id = $2 AND agent_id = $3 AND record_id = $4`, params)
  }
}

export function checkpointMatchesInput(checkpoint: AgentCheckpoint, input: UpsertAgentCheckpointInput): boolean {
  return checkpoint.activeTaskId === (input.activeTaskId?.trim() || undefined) &&
    checkpoint.status === (input.status?.trim() || undefined) &&
    JSON.stringify(checkpoint.touchedFiles) === JSON.stringify(normalizeList(input.touchedFiles)) &&
    JSON.stringify(checkpoint.nextSteps) === JSON.stringify(normalizeList(input.nextSteps)) &&
    JSON.stringify(checkpoint.openQuestions) === JSON.stringify(normalizeList(input.openQuestions))
}
