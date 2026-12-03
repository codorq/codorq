import type Database from 'better-sqlite3'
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
  type ExecutionLogRow,
  type ExecutionPlanDetail,
  type ExecutionPlanRecord,
  type ExecutionPlanRow,
  type ExecutionPlanStatus,
  type ExecutionRunRecord,
  type ExecutionRunRow,
  type WorkspaceExecutionSummary
} from './types.js'

export class SqliteExecutionRepository implements ExecutionRepository {
  constructor(
    private readonly db: Database.Database,
    private readonly namespace: string
  ) {}

  async createExecutionPlan(input: unknown): Promise<ExecutionPlanRecord> {
    const parsed = ExecutionPlanCreateInputSchema.parse(input)
    const id = parsed.id || randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(
      `
      INSERT INTO execution_plans (
        id, workspace_id, summary_task_id, title, task_kind, spec, cadence_profile, worktree_strategy,
        status, created_by, created_at, updated_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
    ).run(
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
    )
    const detail = await this.getExecutionPlan(id)
    return detail!.plan
  }

  async listExecutionPlans(): Promise<ExecutionPlanRecord[]> {
    const rows = this.db.prepare(
      `
      SELECT
        id,
        workspace_id as workspaceId,
        summary_task_id as summaryTaskId,
        title,
        task_kind as taskKind,
        spec,
        cadence_profile as cadenceProfile,
        worktree_strategy as worktreeStrategy,
        status,
        created_by as createdBy,
        created_at as createdAt,
        updated_at as updatedAt,
        metadata_json as metadataJson
      FROM execution_plans
      ORDER BY updated_at DESC
      `
    ).all() as ExecutionPlanRow[]
    return rows
      .filter((row) => namespaceFromMetadataJson(row.metadataJson, this.namespace) === this.namespace)
      .map(toExecutionPlanRecord)
  }

  async getExecutionPlan(id: string): Promise<ExecutionPlanDetail | null> {
    const row = this.db.prepare(
      `
      SELECT
        id,
        workspace_id as workspaceId,
        summary_task_id as summaryTaskId,
        title,
        task_kind as taskKind,
        spec,
        cadence_profile as cadenceProfile,
        worktree_strategy as worktreeStrategy,
        status,
        created_by as createdBy,
        created_at as createdAt,
        updated_at as updatedAt,
        metadata_json as metadataJson
      FROM execution_plans
      WHERE id = ?
      `
    ).get(id) as ExecutionPlanRow | undefined
    if (!row) return null
    if (namespaceFromMetadataJson(row.metadataJson, this.namespace) !== this.namespace) return null
    const workspace = this.db.prepare(
      `
      SELECT
        w.id as id,
        w.title as title,
        w.primary_path as primaryPath,
        w.status as status
      FROM workspaces w
      WHERE w.id = ?
      `
    ).get(row.workspaceId) as { id: string; title: string; primaryPath: string | null; status: string } | undefined
    const paths = this.db.prepare(
      `
      SELECT path
      FROM workspace_paths
      WHERE workspace_id = ?
      ORDER BY ord ASC, path ASC
      `
    ).all(row.workspaceId) as Array<{ path: string }>
    return {
      plan: toExecutionPlanRecord(row),
      workspace: workspace
        ? {
            id: workspace.id,
            title: workspace.title,
            primaryPath: workspace.primaryPath || undefined,
            status: workspace.status,
            paths: paths.map((entry) => entry.path)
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
    const registeredAgentCount = (
      this.db.prepare(
        `
        SELECT COUNT(*) as count
        FROM agent_instances
        WHERE workspace_id = ? AND status = 'active'
        `
      ).get(workspaceId) as { count: number } | undefined
    )?.count || 0
    const connectedTerminalSessions = (
      this.db.prepare(
        `
        SELECT COUNT(*) as count
        FROM agent_instances ai
        JOIN sessions s ON s.id = ai.session_id
        WHERE
          ai.workspace_id = ?
          AND ai.status = 'active'
          AND ai.session_id IS NOT NULL
          AND s.updated_at >= ?
        `
      ).get(workspaceId, new Date(Date.now() - 10 * 60 * 1000).toISOString()) as { count: number } | undefined
    )?.count || 0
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
    this.db.prepare(
      `
      UPDATE execution_plans
      SET status = ?, updated_at = ?
      WHERE id = ?
      `
    ).run(status, now, id)
    const detail = await this.getExecutionPlan(id)
    if (!detail) throw new Error(`Execution plan not found: ${id}`)
    return detail.plan
  }

  async addExecutionAgent(input: unknown): Promise<ExecutionAgentRecord> {
    const parsed = ExecutionAgentCreateInputSchema.parse(input)
    const id = parsed.id || randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(
      `
      INSERT INTO execution_agents (
        id, plan_id, family, role, label, interval_sec, model, profile, status,
        metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
    ).run(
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
    )
    const agent = await this.getExecutionAgent(id)
    return agent!
  }

  async listExecutionAgents(planId: string): Promise<ExecutionAgentRecord[]> {
    const rows = this.db.prepare(
      `
      SELECT
        id,
        plan_id as planId,
        family,
        role,
        label,
        interval_sec as intervalSec,
        model,
        profile,
        status,
        last_run_at as lastRunAt,
        next_run_at as nextRunAt,
        last_exit_code as lastExitCode,
        last_summary as lastSummary,
        metadata_json as metadataJson,
        created_at as createdAt,
        updated_at as updatedAt
      FROM execution_agents
      WHERE plan_id = ?
      ORDER BY created_at ASC
      `
    ).all(planId) as ExecutionAgentRow[]
    return rows.map(toExecutionAgentRecord)
  }

  async getExecutionAgent(id: string): Promise<ExecutionAgentRecord | null> {
    const row = this.db.prepare(
      `
      SELECT
        id,
        plan_id as planId,
        family,
        role,
        label,
        interval_sec as intervalSec,
        model,
        profile,
        status,
        last_run_at as lastRunAt,
        next_run_at as nextRunAt,
        last_exit_code as lastExitCode,
        last_summary as lastSummary,
        metadata_json as metadataJson,
        created_at as createdAt,
        updated_at as updatedAt
      FROM execution_agents
      WHERE id = ?
      `
    ).get(id) as ExecutionAgentRow | undefined
    return row ? toExecutionAgentRecord(row) : null
  }

  async updateExecutionAgent(input: ExecutionAgentUpdateInput): Promise<ExecutionAgentRecord> {
    const current = await this.getExecutionAgent(input.id)
    if (!current) throw new Error(`Execution agent not found: ${input.id}`)
    const status: ExecutionAgentStatus = input.status || current.status
    ExecutionAgentStatusSchema.parse(status)
    const now = new Date().toISOString()
    this.db.prepare(
      `
      UPDATE execution_agents
      SET
        status = ?,
        last_run_at = ?,
        next_run_at = ?,
        last_exit_code = ?,
        last_summary = ?,
        updated_at = ?
      WHERE id = ?
      `
    ).run(
      status,
      input.lastRunAt === undefined ? current.lastRunAt || null : input.lastRunAt,
      input.nextRunAt === undefined ? current.nextRunAt || null : input.nextRunAt,
      input.lastExitCode === undefined ? current.lastExitCode ?? null : input.lastExitCode,
      input.lastSummary === undefined ? current.lastSummary || null : input.lastSummary,
      now,
      input.id
    )
    const updated = await this.getExecutionAgent(input.id)
    return updated!
  }

  async listDueExecutionAgents(nowIso: string): Promise<ExecutionAgentRecord[]> {
    const rows = this.db.prepare(
      `
      SELECT
        a.id as id,
        a.plan_id as planId,
        a.family as family,
        a.role as role,
        a.label as label,
        a.interval_sec as intervalSec,
        a.model as model,
        a.profile as profile,
        a.status as status,
        a.last_run_at as lastRunAt,
        a.next_run_at as nextRunAt,
        a.last_exit_code as lastExitCode,
        a.last_summary as lastSummary,
        a.metadata_json as metadataJson,
        a.created_at as createdAt,
        a.updated_at as updatedAt
      FROM execution_agents a
      JOIN execution_plans p ON p.id = a.plan_id
      WHERE p.status = 'running'
        AND a.status IN ('planned', 'idle', 'blocked', 'error', 'stopped')
        AND a.next_run_at IS NOT NULL
        AND a.next_run_at <= ?
      ORDER BY a.next_run_at ASC
      `
    ).all(nowIso) as ExecutionAgentRow[]
    return rows.map(toExecutionAgentRecord)
  }

  async createExecutionRun(input: ExecutionRunCreateInput): Promise<ExecutionRunRecord> {
    const id = randomUUID()
    const now = new Date().toISOString()
    const status = input.status || 'starting'
    ExecutionRunStatusSchema.parse(status)
    this.db.prepare(
      `
      INSERT INTO execution_runs (
        id, plan_id, execution_agent_id, status, pid, started_at, ended_at, exit_code, cwd,
        worktree_path, reason, summary
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)
      `
    ).run(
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
    )
    const run = await this.getExecutionRun(id)
    return run!
  }

  async updateExecutionRun(input: ExecutionRunUpdateInput): Promise<ExecutionRunRecord> {
    const current = await this.getExecutionRun(input.id)
    if (!current) throw new Error(`Execution run not found: ${input.id}`)
    const status = input.status || current.status
    ExecutionRunStatusSchema.parse(status)
    this.db.prepare(
      `
      UPDATE execution_runs
      SET status = ?, pid = ?, ended_at = ?, exit_code = ?, reason = ?, summary = ?
      WHERE id = ?
      `
    ).run(
      status,
      input.pid === undefined ? current.pid ?? null : input.pid,
      input.endedAt === undefined ? current.endedAt || null : input.endedAt,
      input.exitCode === undefined ? current.exitCode ?? null : input.exitCode,
      input.reason === undefined ? current.reason || null : input.reason,
      input.summary === undefined ? current.summary || null : input.summary,
      input.id
    )
    const updated = await this.getExecutionRun(input.id)
    return updated!
  }

  async getExecutionRun(id: string): Promise<ExecutionRunRecord | null> {
    const row = this.db.prepare(
      `
      SELECT
        id,
        plan_id as planId,
        execution_agent_id as executionAgentId,
        status,
        pid,
        started_at as startedAt,
        ended_at as endedAt,
        exit_code as exitCode,
        cwd,
        worktree_path as worktreePath,
        reason,
        summary
      FROM execution_runs
      WHERE id = ?
      `
    ).get(id) as ExecutionRunRow | undefined
    return row ? toExecutionRunRecord(row) : null
  }

  async listExecutionRuns(planId: string): Promise<ExecutionRunRecord[]> {
    const rows = this.db.prepare(
      `
      SELECT
        id,
        plan_id as planId,
        execution_agent_id as executionAgentId,
        status,
        pid,
        started_at as startedAt,
        ended_at as endedAt,
        exit_code as exitCode,
        cwd,
        worktree_path as worktreePath,
        reason,
        summary
      FROM execution_runs
      WHERE plan_id = ?
      ORDER BY started_at DESC
      LIMIT 200
      `
    ).all(planId) as ExecutionRunRow[]
    return rows.map(toExecutionRunRecord)
  }

  async getLatestActiveRunForAgent(executionAgentId: string): Promise<ExecutionRunRecord | null> {
    const row = this.db.prepare(
      `
      SELECT
        id,
        plan_id as planId,
        execution_agent_id as executionAgentId,
        status,
        pid,
        started_at as startedAt,
        ended_at as endedAt,
        exit_code as exitCode,
        cwd,
        worktree_path as worktreePath,
        reason,
        summary
      FROM execution_runs
      WHERE execution_agent_id = ?
        AND status IN ('starting', 'running')
      ORDER BY started_at DESC
      LIMIT 1
      `
    ).get(executionAgentId) as ExecutionRunRow | undefined
    return row ? toExecutionRunRecord(row) : null
  }

  async appendExecutionLog(input: ExecutionLogAppendInput): Promise<ExecutionLogRecord> {
    const timestamp = new Date().toISOString()
    const seqRow = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) as maxSeq FROM execution_logs WHERE run_id = ?`
    ).get(input.runId) as { maxSeq: number | null }
    const seq = Number(seqRow?.maxSeq || 0) + 1
    const result = this.db.prepare(
      `
      INSERT INTO execution_logs (run_id, stream, seq, timestamp, message)
      VALUES (?, ?, ?, ?, ?)
      `
    ).run(input.runId, input.stream, seq, timestamp, input.message)
    return {
      id: Number(result.lastInsertRowid),
      runId: input.runId,
      stream: input.stream,
      seq,
      timestamp,
      message: input.message
    }
  }

  async listExecutionLogs(runId: string, limit = 500): Promise<ExecutionLogRecord[]> {
    const rows = this.db.prepare(
      `
      SELECT id, run_id as runId, stream, seq, timestamp, message
      FROM execution_logs
      WHERE run_id = ?
      ORDER BY seq ASC
      LIMIT ?
      `
    ).all(runId, limit) as ExecutionLogRow[]
    return rows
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
