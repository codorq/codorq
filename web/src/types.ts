import type { FlowKpis, MetricEvent, TaskSnapshotMetrics } from '../../src/core/task-metrics.js'
import { TASK_KINDS } from '../../src/shared-task-kinds.js'
import type { ExecutionAgentFamily } from '../../src/shared-agent-families.js'
import type { SummaryTaskWorkflowRecord } from '../../src/core/summary-workflow.js'
import type { TaskStatus } from './shared/status.js'
import type { ReleaseExecutionMode, ReleaseSummary, TaskReleaseExecution } from './tasks/releaseHelpers.js'

export type TabId = 'home' | 'events' | 'cockpit' | 'workspaces' | 'tasks' | 'review' | 'plans' | 'memory' | 'agents' | 'messages' | 'live' | 'logs' | 'executions' | 'channels' | 'admin' | 'help'

export type ConfigResponse = {
  ok: boolean
  namespace: string
  defaultNamespace: string
  namespaces: string[]
  channel: {
    socketPath: string
    historyDir: string
    historySize: number
    presenceTtlMs: number
    localServerRunning: boolean
  }
  humanName: string
  projectPath?: string
  // The running installation's wake floors; workspace cadence values below them are clamped up.
  wakeFloors?: WakeFloors
}

export type WakeFloors = { leadSec: number; workerSec: number; leadBackoffMaxMultiplier: number }

export type Paged<T> = {
  items: T[]
  page: number
  pageSize: number
  total: number
  totalPages: number
}

export type LiveItem = {
  source: 'task' | 'memory' | 'channel'
  timestamp: string
  payload: Record<string, unknown>
}

export type TaskList = {
  id: string
  title: string
  agent: string | null
  projectPath: string | null
  tags: string[]
  taskStats: {
    total: number
    done: number
    inProgress: number
    blocked: number
  }
}

export type TaskEvent = {
  id: number
  listId: string
  taskId: string | null
  eventType: string
  actorAgent: string | null
  actorAgentId?: string
  actorAgentDisplayName?: string
  actorAgentRoles?: string[]
  actorAgentLabel?: string
  createdAt: string
  payload: Record<string, unknown> | null
}

export type ChannelMessage = {
  type: 'message'
  topic: string
  sender?: string
  message: string
  timestamp: string
  eventType?: string
  eventTaskId?: string
  eventStatus?: string
  metadata?: Record<string, unknown>
}

export type MemoryEvent = {
  timestamp: string
  namespace: string
  action: string
  entity: string
  actorAgent?: string
  sessionId?: string
  projectPath?: string
  metadata?: Record<string, unknown>
}

export type RuntimeLogRecord = {
  timestamp: string
  level: 'debug' | 'info' | 'warn' | 'error'
  namespace?: string
  component: string
  event: string
  message?: string
  data?: Record<string, unknown>
}

export const TASK_KIND_OPTIONS = [...TASK_KINDS]

export type SearchResult = {
  source: string
  sessionId?: string
  path?: string
  scope?: string
  projectPath?: string
  updatedAt: string
  score: number
  snippet: string
  sensitivity?: string
  key?: string
  supersedesId?: string
  memoryType?: string
  topic?: string
  confidence?: string
  visibility?: 'workspace' | 'global'
  visibilityReason?: string
  workspaceId?: string
}

export type LessonRecord = {
  id: string
  sessionId: string | null
  category: string
  title: string
  insight: string
  confidence: number
  importance: number
  sensitivity: string
  supersedesId: string | null
  createdAt: string
  updatedAt: string
  metadata: Record<string, unknown> | null
  key: string | null
  status: 'active' | 'expired'
}

export type MemoryStats = {
  docs: {
    total: number
    byScope: Record<string, number>
  }
  lessons: {
    total: number
    byCategory: Record<string, number>
  }
  topTopics: Array<{
    topic: string
    count: number
  }>
}

export type TaskReleaseDispatch = {
  eligible: boolean
  reasonCode?: string
  detail?: string
}

export type TaskNode = {
  id: string
  listId: string
  workspaceId?: string
  assignedAgentId?: string | null
  title: string
  displayRef?: string
  summaryTaskId?: string
  summaryTitle?: string
  description?: string
  status: TaskStatus
  priority: number
  complexity: number
  ownerAgent?: string
  sodEvidence?: {
    status: 'clean' | 'fallback_approved' | 'exception_authorized'
    independent?: false
    authorizedBy?: string
    agentId?: string
    stage?: 'review' | 'qa'
    candidateCommit?: string
    reason?: string
    recordedAt?: string
  }
  tags?: string[]
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
  dependsOn: string[]
  blockedBy: string[]
  isReady: boolean
  workflow?: SummaryTaskWorkflowRecord
  releaseId?: string | null
  releaseExecution?: TaskReleaseExecution | string | null
  releaseExecutionMode?: ReleaseExecutionMode | string | null
  releaseDispatch?: TaskReleaseDispatch
  isSummaryTask?: boolean
}

export type TaskIdLookupCandidate = {
  id: string
  listId: string
  title: string
  status: TaskStatus
  priority: number
}

export type TaskIdResolveResponse = {
  ok: boolean
  namespace: string
  candidates: TaskIdLookupCandidate[]
}

export type TaskGraphResponse = {
  metricEvents?: MetricEvent[]
  metricAsOf?: string
  ok: boolean
  namespace: string
  listId: string
  graph: {
    list?: {
      id: string
      title: string
      agent?: string
      projectPath?: string
      tags?: string[]
      createdAt: string
      updatedAt: string
      metadata?: Record<string, unknown>
    }
    tasks: TaskNode[]
    dependencies: Array<{ taskId: string; dependsOnTaskId: string; depType: string; createdAt: string }>
    releases?: ReleaseSummary[]
  }
  portfolio: TaskGraphPortfolioSummary
  events: TaskEvent[]
}

export type TaskGraphPortfolioTaskItem = Pick<TaskNode, 'id' | 'title' | 'status' | 'priority' | 'updatedAt'> & {
  displayRef?: string
  assignedAgentId?: string
  summaryTaskId?: string
  summaryTitle?: string
}

export type TaskGraphPortfolioSummaryRow = {
  id: string
  title: string
  status: TaskStatus
  priority: number
  updatedAt: string
  active: boolean
  parked: boolean
  archived: boolean
  childCount: number
  stageCounts: Record<string, number>
  priorityCounts: Record<string, number>
  blockers: TaskGraphPortfolioTaskItem[]
  bottlenecks: TaskGraphPortfolioTaskItem[]
  staleAssignments: TaskGraphPortfolioTaskItem[]
  nextActions: string[]
}

export type TaskGraphPortfolioSummary = {
  listId: string
  workspaceId?: string
  totalTasks: number
  statusCounts: Record<string, number>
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
  parkedBacklog: { totalTasks: number; statusCounts: Record<string, number>; sample: TaskGraphPortfolioTaskItem[]; truncated: boolean }
  archive: { totalTasks: number; statusCounts: Record<string, number> }
  bottlenecks: TaskGraphPortfolioTaskItem[]
  staleAssignments: TaskGraphPortfolioTaskItem[]
  nextActions: string[]
  note: string
}

export type WorkspaceRecord = {
  id: string
  title: string
  namespace: string
  paths: string[]
  primaryPath?: string
  status: 'active' | 'idle' | 'archived' | 'paused' | 'draining'
  leadAgentId?: string
  leadState: 'missing' | 'provisional' | 'locked'
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
}

export type WorkspaceSummary = {
  metrics?: TaskSnapshotMetrics
  flow?: FlowKpis
  activeReleases?: { id: string; name: string }[]
  workspace: WorkspaceRecord
  taskCounts: Record<TaskStatus, number> & {
    total: number
    inProgress: number
    readyForReview: number
    reviewInProgress: number
    changesRequired: number
    readyForQa: number
    qaInProgress: number
    qaFailed: number
    blockedStale: number
  }
  summaryTask?: { id: string; title: string; status: string; phase?: string; workflow?: string; executionReady?: boolean }
  agentCount: number
  openFindingsCount: number
  openFindingsRawCount: number
  lastActivity?: string
}

export type AgentInstance = {
  id: string
  agentInstanceId?: string
  workspaceId: string
  family: string
  displayName: string
  logicalName?: string
  operatorLabel?: string
  operatorCallsign?: string
  roles: string[]
  sessionId?: string
  isLead: boolean
  leadState?: 'provisional' | 'locked' | 'stale_locked' | 'missing'
  status: 'active' | 'idle' | 'expired' | 'transport_dead'
  registeredAt: string
  updatedAt: string
  lastHeartbeatAt?: string
  sessionUpdatedAt?: string
  isLive?: boolean
  expiresAt?: string
  exitReason?: string
  endState?: 'open' | 'closed' | 'lost' | 'unknown'
  metadata?: Record<string, unknown>
  capacitySuppression?: Record<string, unknown>
  model?: string
  currentTaskTitle?: string
  queueDepth: number
}

export type NamespaceAgentEntry = AgentInstance & {
  namespace?: string
  workspaceTitle: string
  paused?: boolean
  effectivePrReviewAuthorization?: {
    workspaceId: string
    aspects: string[]
    source: 'operator_web' | 'workspace_policy'
  } | null
  terminalBinding?: {
    id: string
    status: 'live' | 'stale' | 'transport_dead' | 'replaced'
    availability?: 'verified' | 'unverified' | 'unavailable'
    availabilityCheckedAt?: string
    sessionId?: string
    tmuxSessionName?: string
    tmuxWindowIndex?: number
    tmuxPaneIndex?: number
    tmuxPaneId?: string
    weztermWindowId?: string
    paneTitle?: string
    lastHeartbeatAt?: string
    updatedAt?: string
    contextUsage?: {
      pct: number
      source: string
      measuredAt: string
      overWindow?: boolean
      calibrated?: boolean
    }
  } | null
  familyPolicy?: {
    effective: boolean
    effectiveMode: 'enabled' | 'disabled'
    configuredGlobal?: boolean
    configuredWorkspace?: 'inherit' | 'enabled' | 'disabled'
    source: 'global' | 'workspace' | 'default'
    reason?: string
    updatedAt?: string
    updatedBy?: string
  }
}

export type LeadTransition = {
  id: string
  workspaceId: string
  prevLeadAgentId?: string
  newLeadAgentId?: string
  trigger: 'manual' | 'implicit-register' | 'stale-expiry' | 'cleared'
  reason?: string
  actorAgentId?: string
  prevLeadState?: 'missing' | 'provisional' | 'locked'
  newLeadState?: 'missing' | 'provisional' | 'locked'
  createdAt: string
  metadata?: Record<string, unknown>
}

export type ReviewFinding = {
  id: string
  workspaceId: string
  taskId: string
  taskTitle?: string
  taskDisplayRef?: string
  authorAgentId: string
  severity: 'critical' | 'high' | 'medium' | 'low'
  category: 'bug' | 'risk' | 'test_gap' | 'design' | 'docs' | 'security'
  title: string
  detail: string
  filePath?: string
  line?: number
  proposedFix?: string
  status: 'open' | 'accepted' | 'rejected' | 'fixed'
  createdAt: string
  updatedAt: string
}

export type TaskReviewFindingResolution = 'open' | 'fixed' | 'accepted_residual_risk' | 'rejected'

export type TaskReviewTimelineEntry = {
  id: string
  at: string
  round: number
  kind:
    | 'created'
    | 'handoff'
    | 'review_started'
    | 'review_verdict'
    | 'rework_started'
    | 'qa_started'
    | 'qa_verdict'
    | 'status'
    | 'finding_opened'
    | 'finding_resolved'
    | 'qa_result'
    | 'metadata_archived'
  title: string
  detail?: string
  actorAgentId?: string
  actorLabel?: string
  status?: { from: string | null; to: string }
  /** The timestamp is the record's last update, not the moment the entry describes. */
  approximateAt?: boolean
  evidence?: { branch?: string; commit?: string }
  finding?: {
    id: string
    severity: ReviewFinding['severity']
    title: string
    status: ReviewFinding['status']
    resolution: TaskReviewFindingResolution
    blocking?: boolean
  }
  qa?: { id: string; outcome: 'pass' | 'fail'; failingChecks?: string[] }
  archivedKeys?: string[]
}

export type TaskReviewTimeline = {
  taskId: string
  rounds: number
  entries: TaskReviewTimelineEntry[]
}

export type QaResult = {
  id: string
  workspaceId: string
  taskId: string
  taskTitle?: string
  taskDisplayRef?: string
  agentId: string
  outcome: 'pass' | 'fail'
  executedChecks: string[]
  failingChecks?: string[]
  notes?: string
  createdAt: string
}

export type WorkspaceBootstrap = {
  workspace: WorkspaceRecord
  me?: AgentInstance
  lead?: AgentInstance
  agents: AgentInstance[]
  brief: WorkspaceBrief
  roleBriefs?: RoleBrief[]
  agentBrief?: AgentBrief
  consistencyChecks?: MemoryConsistencyCheck[]
  execution?: WorkspaceExecutionSummary
  tasks: {
    assignedToMe: TaskNode[]
    readyForMyRoles: Record<string, TaskNode[]>
    blockedRelevant: TaskNode[]
  }
  reviews: {
    openFindings: ReviewFinding[]
  }
  qa: {
    recentResults: QaResult[]
  }
}

export type WorkspaceExecutionSummary = {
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
    status: string
    taskKind: string
    updatedAt: string
    summaryTaskId?: string
  }
}

export type WorkspaceBrief = {
  workspaceId: string
  title: string
  lead?: string
  activeAgentCount: number
  currentSummaryTask?: {
    id: string
    title: string
    status: BoardStatus
    kind?: string
    workflow?: string
    phase?: string
    planStatus?: string
    executionReady?: boolean
    executionMode?: string
    rosterStartupPolicy?: string
  }
  livingBriefSummaryTaskId?: string
  livingBrief?: string
  blockers: Array<{
    id: string
    title: string
  }>
  openFindings: string[]
  qaSignals: string[]
  memoryHighlights: string[]
  text: string
}

export type RoleBrief = {
  workspaceId: string
  role: string
  focus: string[]
  immediateWork: string[]
  blockers: string[]
  memoryHighlights: string[]
  text: string
}

export type MemoryConsistencyCheck = {
  id: string
  severity: 'high' | 'medium'
  kind: string
  title: string
  detail: string
  taskId?: string
}

export type AgentBrief = {
  workspaceId: string
  agentId: string
  displayName: string
  roles: string[]
  assignedWork: string[]
  actionableWork: string[]
  relevantFindings: string[]
  qaSignals: string[]
  memoryHighlights: string[]
  text: string
}

export type WorkspaceTerminalSessionView = {
  agentId: string
  displayName: string
  family: string
  model?: string
  roles: string[]
  isLead: boolean
  sessionId?: string
  sessionStatus: 'active' | 'detached' | 'dead' | 'missing' | 'stale'
  hostId?: string
  sessionTitle?: string
  sessionUpdatedAt?: string
  projectPath?: string
  lastMessage?: string
  activityState?: 'waiting_for_human' | 'blocked' | 'idle' | 'active'
  activityReason?: string
  activityUpdatedAt?: string
  capacitySuppressed?: boolean
  capacitySuppressionReason?: string
  capacityNextRetryAt?: string
  launchCommand: string
  startupPrompt: string
  warmStart?: boolean
  predecessorId?: string
}

export interface TerminalInvocation {
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  description: string
}

export interface TerminalMatchPolicy {
  description: string
  expectedLabel: string
}

export interface TerminalAttachPlan {
  provider: string
  discovery?: TerminalInvocation
  matchPolicy?: TerminalMatchPolicy
  focus?: TerminalInvocation
  spawn: TerminalInvocation
}

export type WorkflowRosterSlot = {
  id: string
  summaryTaskId: string
  workspaceId: string
  phase: string
  family: ExecutionAgentFamily
  role: string
  label?: string
  status?: 'expected' | 'assigned' | 'active' | 'cleared'
  assignedAgentId?: string
  lastMatchedAt?: string
  intervalSec?: number
  model?: string
  profile?: string
}

export type ExpectedTerminalSlot = {
  slotId?: string
  label: string
  family: ExecutionAgentFamily
  role: string
  status?: 'expected' | 'assigned' | 'active' | 'cleared'
  assignedAgentId?: string
  lastMatchedAt?: string
  intervalSec?: string
  model?: string
  profile?: string
}

export type ExecutionPlan = {
  id: string
  workspaceId: string
  summaryTaskId?: string
  title: string
  taskKind: string
  spec?: string
  cadenceProfile: string
  worktreeStrategy: string
  status: string
  createdBy?: string
  createdAt: string
  updatedAt: string
}

export type ExecutionAgent = {
  id: string
  planId: string
  family: ExecutionAgentFamily
  role: string
  label: string
  intervalSec: number
  model?: string
  profile?: string
  status: string
  lastRunAt?: string
  nextRunAt?: string
  lastExitCode?: number
  lastSummary?: string
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export type ExecutionRun = {
  id: string
  planId: string
  executionAgentId: string
  status: string
  pid?: number
  startedAt: string
  endedAt?: string
  exitCode?: number
  cwd?: string
  worktreePath?: string
  reason?: string
  summary?: string
}

export type ExecutionLog = {
  id: number
  runId: string
  stream: 'stdout' | 'stderr' | 'event'
  seq: number
  timestamp: string
  message: string
}

export type ExecutionPreflightCheck = {
  key: string
  label: string
  status: 'pass' | 'warn' | 'fail'
  detail: string
}

export type ExecutionPreflightResult = {
  family: ExecutionAgentFamily
  overall: 'pass' | 'warn' | 'fail'
  binaryPath?: string
  checks: ExecutionPreflightCheck[]
  checkedAt: string
}

export type ExecutionPlanDetail = {
  plan: ExecutionPlan
  workspace?: {
    id: string
    title: string
    paths: string[]
    primaryPath?: string
    status: string
  }
  agents: ExecutionAgent[]
}

export type ExecutionAgentDraft = {
  family: ExecutionAgentFamily
  role: string
  label: string
  intervalSec: string
  model: string
  profile: string
}

export type WorkflowType = 'delivery' | 'review' | 'analysis'

export const BOARD_STATUSES = [
  'draft',
  'ready',
  'in_progress',
  'ready_for_review',
  'review_in_progress',
  'changes_required',
  'ready_for_qa',
  'qa_in_progress',
  'qa_failed',
  'blocked',
  'tested',
  'done'
] as const

export type BoardStatus = typeof BOARD_STATUSES[number]

export {
  type TaskStatus,
  TASK_STATUSES as TASK_STATUS_OPTIONS,
  TASK_STATUS_TRANSITIONS,
  canTransitionTaskStatus
} from './shared/status.js'

export type ChannelTopicSummary = {
  topic: string
  totalMessages: number
  lastTimestamp: string
  lastSender: string | null
  lastMessage: string
}

export type MemoryOptionsResponse = {
  ok: boolean
  namespace: string
  scopes: string[]
  agents: string[]
  memoryTypes: string[]
  topics: string[]
  dayOptions: number[]
}

export interface MemoryHierarchyRecordSummary {
  id: string
  title: string
  updatedAt: string
  preview: string
}

export interface MemoryHierarchyCategory {
  name: string
  lastUpdatedAt: string
  count: number
  recentRecords: MemoryHierarchyRecordSummary[]
}

export interface MemoryHierarchyNamespace {
  name: string
  lastUpdatedAt: string
  count: number
  categories: MemoryHierarchyCategory[]
}

export interface MemoryHierarchyWorkspace {
  id: string
  title: string
  namespaces: MemoryHierarchyNamespace[]
}

export interface MemoryHierarchyTree {
  workspaces: MemoryHierarchyWorkspace[]
  generatedAt: string
}

export interface MemoryHierarchyRecord extends MemoryHierarchyRecordSummary {
  workspaceId: string
  namespace: string
  category: string
  body: string
  frontmatter: Record<string, unknown>
  auditLog: Array<{ label: string; value: unknown }>
  relatedLinks: string[]
}

export interface MemoryRecordsPage {
  items: MemoryHierarchyRecord[]
  nextCursor?: string
  total: number
}

export type MemoryTreeWorkspace = MemoryHierarchyWorkspace
export type MemoryRecordDetail = MemoryHierarchyRecord
