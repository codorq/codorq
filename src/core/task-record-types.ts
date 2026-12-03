import type { TaskStatus } from '../tasks/status.js'
import type {
  ReleaseDispatchPolicyDecision,
  ReleaseExecutionMode,
  ReleaseRecord,
  ReleaseState,
  TaskReleaseExecution
} from './releases.js'
import type { SummaryTaskWorkflowRecord } from './summary-workflow.js'

export interface TaskListRecord {
  id: string
  title: string
  agent?: string
  projectPath?: string
  tags?: string[]
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
}

export interface TaskRecord {
  id: string
  listId: string
  title: string
  description?: string
  status: TaskStatus
  priority: number
  complexity: number
  ownerAgent?: string
  tags?: string[]
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
  lastMcpSessionId?: string
  /** Release membership (contract RELEASE_PLANNING_V1 §3.2); null or undefined means Backlog. */
  releaseId?: string | null
  /** Task-level release execution opt-in; null or undefined means `inherit`. */
  releaseExecution?: TaskReleaseExecution | null
  workflow?: SummaryTaskWorkflowRecord
}

export interface TaskDependencyRecord {
  taskId: string
  dependsOnTaskId: string
  depType: string
  createdAt: string
}

export interface TaskEventRecord {
  id: number
  listId: string
  taskId?: string
  eventType: string
  actorAgent?: string
  actorAgentId?: string
  actorAgentDisplayName?: string
  actorAgentRoles?: string[]
  actorAgentLabel?: string
  payload?: Record<string, unknown>
  createdAt: string
}

export interface TaskGraphNode extends TaskRecord {
  dependsOn: string[]
  blockedBy: string[]
  isReady: boolean
  /** Resolved at graph build time from the workspace's releases; null for Backlog. */
  releaseState?: ReleaseState | null
  /** Resolved at graph build time from the owning release; null for Backlog. Dispatch reads this,
   *  never `releaseState`, so execution permission stays independent of lifecycle state. */
  releaseExecutionMode?: ReleaseExecutionMode | null
  /** Why the release policy does or does not admit this task, derived at graph build time. */
  releaseDispatch?: ReleaseDispatchPolicyDecision
}

export interface TaskGraph {
  list: TaskListRecord | null
  tasks: TaskGraphNode[]
  dependencies: TaskDependencyRecord[]
  /** Workspace releases ordered by rank, attached so eligibility consumers need no extra parameter. */
  releases?: ReleaseRecord[]
  releasesById?: Record<string, ReleaseRecord>
}

export interface TaskGraphStageCounts {
  draft?: number
  ready?: number
  in_progress?: number
  blocked?: number
  ready_for_review?: number
  review_in_progress?: number
  changes_required?: number
  ready_for_qa?: number
  qa_in_progress?: number
  qa_failed?: number
  tested?: number
  done?: number
  cancelled?: number
}

export interface TaskGraphPortfolioTaskItem {
  id: string
  title: string
  displayRef?: string
  status: TaskStatus
  priority: number
  updatedAt: string
  assignedAgentId?: string
  summaryTaskId?: string
  summaryTitle?: string
  // Present on staleAssignments entries once the scheduler has classified the pin, so the lead reads
  // why routing is stuck rather than only which task is stuck.
  staleReason?: string
  staleDisposition?: string
}

export interface TaskGraphPortfolioSummaryRow {
  id: string
  title: string
  status: TaskStatus
  priority: number
  updatedAt: string
  active: boolean
  parked: boolean
  archived: boolean
  childCount: number
  stageCounts: TaskGraphStageCounts
  priorityCounts: Record<string, number>
  blockers: TaskGraphPortfolioTaskItem[]
  bottlenecks: TaskGraphPortfolioTaskItem[]
  staleAssignments: TaskGraphPortfolioTaskItem[]
  nextActions: string[]
}

export interface TaskGraphPortfolioSummary {
  listId: string
  workspaceId?: string
  totalTasks: number
  statusCounts: TaskGraphStageCounts
  portfolio: {
    totalSummaries: number
    activeSummaries: number
    parkedSummaries: number
    archivedSummaries: number
    rows: TaskGraphPortfolioSummaryRow[]
    truncated: boolean
  }
  activeSprint: {
    summaryRows: TaskGraphPortfolioSummaryRow[]
    executionRows: TaskGraphPortfolioTaskItem[]
    truncated: boolean
  }
  parkedBacklog: {
    totalTasks: number
    statusCounts: TaskGraphStageCounts
    sample: TaskGraphPortfolioTaskItem[]
    truncated: boolean
  }
  archive: {
    totalTasks: number
    statusCounts: TaskGraphStageCounts
  }
  bottlenecks: TaskGraphPortfolioTaskItem[]
  staleAssignments: TaskGraphPortfolioTaskItem[]
  nextActions: string[]
  note: string
}
