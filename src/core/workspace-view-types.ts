import type { taskReleaseScope } from './release-scope.js'
import type { buildIntegrationQueue, releaseRunway } from './integration-queue.js'
import type { LeadReleaseProgress } from './lead-release-progress.js'
import type { AgentRole } from '../agents.js'
import type { TaskKind } from '../shared-task-kinds.js'
import type { TaskStatus } from '../tasks/status.js'
import type { CuratedMemoryLayer } from '../memory/files.js'
import type { CapacityRunwayReport } from './capacity-runway.js'
import type { MemoryConsistencyCheck } from './memory-consistency.js'
import type { MemoryDigests } from './memory.js'
import type { SearchResult, ClippedText } from './memory-search.js'
import type { LastActivityDigest } from './session-records.js'
import type { TaskActivityClassification } from './task-execution-tracking.js'
import type { TaskRecord } from './task-record-types.js'
import type { SessionWatchdogResult } from '../terminal/session-watchdog.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { WorkspaceRecord } from './workspaces.js'
import type { ReviewFindingRecord, QaResultRecord } from './findings.js'
import type { WorkspaceMyWorkFindingItem, WorkspaceMyWorkQaItem } from './workspace-view.js'
import type { WorkConservationStall } from './work-conservation.js'
import type { AgentLossReadIncident } from './unexpected-agent-loss.js'
import type { LeadWakeCadenceDiagnostic } from './lead-wake-diagnostics.js'

export interface ProgressiveDisclosure {
  truncated?: boolean
  detailRef?: string
  totalCount?: number
}

export interface ChannelAttentionItem {
  type: 'message'
  topic: string
  sender: string
  message: string
  timestamp: string
  eventType?: string
  eventTaskId?: string
  eventStatus?: string
  // A completion the lead has not explicitly acknowledged by its ledger event id.
  pendingCompletion?: boolean
  completionEventId?: number
  // Stable id of the stored message: the channel messageId for socket-persisted rows, a
  // `db:<rowid>` key for runtime notices in the messages table (task b5224c6a).
  messageId?: string
  metadata?: Record<string, unknown>
}

/** One undelivered-until-acknowledged message or status notice in the check-in inbox. */
export interface WorkspaceMyWorkInboxItem {
  id: string
  topic: string
  sender: string
  timestamp: string
  message: string
  // Set only by MCP compaction of a compact response whose body was clipped; the service and the
  // full detail (`detail: "full"` at the same cursor) carry the complete text for every store.
  // Clipping never acknowledges the item.
  truncated?: boolean
  eventType?: string
  eventTaskId?: string
  eventStatus?: string
  priority: number
}

/**
 * Durable paged inbox of every relevant unacknowledged message and task-status notice (task
 * b5224c6a). Each store (messages table, channel-events files with their archived days) is read
 * in arrival order from the per-agent frontier; a page is a prefix of each store's unacknowledged
 * rows, so `nextCursor` never passes an undelivered item. `pendingCount` counts everything still
 * unacknowledged, pages already delivered without an acknowledgement included, so paging never
 * lowers it; `hasMore` says rows remain after this page, still to be delivered or still to be
 * examined: an empty page with `hasMore` means the call's scan allowance went to rows not for
 * this agent, and the next page continues past them. Only an explicit `acknowledgeCursor`
 * advances the frontier.
 */
export interface WorkspaceMyWorkInbox {
  items: WorkspaceMyWorkInboxItem[]
  pendingCount: number
  hasMore: boolean
  // A scan allowance was spent (500 examined rows per store, from the acknowledgement);
  // pendingCount is then a lower bound. Paging and acknowledging continue from where the scan
  // stopped.
  scanTruncated?: boolean
  // The durable frontier this page started from: messages-table rowid and channel file position.
  acknowledged?: { messageRowId: number; channelPosition: string }
}

export interface WorkspaceMyWorkTaskItem {
  id: string
  title: string
  displayRef: string
  summaryTaskId?: string
  summaryTitle?: string
  status: TaskStatus
  priority: number
  complexity: number
  updatedAt: string
  kind?: TaskKind
  releaseId?: string
  releaseState?: 'planned' | 'active' | 'released' | 'cancelled'
  assignedAgentId?: string
  claimMode?: 'assigned' | 'role_pull'
  queuePosition?: number
  queueReasons?: string[]
  visibilityReason?: string
  warmStart?: boolean
  predecessorId?: string
  blockerTaskIds?: string[]
  blockerTitles?: string[]
  blockerStatuses?: TaskStatus[]
  sodEvidence?: WorkspaceTaskSodEvidence
  execution?: WorkspaceMyWorkTaskExecutionItem
}

export interface WorkspaceTaskSodEvidence {
  status: 'clean' | 'fallback_approved' | 'exception_authorized'
  independent?: false
  authorizedBy?: string
  agentId?: string
  stage?: 'review' | 'qa'
  candidateCommit?: string
  reason?: string
  recordedAt?: string
}

export interface WorkspaceMyWorkTaskExecutionItem {
  inProgressSince?: string
  firstWorkEvidenceAt?: string
  firstWorkEvidenceSource?: string
  lastActivityAt?: string
  lastActivitySource?: string
  lastActivityPhase?: string
  lastActivityNote?: string
  evidenceWindowSeconds?: number
  ageSeconds?: number
  needsFirstEvidence?: boolean
  staleInProgress?: boolean
  staleInProgressAlertAt?: string
  classification?: TaskActivityClassification
  recommendedAction?: string
}

export type { WorkspaceMyWorkFindingItem, WorkspaceMyWorkQaItem } from './workspace-view.js'

export interface WorkspaceMyWorkLeadAgentItem {
  id: string
  displayName: string
  family: string
  roles: AgentRole[]
  lastSeenAt?: string
  assignmentCount?: number
}

/**
 * A live pane holding an expired identity: the CLI is still running there, but the roster lost the
 * agent, so the fleet quietly lost a slot while work queued. Before this existed the only way to
 * find one was to read `tmux list-panes` by hand and diff it against the roster — which is how the
 * six silent expiries of ag-codorq-zeta in 25 hours were noticed at all.
 */
export interface WorkspaceMyWorkStrandedPaneItem {
  agentId: string
  displayName?: string
  family: string
  roles: AgentRole[]
  /** tmux coordinates of the pane, so the lead can address it without a manual list-panes diff. */
  paneKey: string
  /** What is running in that pane, i.e. the evidence this is stranded rather than dead. */
  currentCommand: string
  expiredAt?: string
  exitReason?: string
  assignmentCount: number
  recoverySuggestion: string
}

export interface WorkspaceMyWorkStaleAssignmentItem {
  id: string
  title: string
  displayRef?: string
  summaryTaskId?: string
  summaryTitle?: string
  status: TaskStatus
  priority: number
  assignedAgentId: string
  updatedAt: string
  recoverySuggestion?: string
}

export interface WorkspaceMyWorkStaleInProgressItem {
  id: string
  title: string
  displayRef?: string
  summaryTaskId?: string
  summaryTitle?: string
  status: TaskStatus
  priority: number
  updatedAt: string
  assignedAgentId?: string
  inProgressSince: string
  ageSeconds: number
  evidenceWindowSeconds: number
  alertAt?: string
  classification?: TaskActivityClassification
  lastActivityAt?: string
  lastActivitySource?: string
  lastActivityPhase?: string
  terminalBindingStatus?: TerminalBindingRecord['status']
  recommendedAction?: string
  recoveryDisabled?: boolean
}

export interface WorkspaceMyWorkDeliveryItem {
  id: string
  title: string
  status: TaskStatus
  priority: number
  updatedAt: string
  activePhase?: string
  healthSnapshot?: any
  latestOperatorNote?: any
  stalled?: boolean
  agentAvailability?: Record<string, { idle: number; active: number }>
}

export interface WorkspaceMyWorkSessionWatchdogItem {
  agentId: string
  taskId?: string
  taskTitle?: string
  status: SessionWatchdogResult['status']
  reason: string
  recommendation: string
  alertedAt?: string
  stalledForSeconds?: number
}

// Bounded open-work snapshot for routine lead sweeps: fixed-size stage counts so
// the lead sees the full open-work volume without pulling the whole task graph, and
// knows which sliced buckets were truncated (i.e. when to go deep with task_graph).
export interface WorkspaceMyWorkOpenWorkSummary {
  byStatus: Record<string, number>
  total: number
  executableDrafts: number
  truncatedBuckets: string[]
}

export interface WorkspaceMyWorkLeadView {
  unexpectedAgentLoss?: { unresolvedCount: number; incidents: AgentLossReadIncident[] }
  currentSummaryScope?: ReturnType<typeof taskReleaseScope>
  deliveryInvariant?: string
  /** Release-first reconciliation: active release stages, idle fleet and one next action with its owner. */
  releaseProgress?: LeadReleaseProgress
  integrationQueue?: ReturnType<typeof buildIntegrationQueue>
  releaseRunway?: ReturnType<typeof releaseRunway>
  liveAgents: WorkspaceMyWorkLeadAgentItem[]
  staleAssignments: WorkspaceMyWorkStaleAssignmentItem[]
  staleInProgress: WorkspaceMyWorkStaleInProgressItem[]
  sessionWatchdog: WorkspaceMyWorkSessionWatchdogItem[]
  unrouted: WorkspaceMyWorkTaskItem[]
  unroutedUnchangedIds?: string[]
  rolePullReady?: WorkspaceMyWorkTaskItem[]
  rolePullReadyUnchangedIds?: string[]
  executableDrafts?: WorkspaceMyWorkTaskItem[]
  executableDraftsUnchangedIds?: string[]
  transportDeadAgents: WorkspaceMyWorkLeadAgentItem[]
  strandedPanes: WorkspaceMyWorkStrandedPaneItem[]
  capacityRunway?: CapacityRunwayReport
  activeDeliveries?: WorkspaceMyWorkDeliveryItem[]
  openWork?: WorkspaceMyWorkOpenWorkSummary
}

export interface WorkspaceMyWorkResponse {
  ok: true
  workspaceId: string
  agentId: string
  agentInstanceId?: string
  logicalName?: string
  operatorLabel?: string
  displayName?: string
  /** Compact guidance repeated on startup and resumed check-ins so existing sessions receive it. */
  operatorOutputReminder: string
  family?: string
  roles?: AgentRole[]
  model?: string
  effortLevel?: string
  worktreePath?: string
  detail?: 'compact' | 'full'
  /**
   * Present when the requesting agent is excluded from scheduler dispatch but its
   * identity is still valid (e.g. no_work_evidence_after_assignment). Without this,
   * a guard-blocked agent's check-in is indistinguishable from a genuinely empty
   * queue, to the agent and to the operator watching its pane (finding a50d34d3).
   */
  dispatchability?: {
    excluded: true
    reason: WorkspaceIdleReportDiagnostic['reason']
    details?: string
  }
  assignedToMe: WorkspaceMyWorkTaskItem[]
  assignedToMeUnchangedIds?: string[]
  /** Assigned ready tasks held until their release becomes active. */
  releaseHeld: WorkspaceMyWorkTaskItem[]
  myInProgress: WorkspaceMyWorkTaskItem[]
  myInProgressUnchangedIds?: string[]
  myBlocked: WorkspaceMyWorkTaskItem[]
  myBlockedUnchangedIds?: string[]
  readyForMyRoles: Record<string, WorkspaceMyWorkTaskItem[]>
  readyForMyRolesUnchangedIds?: Record<string, string[]>
  openFindings: WorkspaceMyWorkFindingItem[]
  openFindingsUnchangedIds?: string[]
  openFindingsTotal?: number
  recentResults: WorkspaceMyWorkQaItem[]
  recentResultsUnchangedIds?: string[]
  recentResultsTotal?: number
  channelAttention: ChannelAttentionItem[]
  channelAttentionTotal?: number
  inbox?: WorkspaceMyWorkInbox
  presenceRemediation?: {
    status: 'needs_rebind'
    reason: WorkspaceIdleReportDiagnostic['reason']
    details?: string
    message: string
    requiredAction: string
  }
  leadView?: WorkspaceMyWorkLeadView
  /** Ordered durable events not yet acknowledged by this logical agent. */
  changesSinceLastCheck?: Array<{
    id: string
    sequence: number
    type: string
    taskId?: string
    agentId?: string
    actorAgentId?: string
    createdAt: string
    payload?: Record<string, unknown>
  }>
  noChange?: boolean
  // The event page was cut at its cap: the lists are a complete snapshot and nextCursor stops at
  // the last returned event, so the caller should follow up immediately for the rest.
  moreChanges?: boolean
  nextCursor?: string
  cursorExpired?: boolean
  fullResyncRequired?: boolean
}

export interface WorkspaceIdleReportAgent {
  id: string
  displayName: string
  family: string
  roles: AgentRole[]
  lastHeartbeatAt?: string
  ageSeconds?: number
  // Set when the agent's model is fenced out of routine automatic routing by cost. Such an agent
  // is genuinely idle and genuinely eligible, just not for ordinary work, so it would otherwise
  // read to a lead as an unexplained idle pane that the scheduler keeps skipping.
  exceptionalUse?: {
    model: string
    minTaskComplexity: number
    reason: string
    prReviewAuthorization?: {
      workspaceId: string
      aspects: string[]
      source: 'operator_web' | 'workspace_policy'
    }
  }
}

export interface WorkspaceIdleReportBusyAgent extends WorkspaceIdleReportAgent {
  currentTaskId: string
  currentTaskTitle: string
}

export interface WorkspaceIdleReportDiagnostic {
  agentId: string
  displayName: string
  family: string
  roles: AgentRole[]
  reason: 'stale_identity' | 'duplicate_identity' | 'missing_binding' | 'paused' | 'family_paused' | 'agent_family_disabled' | 'quota_blocked' | 'provider_capacity_blocked' | 'adapter_transport_stalled' | 'dead_pane' | 'shell_pane_no_agent' | 'no_current_channel_state' | 'no_current_occupant_confirmation' | 'no_work_evidence_after_assignment' | 'expired' | 'not_reported'
  details?: string
}

export interface WorkspaceIdleReportTask {
  id: string
  listId: string
  title: string
  displayRef: string
  summaryTaskId?: string
  summaryTitle?: string
  status: TaskStatus
  priority: number
  complexity: number
  ownerAgent?: string
  assignedAgentId?: string
  requiredRoles: AgentRole[]
  sodEvidence?: WorkspaceTaskSodEvidence
  updatedAt: string
  wakeBackoff?: {
    agentId: string
    consecutiveNoOpCount: number
    lastWakeAt?: string
    reason?: string
  }
}

export interface WorkspaceIdleReportPairing {
  agentId: string
  taskId: string
  taskTitle: string
  taskDisplayRef: string
  reason: string
}

export interface WorkspaceIdleReportWakeDeliveryEntry {
  kind: string
  taskId?: string
  taskTitle?: string
  agentId?: string
  targetDisplayName?: string
  reasonCode: string
  reason: string
  target?: string
  timestamp: string
}

export interface WorkspaceIdleReportWakeDeliverySummary {
  attempted: number
  sent: number
  skipped: number
  reasonCodes: Record<string, number>
  targetDisplayNames: string[]
  recent: WorkspaceIdleReportWakeDeliveryEntry[]
  // The counts above are a bounded sample of the most recent scheduler-channel rows, not an
  // absolute workspace-wide total. In a busy multi-agent workspace, unrelated wake activity for
  // OTHER tasks/agents can evict a specific task's own genuine attempts out of that window,
  // making attempted/sent read as 0 even though real delivery attempts happened and are durably
  // recorded on the task itself (metadata.assignedNotClaimed / metadata.assignedClaim) -- finding
  // da853f89 reported exactly this shape. truncated is true when the window may not cover the
  // workspace's full recent history; consult a specific task's own metadata history for
  // authoritative per-task evidence rather than treating this summary as exhaustive.
  windowSize: number
  truncated: boolean
}

export interface WorkspaceIdleReport {
  unexpectedAgentLoss?: { unresolvedCount: number; incidents: AgentLossReadIncident[] }
  expiredWorktreeRetentions?: Array<{
    taskId: string
    title: string
    status: string
    worktreePath?: string
    owner: string
    reason: string
    expiresAt: string
  }>
  integrationQueue?: ReturnType<typeof buildIntegrationQueue>
  releaseRunway?: ReturnType<typeof releaseRunway>
  ok: true
  workspaceId: string
  generatedAt: string
  maintenanceMode?: {
    status: 'paused' | 'draining'
    activeAgentCount: number
    isDrained: boolean
  }
  idleAgents: WorkspaceIdleReportAgent[]
  busyAgents?: WorkspaceIdleReportBusyAgent[]
  actionableTasks: {
    ready: WorkspaceIdleReportTask[]
    ready_for_review: WorkspaceIdleReportTask[]
    ready_for_qa: WorkspaceIdleReportTask[]
    changes_required: WorkspaceIdleReportTask[]
    tested: WorkspaceIdleReportTask[]
  }
  suggestedPairings: WorkspaceIdleReportPairing[]
  nonDispatchableDiagnostics?: WorkspaceIdleReportDiagnostic[]
  wakeDelivery?: WorkspaceIdleReportWakeDeliverySummary
  familyPauses?: WorkspaceFamilyPauseRecord[]
  leadAction?: {
    stalled: boolean
    reasons: string[]
  }
  leadWakeBackoff?: {
    leadAgentId: string
    consecutiveNoOpCount: number
    cooldownMs: number
    lastDecision?: LeadWakeDecision
    runtimeStateAvailable?: boolean
    durableDecision?: {
      workspaceId: string
      agentId: string
      at: string
      target?: string
      kind: string
      outcome: 'attention_only' | 'terminal_delivery_recorded' | 'suppressed' | 'held' | 'escalated'
      reason: string
      terminalSubmission: 'verified' | 'inserted_unsubmitted' | 'not_attempted' | 'unknown'
      source: 'scheduler_record'
    }
    cadence?: LeadWakeCadenceDiagnostic
  }
  // Per-agent automated-wake acknowledgement. Answers the question the delivery counts above
  // cannot: whether a prompt recorded as sent was ever consumed. `processAlive` is reported
  // separately from `state` on purpose -- a live pane sitting on an unconsumed prompt is the case
  // that used to read as acknowledged.
  wakeAcknowledgement?: WakeAcknowledgementState[]
  // Per-lane ready runway, capacity gaps and lead recommendations from the last evaluation; the
  // same object the lead wake and the lead view carry (see capacity-runway.ts).
  capacityRunway?: CapacityRunwayReport
  workConservation?: WorkConservationStall
}

/**
 * Why the last lead-wake pass did what it did. Without this the backoff numbers are unreadable:
 * a streak sitting at 0 looks identical whether the cause genuinely changed or an unrelated churn
 * row reset it, which is exactly the ambiguity task 9a1104ce was filed on. Bounded on purpose —
 * one outcome, one short reason, one flag, one timestamp.
 */
export interface LeadWakeDecision {
  outcome: 'injected' | 'attention_only' | 'delivery_failed' | 'suppressed_unchanged' | 'suppressed_cooldown' | 'suppressed_no_actionable_work' | 'escalated'
  reason: string
  causeChanged: boolean
  at: string
}

export interface WorkspaceMyWorkUnavailableResponse {
  ok: false
  workspaceId: string
  agentId: string
  reconnectRequired: boolean
  errorCode: 'workspace_not_found' | 'agent_not_found' | 'agent_not_active' | 'agent_not_live' | 'agent_workspace_mismatch' | 'identity_conflict' | 'agent_paused' | 'agent_family_paused' | 'agent_family_disabled' | 'stale_self_identity' | 'agent_not_dispatchable'
  message: string
  currentStatus?: string
  suggestedAgentId?: string
  requiredAction?: string
  presenceRemediation?: WorkspaceMyWorkResponse['presenceRemediation']
}

export interface WorkspaceFamilyPauseRecord {
  family: string
  paused: true
  reason?: string
  until?: string
  updatedAt?: string
  updatedBy?: string
}

export interface WorkspaceBootstrap {
  workspace?: WorkspaceRecord
  me?: AgentInstanceRecord
  lead?: AgentInstanceRecord
  agents?: AgentInstanceRecord[]
  brief?: WorkspaceBrief
  roleBriefs?: RoleBrief[]
  agentBrief?: AgentBrief
  consistencyChecks?: MemoryConsistencyCheck[]
  preferences?: SearchResult[]
  memoryDigests?: MemoryDigests
  memory?: {
    global: SearchResult[]
    family: SearchResult[]
    workspace: SearchResult[]
    task: SearchResult[]
    curated?: {
      global?: CuratedMemoryLayer
      workspace?: CuratedMemoryLayer
    }
    digests: MemoryDigests
  }
  tasks?: {
    assignedToMe: TaskRecord[] | WorkspaceMyWorkTaskItem[]
    readyForMyRoles: Record<string, TaskRecord[] | WorkspaceMyWorkTaskItem[]>
    blockedRelevant?: TaskRecord[] | WorkspaceMyWorkTaskItem[]
    myInProgressCount?: number
    readyForMyRolesCount?: number
  }
  reviews?: {
    openFindings: ReviewFindingRecord[]
  }
  qa?: {
    recentResults: QaResultRecord[]
  }
  lite?: boolean
}

export interface WorkspaceBrief extends ProgressiveDisclosure {
  workspaceId: string
  title: string
  lead?: string
  activeAgentCount: number
  liveAgentCount: number
  currentSummaryTask?: {
    id: string
    title: string
    status: TaskStatus
    kind?: TaskKind
    workflow?: string
    phase?: string
    planStatus?: string
    reviewStatus?: string
    analysisStatus?: string
    executionReady?: boolean
  }
  livingBriefSummaryTaskId?: string
  livingBrief?: string
  livingBriefClipped?: ClippedText
  lastActivityDigest?: LastActivityDigest
  blockers: Array<{ id: string; title: string }>
  openFindings: string[]
  qaSignals: string[]
  memoryHighlights: string[]
  memoryDigests?: MemoryDigests
  preferences: string[]
  preferencesClipped?: ClippedText[]
  text: string
}

export interface RoleBrief {
  workspaceId: string
  role: AgentRole
  agentId?: string
  focus: string[]
  immediateWork: string[]
  blockers: string[]
  memoryHighlights: string[]
  memoryDigests?: MemoryDigests
  preferences: string[]
  text: string
}

export interface AgentBrief extends ProgressiveDisclosure {
  workspaceId: string
  agentId: string
  displayName: string
  worktreePath?: string
  roles: AgentRole[]
  assignedWork: string[]
  actionableWork: string[]
  relevantFindings: string[]
  qaSignals: string[]
  memoryHighlights: string[]
  memoryDigests?: MemoryDigests
  preferences: string[]
  preferencesClipped?: ClippedText[]
  text: string
}

/**
 * What the runtime knows about the last automated prompt injected into one binding, and whether
 * the agent ever acted on it.
 *
 * The distinction this type exists for: a presence heartbeat proves the process is alive, not that
 * the queued prompt was consumed. A field report on 0.4.0 showed 71 automated lead wakes counted as
 * delivered and retried through the night while the pane sat mid-turn, because a heartbeat cleared
 * the pending wake every time. Acknowledgement therefore requires an identity-bearing agent action
 * (a check-in read or a durable task write), and unacknowledged redelivery is capped instead of
 * repeating forever.
 */
export interface WakeAcknowledgementState {
  workspaceId: string
  agentId: string
  bindingId: string
  target: string
  taskId: string
  title: string
  /** Prompt lifecycle, independent of process liveness. */
  state: 'delivered' | 'pending' | 'acknowledged' | 'unreachable' | 'retry_cap_reached'
  /** A post-wake heartbeat advanced: the process is alive. Never sufficient to acknowledge. */
  processAlive: boolean
  deliveredAt: string
  /** Consecutive deliveries that expired without action evidence. */
  unacknowledgedCount: number
  retryCap: number
  acknowledgedAt?: string
  capReachedAt?: string
}
