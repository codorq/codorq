import type {
  ExecutionAgentRecord,
  ExecutionAgentStatus,
  ExecutionLogRecord,
  ExecutionPlanDetail,
  ExecutionPlanRecord,
  ExecutionPlanStatus,
  ExecutionRunRecord,
  ExecutionRunStatus,
  WorkspaceExecutionSummary
} from './types.js'

export interface ExecutionAgentUpdateInput {
  id: string
  status?: ExecutionAgentStatus
  lastRunAt?: string | null
  nextRunAt?: string | null
  lastExitCode?: number | null
  lastSummary?: string | null
}

export interface ExecutionRunCreateInput {
  planId: string
  executionAgentId: string
  status?: ExecutionRunStatus
  pid?: number
  cwd?: string
  worktreePath?: string
  reason?: string
  summary?: string
}

export interface ExecutionRunUpdateInput {
  id: string
  status?: ExecutionRunStatus
  pid?: number | null
  endedAt?: string | null
  exitCode?: number | null
  reason?: string | null
  summary?: string | null
}

export interface ExecutionLogAppendInput {
  runId: string
  stream: 'stdout' | 'stderr' | 'event'
  message: string
}

export interface ExecutionRepository {
  createExecutionPlan(input: unknown): Promise<ExecutionPlanRecord>
  listExecutionPlans(): Promise<ExecutionPlanRecord[]>
  getExecutionPlan(id: string): Promise<ExecutionPlanDetail | null>
  getWorkspaceExecutionSummary(workspaceId: string): Promise<WorkspaceExecutionSummary>
  updateExecutionPlanStatus(id: string, status: ExecutionPlanStatus): Promise<ExecutionPlanRecord>
  addExecutionAgent(input: unknown): Promise<ExecutionAgentRecord>
  listExecutionAgents(planId: string): Promise<ExecutionAgentRecord[]>
  getExecutionAgent(id: string): Promise<ExecutionAgentRecord | null>
  updateExecutionAgent(input: ExecutionAgentUpdateInput): Promise<ExecutionAgentRecord>
  listDueExecutionAgents(nowIso: string): Promise<ExecutionAgentRecord[]>
  createExecutionRun(input: ExecutionRunCreateInput): Promise<ExecutionRunRecord>
  updateExecutionRun(input: ExecutionRunUpdateInput): Promise<ExecutionRunRecord>
  getExecutionRun(id: string): Promise<ExecutionRunRecord | null>
  listExecutionRuns(planId: string): Promise<ExecutionRunRecord[]>
  getLatestActiveRunForAgent(executionAgentId: string): Promise<ExecutionRunRecord | null>
  appendExecutionLog(input: ExecutionLogAppendInput): Promise<ExecutionLogRecord>
  listExecutionLogs(runId: string, limit?: number): Promise<ExecutionLogRecord[]>
  schedulePlanStart(planId: string): Promise<ExecutionPlanDetail>
}
