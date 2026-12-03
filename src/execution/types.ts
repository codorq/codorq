import { z } from 'zod'
import { TASK_KINDS, type TaskKind } from '../shared-task-kinds.js'
import { EXECUTION_AGENT_FAMILIES, type ExecutionAgentFamily } from '../shared-agent-families.js'
import { parseJsonObject } from '../core/metadata-utils.js'

export { parseJsonObject }

export const EXECUTION_PLAN_STATUSES = [
  'draft',
  'scheduled',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled'
] as const

export const EXECUTION_AGENT_STATUSES = [
  'planned',
  'starting',
  'running',
  'idle',
  'blocked',
  'paused',
  'error',
  'stopped'
] as const

export const EXECUTION_RUN_STATUSES = [
  'starting',
  'running',
  'completed',
  'failed',
  'cancelled',
  'skipped'
] as const

export const EXECUTION_TASK_KINDS = TASK_KINDS

export type ExecutionPlanStatus = (typeof EXECUTION_PLAN_STATUSES)[number]
export type ExecutionAgentStatus = (typeof EXECUTION_AGENT_STATUSES)[number]
export type ExecutionRunStatus = (typeof EXECUTION_RUN_STATUSES)[number]
export type ExecutionTaskKind = TaskKind

export const ExecutionPlanStatusSchema = z.enum(EXECUTION_PLAN_STATUSES)
export const ExecutionAgentStatusSchema = z.enum(EXECUTION_AGENT_STATUSES)
export const ExecutionRunStatusSchema = z.enum(EXECUTION_RUN_STATUSES)
export const ExecutionTaskKindSchema = z.enum(EXECUTION_TASK_KINDS)

export const ExecutionPlanCreateInputSchema = z.object({
  id: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  summaryTaskId: z.string().min(1).optional(),
  title: z.string().min(1),
  taskKind: ExecutionTaskKindSchema,
  spec: z.string().optional(),
  cadenceProfile: z.string().min(1).optional(),
  worktreeStrategy: z.string().min(1).optional(),
  createdBy: z.string().min(1).optional(),
  metadata: z.record(z.unknown()).optional()
})

export const ExecutionAgentCreateInputSchema = z.object({
  id: z.string().min(1).optional(),
  planId: z.string().min(1),
  family: z.enum(EXECUTION_AGENT_FAMILIES),
  role: z.string().min(1),
  label: z.string().min(1),
  intervalSec: z.number().int().positive(),
  model: z.string().optional(),
  profile: z.string().optional(),
  metadata: z.record(z.unknown()).optional()
})

export interface ExecutionPlanRecord {
  id: string
  workspaceId: string
  summaryTaskId?: string
  title: string
  taskKind: ExecutionTaskKind
  spec?: string
  cadenceProfile: string
  worktreeStrategy: string
  status: ExecutionPlanStatus
  createdBy?: string
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
}

export interface ExecutionAgentRecord {
  id: string
  planId: string
  family: ExecutionAgentFamily
  role: string
  label: string
  intervalSec: number
  model?: string
  profile?: string
  status: ExecutionAgentStatus
  lastRunAt?: string
  nextRunAt?: string
  lastExitCode?: number
  lastSummary?: string
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface ExecutionRunRecord {
  id: string
  planId: string
  executionAgentId: string
  status: ExecutionRunStatus
  pid?: number
  startedAt: string
  endedAt?: string
  exitCode?: number
  cwd?: string
  worktreePath?: string
  reason?: string
  summary?: string
}

export interface ExecutionLogRecord {
  id: number
  runId: string
  stream: 'stdout' | 'stderr' | 'event'
  seq: number
  timestamp: string
  message: string
}

export interface ExecutionPlanDetail {
  plan: ExecutionPlanRecord
  workspace?: {
    id: string
    title: string
    paths: string[]
    primaryPath?: string
    status: string
  }
  agents: ExecutionAgentRecord[]
}

export interface WorkspaceExecutionSummary {
  workspaceId: string
  totalPlans: number
  activePlans: number
  runningPlans: number
  executionAgentCount: number
  runningExecutionAgents: number
  registeredAgentCount: number
  connectedTerminalSessions: number
  latestPlan?: {
    id: string
    title: string
    status: ExecutionPlanStatus
    taskKind: ExecutionTaskKind
    updatedAt: string
    summaryTaskId?: string
  }
}

export interface ExecutionPlanRow {
  id: string
  workspaceId: string
  summaryTaskId: string | null
  title: string
  taskKind: ExecutionTaskKind
  spec: string | null
  cadenceProfile: string
  worktreeStrategy: string
  status: ExecutionPlanStatus
  createdBy: string | null
  createdAt: string
  updatedAt: string
  metadataJson: string | null
}

export interface ExecutionAgentRow {
  id: string
  planId: string
  family: ExecutionAgentFamily
  role: string
  label: string
  intervalSec: number
  model: string | null
  profile: string | null
  status: ExecutionAgentStatus
  lastRunAt: string | null
  nextRunAt: string | null
  lastExitCode: number | null
  lastSummary: string | null
  metadataJson: string | null
  createdAt: string
  updatedAt: string
}

export interface ExecutionRunRow {
  id: string
  planId: string
  executionAgentId: string
  status: ExecutionRunStatus
  pid: number | null
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  cwd: string | null
  worktreePath: string | null
  reason: string | null
  summary: string | null
}

export interface ExecutionLogRow {
  id: number
  runId: string
  stream: 'stdout' | 'stderr' | 'event'
  seq: number
  timestamp: string
  message: string
}

export function toExecutionPlanRecord(row: ExecutionPlanRow): ExecutionPlanRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    summaryTaskId: row.summaryTaskId || undefined,
    title: row.title,
    taskKind: row.taskKind,
    spec: row.spec || undefined,
    cadenceProfile: row.cadenceProfile,
    worktreeStrategy: row.worktreeStrategy,
    status: row.status,
    createdBy: row.createdBy || undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    metadata: parseJsonObject(row.metadataJson)
  }
}

export function toExecutionAgentRecord(row: ExecutionAgentRow): ExecutionAgentRecord {
  return {
    id: row.id,
    planId: row.planId,
    family: row.family,
    role: row.role,
    label: row.label,
    intervalSec: row.intervalSec,
    model: row.model || undefined,
    profile: row.profile || undefined,
    status: row.status,
    lastRunAt: row.lastRunAt || undefined,
    nextRunAt: row.nextRunAt || undefined,
    lastExitCode: row.lastExitCode ?? undefined,
    lastSummary: row.lastSummary || undefined,
    metadata: parseJsonObject(row.metadataJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

export function toExecutionRunRecord(row: ExecutionRunRow): ExecutionRunRecord {
  return {
    id: row.id,
    planId: row.planId,
    executionAgentId: row.executionAgentId,
    status: row.status,
    pid: row.pid ?? undefined,
    startedAt: row.startedAt,
    endedAt: row.endedAt || undefined,
    exitCode: row.exitCode ?? undefined,
    cwd: row.cwd || undefined,
    worktreePath: row.worktreePath || undefined,
    reason: row.reason || undefined,
    summary: row.summary || undefined
  }
}

export function withNamespace(metadata: Record<string, unknown> | undefined, namespace: string): Record<string, unknown> {
  return { ...(metadata || {}), namespace }
}

export function namespaceFromMetadataJson(input: string | null, fallback: string): string {
  const metadata = parseJsonObject(input)
  const raw = metadata?.namespace
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : fallback
}
