import type { StorageAdapter } from '../db/adapter.js'
import { PostgresExecutionRepository } from './repository.postgres.js'
import { SqliteExecutionRepository } from './repository.sqlite.js'
import type {
  ExecutionAgentUpdateInput,
  ExecutionLogAppendInput,
  ExecutionRepository,
  ExecutionRunCreateInput,
  ExecutionRunUpdateInput
} from './repository.js'
import type {
  ExecutionAgentRecord,
  ExecutionLogRecord,
  ExecutionPlanDetail,
  ExecutionPlanRecord,
  ExecutionPlanStatus,
  ExecutionRunRecord,
  WorkspaceExecutionSummary
} from './types.js'

export {
  EXECUTION_AGENT_STATUSES,
  EXECUTION_PLAN_STATUSES,
  EXECUTION_RUN_STATUSES,
  EXECUTION_TASK_KINDS
} from './types.js'

export type {
  ExecutionAgentRecord,
  ExecutionAgentStatus,
  ExecutionLogRecord,
  ExecutionPlanDetail,
  ExecutionPlanRecord,
  ExecutionPlanStatus,
  ExecutionRunRecord,
  ExecutionRunStatus,
  ExecutionTaskKind,
  WorkspaceExecutionSummary
} from './types.js'

export class ExecutionStore {
  private readonly repo: ExecutionRepository

  constructor(adapter: StorageAdapter, namespace: string) {
    this.repo =
      adapter.engine === 'postgres'
        ? new PostgresExecutionRepository(adapter.requirePostgres(), namespace)
        : new SqliteExecutionRepository(adapter.requireSqlite(), namespace)
  }

  createExecutionPlan(input: unknown): Promise<ExecutionPlanRecord> {
    return this.repo.createExecutionPlan(input)
  }

  listExecutionPlans(): Promise<ExecutionPlanRecord[]> {
    return this.repo.listExecutionPlans()
  }

  getExecutionPlan(id: string): Promise<ExecutionPlanDetail | null> {
    return this.repo.getExecutionPlan(id)
  }

  getWorkspaceExecutionSummary(workspaceId: string): Promise<WorkspaceExecutionSummary> {
    return this.repo.getWorkspaceExecutionSummary(workspaceId)
  }

  updateExecutionPlanStatus(id: string, status: ExecutionPlanStatus): Promise<ExecutionPlanRecord> {
    return this.repo.updateExecutionPlanStatus(id, status)
  }

  addExecutionAgent(input: unknown): Promise<ExecutionAgentRecord> {
    return this.repo.addExecutionAgent(input)
  }

  listExecutionAgents(planId: string): Promise<ExecutionAgentRecord[]> {
    return this.repo.listExecutionAgents(planId)
  }

  getExecutionAgent(id: string): Promise<ExecutionAgentRecord | null> {
    return this.repo.getExecutionAgent(id)
  }

  updateExecutionAgent(input: ExecutionAgentUpdateInput): Promise<ExecutionAgentRecord> {
    return this.repo.updateExecutionAgent(input)
  }

  listDueExecutionAgents(nowIso: string): Promise<ExecutionAgentRecord[]> {
    return this.repo.listDueExecutionAgents(nowIso)
  }

  createExecutionRun(input: ExecutionRunCreateInput): Promise<ExecutionRunRecord> {
    return this.repo.createExecutionRun(input)
  }

  updateExecutionRun(input: ExecutionRunUpdateInput): Promise<ExecutionRunRecord> {
    return this.repo.updateExecutionRun(input)
  }

  getExecutionRun(id: string): Promise<ExecutionRunRecord | null> {
    return this.repo.getExecutionRun(id)
  }

  listExecutionRuns(planId: string): Promise<ExecutionRunRecord[]> {
    return this.repo.listExecutionRuns(planId)
  }

  getLatestActiveRunForAgent(executionAgentId: string): Promise<ExecutionRunRecord | null> {
    return this.repo.getLatestActiveRunForAgent(executionAgentId)
  }

  appendExecutionLog(input: ExecutionLogAppendInput): Promise<ExecutionLogRecord> {
    return this.repo.appendExecutionLog(input)
  }

  listExecutionLogs(runId: string, limit = 500): Promise<ExecutionLogRecord[]> {
    return this.repo.listExecutionLogs(runId, limit)
  }

  schedulePlanStart(planId: string): Promise<ExecutionPlanDetail> {
    return this.repo.schedulePlanStart(planId)
  }
}
