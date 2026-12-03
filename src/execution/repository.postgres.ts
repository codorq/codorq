import type pg from 'pg'
import { randomUUID } from 'node:crypto'
import type {
  ExecutionRepository,
  ExecutionAgentUpdateInput,
  ExecutionLogAppendInput,
  ExecutionRunCreateInput,
  ExecutionRunUpdateInput
} from './repository.js'
import {
  ExecutionAgentCreateInputSchema,
  ExecutionAgentStatusSchema,
  ExecutionPlanCreateInputSchema,
  ExecutionPlanStatusSchema,
  ExecutionRunStatusSchema,
  namespaceFromMetadataJson,
  toExecutionAgentRecord,
  toExecutionPlanRecord,
  toExecutionRunRecord,
  withNamespace,
  type ExecutionAgentRecord,
  type ExecutionAgentRow,
  type ExecutionAgentStatus,
  type ExecutionLogRecord,
  type ExecutionPlanDetail,
  type ExecutionPlanRecord,
  type ExecutionPlanRow,
  type ExecutionPlanStatus,
  type ExecutionRunRecord,
  type ExecutionRunRow,
  type WorkspaceExecutionSummary
} from './types.js'

export class PostgresExecutionRepository implements ExecutionRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly namespace: string
  ) {}

  async createExecutionPlan(input: unknown): Promise<ExecutionPlanRecord> {
    const parsed = ExecutionPlanCreateInputSchema.parse(input)
    const id = parsed.id || randomUUID()
    const now = new Date().toISOString()
    await this.pool.query(
      `
      INSERT INTO execution_plans (
        id, workspace_id, summary_task_id, title, task_kind, spec, cadence_profile, worktree_strategy,
        status, created_by, created_at, updated_at, metadata_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      `,
      [
        id,
        parsed.workspaceId,
        parsed.summaryTaskId || null,
        parsed.title,
        parsed.taskKind,
        parsed.spec || null,
        parsed.cadenceProfile || 'standard',
        parsed.worktreeStrategy || 'per-agent',
        'draft',
        parsed.createdBy || null,
        now,
        now,
        JSON.stringify(withNamespace(parsed.metadata, this.namespace))
      ]
    )
    const detail = await this.getExecutionPlan(id)
    return detail!.plan
  }

  async listExecutionPlans(): Promise<ExecutionPlanRecord[]> {
    const result = await this.pool.query<ExecutionPlanRow>(
      `
      SELECT
        id,
        workspace_id AS "workspaceId",
        summary_task_id AS "summaryTaskId",
        title,
        task_kind AS "taskKind",
        spec,
        cadence_profile AS "cadenceProfile",
        worktree_strategy AS "worktreeStrategy",
        status,
        created_by AS "createdBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        metadata_json AS "metadataJson"
      FROM execution_plans
      ORDER BY updated_at DESC
      `
    )
    return result.rows
      .map(normalizePlanRow)
      .filter((row) => namespaceFromMetadataJson(row.metadataJson, this.namespace) === this.namespace)
      .map(toExecutionPlanRecord)
  }

  async getExecutionPlan(id: string): Promise<ExecutionPlanDetail | null> {
    const planResult = await this.pool.query<ExecutionPlanRow>(
      `
      SELECT
        id,
        workspace_id AS "workspaceId",
        summary_task_id AS "summaryTaskId",
        title,
        task_kind AS "taskKind",
        spec,
        cadence_profile AS "cadenceProfile",
        worktree_strategy AS "worktreeStrategy",
        status,
        created_by AS "createdBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        metadata_json AS "metadataJson"
      FROM execution_plans
      WHERE id = $1
      `,
      [id]
    )
    const rawRow = planResult.rows[0]
    if (!rawRow) return null
    const row = normalizePlanRow(rawRow)
    if (namespaceFromMetadataJson(row.metadataJson, this.namespace) !== this.namespace) return null
    const workspaceResult = await this.pool.query<{
      id: string
      title: string
      primaryPath: string | null
      status: string
    }>(
      `
      SELECT
        w.id AS id,
        w.title AS title,
        w.primary_path AS "primaryPath",
        w.status AS status
      FROM workspaces w
      WHERE w.id = $1
      `,
      [row.workspaceId]
    )
    const workspace = workspaceResult.rows[0]
    const pathsResult = await this.pool.query<{ path: string }>(
      `
      SELECT path
      FROM workspace_paths
      WHERE workspace_id = $1
      ORDER BY ord ASC, path ASC
      `,
      [row.workspaceId]
    )
    return {
      plan: toExecutionPlanRecord(row),
      workspace: workspace
        ? {
            id: workspace.id,
            title: workspace.title,
            primaryPath: workspace.primaryPath || undefined,
            status: workspace.status,
            paths: pathsResult.rows.map((entry) => entry.path)
          }
        : undefined,
      agents: await this.listExecutionAgents(id)
    }
  }

  async getWorkspaceExecutionSummary(workspaceId: string): Promise<WorkspaceExecutionSummary> {
    const plans = (await this.listExecutionPlans()).filter((plan) => plan.workspaceId === workspaceId)
    const activePlans = plans.filter((plan) => plan.status !== 'completed' && plan.status !== 'failed' && plan.status !== 'cancelled')
    const runningPlans = plans.filter((plan) => plan.status === 'running')
    let executionAgentCount = 0
    let runningExecutionAgents = 0
    for (const plan of activePlans) {
      const agents = await this.listExecutionAgents(plan.id)
      executionAgentCount += agents.length
      runningExecutionAgents += agents.filter((agent) => agent.status === 'running').length
    }
    const registeredResult = await this.pool.query<{ count: string }>(
      `
      SELECT COUNT(*) AS count
      FROM agent_instances
      WHERE workspace_id = $1 AND status = 'active'
      `,
      [workspaceId]
    )
    const registeredAgentCount = Number(registeredResult.rows[0]?.count || 0)
    const staleCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const connectedResult = await this.pool.query<{ count: string }>(
      `
      SELECT COUNT(*) AS count
      FROM agent_instances ai
      JOIN sessions s ON s.id = ai.session_id
      WHERE
        ai.workspace_id = $1
        AND ai.status = 'active'
        AND ai.session_id IS NOT NULL
        AND s.updated_at >= $2
      `,
      [workspaceId, staleCutoff]
    )
    const connectedTerminalSessions = Number(connectedResult.rows[0]?.count || 0)
    const latest = plans[0]
    return {
      workspaceId,
      totalPlans: plans.length,
      activePlans: activePlans.length,
      runningPlans: runningPlans.length,
      executionAgentCount,
      runningExecutionAgents,
      registeredAgentCount,
      connectedTerminalSessions,
      latestPlan: latest
        ? {
            id: latest.id,
            title: latest.title,
            status: latest.status,
            taskKind: latest.taskKind,
            updatedAt: latest.updatedAt,
            summaryTaskId: latest.summaryTaskId
          }
        : undefined
    }
  }

  async updateExecutionPlanStatus(id: string, status: ExecutionPlanStatus): Promise<ExecutionPlanRecord> {
    ExecutionPlanStatusSchema.parse(status)
    const now = new Date().toISOString()
    await this.pool.query(
      `
      UPDATE execution_plans
      SET status = $1, updated_at = $2
      WHERE id = $3
      `,
      [status, now, id]
    )
    const detail = await this.getExecutionPlan(id)
    if (!detail) throw new Error(`Execution plan not found: ${id}`)
    return detail.plan
  }

  async addExecutionAgent(input: unknown): Promise<ExecutionAgentRecord> {
    const parsed = ExecutionAgentCreateInputSchema.parse(input)
    const id = parsed.id || randomUUID()
    const now = new Date().toISOString()
    await this.pool.query(
      `
      INSERT INTO execution_agents (
        id, plan_id, family, role, label, interval_sec, model, profile, status,
        metadata_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      `,
      [
        id,
        parsed.planId,
        parsed.family,
        parsed.role,
        parsed.label,
        parsed.intervalSec,
        parsed.model || null,
        parsed.profile || null,
        'planned',
        JSON.stringify(parsed.metadata || {}),
        now,
        now
      ]
    )
    const agent = await this.getExecutionAgent(id)
    return agent!
  }

  async listExecutionAgents(planId: string): Promise<ExecutionAgentRecord[]> {
    const result = await this.pool.query<ExecutionAgentRow>(
      `
      SELECT
        id,
        plan_id AS "planId",
        family,
        role,
        label,
        interval_sec AS "intervalSec",
        model,
        profile,
        status,
        last_run_at AS "lastRunAt",
        next_run_at AS "nextRunAt",
        last_exit_code AS "lastExitCode",
        last_summary AS "lastSummary",
        metadata_json AS "metadataJson",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM execution_agents
      WHERE plan_id = $1
      ORDER BY created_at ASC
      `,
      [planId]
    )
    return result.rows.map(normalizeAgentRow).map(toExecutionAgentRecord)
  }

  async getExecutionAgent(id: string): Promise<ExecutionAgentRecord | null> {
    const result = await this.pool.query<ExecutionAgentRow>(
      `
      SELECT
        id,
        plan_id AS "planId",
        family,
        role,
        label,
        interval_sec AS "intervalSec",
        model,
        profile,
        status,
        last_run_at AS "lastRunAt",
        next_run_at AS "nextRunAt",
        last_exit_code AS "lastExitCode",
        last_summary AS "lastSummary",
        metadata_json AS "metadataJson",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM execution_agents
      WHERE id = $1
      `,
      [id]
    )
    const row = result.rows[0]
    return row ? toExecutionAgentRecord(normalizeAgentRow(row)) : null
  }

  async updateExecutionAgent(input: ExecutionAgentUpdateInput): Promise<ExecutionAgentRecord> {
    const current = await this.getExecutionAgent(input.id)
    if (!current) throw new Error(`Execution agent not found: ${input.id}`)
    const status: ExecutionAgentStatus = input.status || current.status
    ExecutionAgentStatusSchema.parse(status)
    const now = new Date().toISOString()
    await this.pool.query(
      `
      UPDATE execution_agents
      SET
        status = $1,
        last_run_at = $2,
        next_run_at = $3,
        last_exit_code = $4,
        last_summary = $5,
        updated_at = $6
      WHERE id = $7
      `,
      [
        status,
        input.lastRunAt === undefined ? current.lastRunAt || null : input.lastRunAt,
        input.nextRunAt === undefined ? current.nextRunAt || null : input.nextRunAt,
        input.lastExitCode === undefined ? current.lastExitCode ?? null : input.lastExitCode,
        input.lastSummary === undefined ? current.lastSummary || null : input.lastSummary,
        now,
        input.id
      ]
    )
    const updated = await this.getExecutionAgent(input.id)
    return updated!
  }

  async listDueExecutionAgents(nowIso: string): Promise<ExecutionAgentRecord[]> {
    const result = await this.pool.query<ExecutionAgentRow>(
      `
      SELECT
        a.id AS id,
        a.plan_id AS "planId",
        a.family AS family,
        a.role AS role,
        a.label AS label,
        a.interval_sec AS "intervalSec",
        a.model AS model,
        a.profile AS profile,
        a.status AS status,
        a.last_run_at AS "lastRunAt",
        a.next_run_at AS "nextRunAt",
        a.last_exit_code AS "lastExitCode",
        a.last_summary AS "lastSummary",
        a.metadata_json AS "metadataJson",
        a.created_at AS "createdAt",
        a.updated_at AS "updatedAt"
      FROM execution_agents a
      JOIN execution_plans p ON p.id = a.plan_id
      WHERE p.status = 'running'
        AND a.status IN ('planned', 'idle', 'blocked', 'error', 'stopped')
        AND a.next_run_at IS NOT NULL
        AND a.next_run_at <= $1
      ORDER BY a.next_run_at ASC
      `,
      [nowIso]
    )
    return result.rows.map(normalizeAgentRow).map(toExecutionAgentRecord)
  }

  async createExecutionRun(input: ExecutionRunCreateInput): Promise<ExecutionRunRecord> {
    const id = randomUUID()
    const now = new Date().toISOString()
    const status = input.status || 'starting'
    ExecutionRunStatusSchema.parse(status)
    await this.pool.query(
      `
      INSERT INTO execution_runs (
        id, plan_id, execution_agent_id, status, pid, started_at, ended_at, exit_code, cwd,
        worktree_path, reason, summary
      ) VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, $7, $8, $9, $10)
      `,
      [
        id,
        input.planId,
        input.executionAgentId,
        status,
        input.pid ?? null,
        now,
        input.cwd || null,
        input.worktreePath || null,
        input.reason || null,
        input.summary || null
      ]
    )
    const run = await this.getExecutionRun(id)
    return run!
  }

  async updateExecutionRun(input: ExecutionRunUpdateInput): Promise<ExecutionRunRecord> {
    const current = await this.getExecutionRun(input.id)
    if (!current) throw new Error(`Execution run not found: ${input.id}`)
    const status = input.status || current.status
    ExecutionRunStatusSchema.parse(status)
    await this.pool.query(
      `
      UPDATE execution_runs
      SET status = $1, pid = $2, ended_at = $3, exit_code = $4, reason = $5, summary = $6
      WHERE id = $7
      `,
      [
        status,
        input.pid === undefined ? current.pid ?? null : input.pid,
        input.endedAt === undefined ? current.endedAt || null : input.endedAt,
        input.exitCode === undefined ? current.exitCode ?? null : input.exitCode,
        input.reason === undefined ? current.reason || null : input.reason,
        input.summary === undefined ? current.summary || null : input.summary,
        input.id
      ]
    )
    const updated = await this.getExecutionRun(input.id)
    return updated!
  }

  async getExecutionRun(id: string): Promise<ExecutionRunRecord | null> {
    const result = await this.pool.query<ExecutionRunRow>(
      `
      SELECT
        id,
        plan_id AS "planId",
        execution_agent_id AS "executionAgentId",
        status,
        pid,
        started_at AS "startedAt",
        ended_at AS "endedAt",
        exit_code AS "exitCode",
        cwd,
        worktree_path AS "worktreePath",
        reason,
        summary
      FROM execution_runs
      WHERE id = $1
      `,
      [id]
    )
    const row = result.rows[0]
    return row ? toExecutionRunRecord(normalizeRunRow(row)) : null
  }

  async listExecutionRuns(planId: string): Promise<ExecutionRunRecord[]> {
    const result = await this.pool.query<ExecutionRunRow>(
      `
      SELECT
        id,
        plan_id AS "planId",
        execution_agent_id AS "executionAgentId",
        status,
        pid,
        started_at AS "startedAt",
        ended_at AS "endedAt",
        exit_code AS "exitCode",
        cwd,
        worktree_path AS "worktreePath",
        reason,
        summary
      FROM execution_runs
      WHERE plan_id = $1
      ORDER BY started_at DESC
      LIMIT 200
      `,
      [planId]
    )
    return result.rows.map(normalizeRunRow).map(toExecutionRunRecord)
  }

  async getLatestActiveRunForAgent(executionAgentId: string): Promise<ExecutionRunRecord | null> {
    const result = await this.pool.query<ExecutionRunRow>(
      `
      SELECT
        id,
        plan_id AS "planId",
        execution_agent_id AS "executionAgentId",
        status,
        pid,
        started_at AS "startedAt",
        ended_at AS "endedAt",
        exit_code AS "exitCode",
        cwd,
        worktree_path AS "worktreePath",
        reason,
        summary
      FROM execution_runs
      WHERE execution_agent_id = $1
        AND status IN ('starting', 'running')
      ORDER BY started_at DESC
      LIMIT 1
      `,
      [executionAgentId]
    )
    const row = result.rows[0]
    return row ? toExecutionRunRecord(normalizeRunRow(row)) : null
  }

  async appendExecutionLog(input: ExecutionLogAppendInput): Promise<ExecutionLogRecord> {
    const timestamp = new Date().toISOString()
    const seqResult = await this.pool.query<{ maxSeq: string | null }>(
      `SELECT COALESCE(MAX(seq), 0) AS "maxSeq" FROM execution_logs WHERE run_id = $1`,
      [input.runId]
    )
    const seq = Number(seqResult.rows[0]?.maxSeq || 0) + 1
    const insertResult = await this.pool.query<{ id: number }>(
      `
      INSERT INTO execution_logs (run_id, stream, seq, timestamp, message)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id
      `,
      [input.runId, input.stream, seq, timestamp, input.message]
    )
    return {
      id: Number(insertResult.rows[0]?.id ?? 0),
      runId: input.runId,
      stream: input.stream,
      seq,
      timestamp,
      message: input.message
    }
  }

  async listExecutionLogs(runId: string, limit = 500): Promise<ExecutionLogRecord[]> {
    const result = await this.pool.query<ExecutionLogRecord>(
      `
      SELECT id, run_id AS "runId", stream, seq, timestamp, message
      FROM execution_logs
      WHERE run_id = $1
      ORDER BY seq ASC
      LIMIT $2
      `,
      [runId, limit]
    )
    return result.rows.map((row) => ({
      ...row,
      timestamp: toIsoString(row.timestamp) || row.timestamp
    }))
  }

  async schedulePlanStart(planId: string): Promise<ExecutionPlanDetail> {
    const detail = await this.getExecutionPlan(planId)
    if (!detail) throw new Error(`Execution plan not found: ${planId}`)
    await this.updateExecutionPlanStatus(planId, 'running')
    const now = Date.now()
    for (let index = 0; index < detail.agents.length; index++) {
      const agent = detail.agents[index]
      await this.updateExecutionAgent({
        id: agent.id,
        status: 'idle',
        nextRunAt: new Date(now + index * 10_000).toISOString(),
        lastSummary: agent.lastSummary || null
      })
    }
    const refreshed = await this.getExecutionPlan(planId)
    return refreshed!
  }
}

function toIsoString(input: unknown): string | null {
  if (!input) return null
  if (input instanceof Date) return input.toISOString()
  if (typeof input === 'string') return input
  return null
}

function normalizePlanRow(row: ExecutionPlanRow): ExecutionPlanRow {
  return {
    ...row,
    createdAt: toIsoString(row.createdAt) || row.createdAt,
    updatedAt: toIsoString(row.updatedAt) || row.updatedAt
  }
}

function normalizeAgentRow(row: ExecutionAgentRow): ExecutionAgentRow {
  return {
    ...row,
    lastRunAt: toIsoString(row.lastRunAt),
    nextRunAt: toIsoString(row.nextRunAt),
    createdAt: toIsoString(row.createdAt) || row.createdAt,
    updatedAt: toIsoString(row.updatedAt) || row.updatedAt
  }
}

function normalizeRunRow(row: ExecutionRunRow): ExecutionRunRow {
  return {
    ...row,
    startedAt: toIsoString(row.startedAt) || row.startedAt,
    endedAt: toIsoString(row.endedAt)
  }
}
