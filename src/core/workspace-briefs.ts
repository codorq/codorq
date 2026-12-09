import { buildTaskDisplayRef, isExecutableDraftTask } from './task-presentation.js'
export { buildTaskDisplayRef, isExecutableDraftTask } from './task-presentation.js'
import { taskReleaseScope } from './release-scope.js'
import { extractRetentionRecord } from './worktree-disk-report.js'
import { buildIntegrationQueue, integrationQueueReasons, releaseRunway, LEAD_DELIVERY_INVARIANT } from './integration-queue.js'
import { buildLeadReleaseProgress } from './lead-release-progress.js'
import { agentHoldsLanePin, agentRetainsQueuePin, listRoleReadyWorkForAgentWithCapabilities, rankAndFenceTasksForAgent, buildWorkspaceQueueContext, selectActiveSummaryTask, selectWorkspaceBriefSummary } from './brief-queue-policy.js'
export { agentHoldsLanePin, agentRetainsQueuePin, listRoleReadyWorkForAgentWithCapabilities } from './brief-queue-policy.js'
import { readSodException, sodExceptionFor } from './sod-exception.js'
import { projectFlowKpis, projectTaskSnapshot, type FlowKpis, type TaskSnapshotMetrics } from './task-metrics.js'
// Workspace-briefs aggregators extracted from service.ts (split slice FINAL).
// These are the cross-domain read/compose surfaces: workspaceBootstrap,
// workspaceMyWork, workspaceIdleReport, workspaceBrief/agentBrief/roleBrief,
// workspace summaries, and channel-history attention reads. They aggregate
// tasks, agents, sessions, findings/QA, summary-workflow, memory, and
// scheduler state through WorkspaceBriefsDeps closures — no raw domain SQL
// beyond the reads that always lived here. Identity/register/reaper/wake/
// binding internals and tasks-CRUD orchestration stay in service.ts and are
// injected (getDispatchableAgentsAsync, wake markers,
// backlog fill, stage-pin repair, watchdog alerts).
// Bodies and payload-shaping/truncation logic are moved verbatim; original
// method-level indentation is preserved to keep the diff literal.
import type { StorageAdapter } from '../db/adapter.js'
import type { CapacityRunwayReport } from './capacity-runway.js'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  requiredRolesSpecificity, AGENT_ROLES, agentSatisfiesRequiredRoles, roleSatisfies, type AgentRole } from '../agents.js'
import { GLOBAL_TOPICS, channelAttentionPriority, isMessageRelevantToAgent, parseAudienceMetadata } from '../channel/namespace.js'
import { CHANNEL_HISTORY_ARCHIVE_DIR, forEachChannelHistoryLine, type ChannelReadDiagnostics } from '../channel/socket.js'
import { type AgentCapabilityRow, EXCEPTIONAL_USE_MIN_TASK_COMPLEXITY, isExceptionalUseModel } from '../db/capability.js'
import { resolveOperatorPrReviewerAuthorization } from './pr-reviewer-authorization.js'
import { isSkillFamily } from '../shared-skill-families.js'
import {
  type EffectiveAgentFamilyPolicy,
  type ExecutionAgentFamily,
  isFamilyAutonomousAllowed
} from './agent-family-policy.js'
import { isTaskKind } from '../shared-task-kinds.js'
import { comparePriority } from '../tasks/priority.js'
import { ROLE_STATUS_MAP, getImpliedRoleForReadyStatus, isTerminalTaskStatus, usesFixOwnerFallbackLane, type TaskStatus } from '../tasks/status.js'
import { evaluateSessionWatchdog, type SessionWatchdogResult } from '../terminal/session-watchdog.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS } from './agent-liveness.js'
import { readCanonicalReportingClauses } from './canonical-reporting-contract.js'
import { writeAgentMyWorkMirror } from './agent-work-mirror.js'
import { evaluateLeadIdentityCollisionGate, evaluateStaleSelfIdentityGate } from './identity-diagnostics.js'
import { smartClip, type ClippedText } from './memory-search.js'
import { isStaleTimestamp, normalizeAgentRoles, normalizeStringArray, parseJsonObject, readBooleanFlag, readStringValue } from './metadata-utils.js'
import { resolveWorkspaceHold } from './operator-holds.js'
import { acknowledgeLeadCompletionsAsync, listUnacknowledgedLeadCompletionsAsync, pendingLeadCompletionReasons, pruneLeadCompletionsAsync } from './lead-completions.js'
import { buildPaneCoordinateTarget, compareTasksForIdleReport, describeIdlePairingReason, readWorkspaceFamilyPause } from './scheduler-assignment.js'
import { buildPaneCoordinateKey } from './terminal-identity-liveness.js'
import { detectLeadActionStall } from './scheduler-wake.js'
import { detectWorkConservationStall } from './work-conservation.js'
import { readCurrentLeadWakeSlot } from './lead-wake-cadence.js'
import { projectLeadWakeCadenceDiagnostic } from './lead-wake-diagnostics.js'
import type { WorkConservationDispatchAttempt } from './work-conservation.js'
import { collectAgentOccupiedPanes, type PanePresence, type TerminalBackedAgentSnapshot } from './terminal-identity-liveness.js'
import { TaskUpdateConflictError } from './task-update-conflict.js'
import { readInProgressEvidenceWindowMs, readInProgressExecutionSummary, readStaleInProgressState, type TaskActivityContext } from './task-execution-tracking.js'
import { buildTaskCriticalityMap, isReleaseEligibleForNewClaim, listActionableTasksByStatusFromGraph, readRoutingAssignedAgentId, sortTasksForPullOrder } from './task-visibility.js'
import * as workspaceView from './workspace-view.js'
import type { WorkspaceMyWorkFindingItem, WorkspaceMyWorkQaItem } from './workspace-view.js'
import type { WorkspaceMyWorkInbox, WorkspaceMyWorkInboxItem } from './workspace-view-types.js'
import type { MemoryConsistencyCheckResult } from './memory-consistency.js'
import type { MemoryServiceOptions } from './service-options.js'
import type { SearchResult } from './memory-search.js'
import type {
  AgentBrief,
  ChannelAttentionItem,
  LeadWakeDecision,
  RoleBrief,
  WakeAcknowledgementState,
  WorkspaceBootstrap,
  WorkspaceBrief,
  WorkspaceFamilyPauseRecord,
  WorkspaceIdleReport,
  WorkspaceIdleReportAgent,
  WorkspaceIdleReportBusyAgent,
  WorkspaceIdleReportDiagnostic,
  WorkspaceIdleReportPairing,
  WorkspaceIdleReportTask,
  WorkspaceIdleReportWakeDeliveryEntry,
  WorkspaceIdleReportWakeDeliverySummary,
  WorkspaceMyWorkDeliveryItem,
  WorkspaceMyWorkLeadAgentItem,
  WorkspaceMyWorkLeadView,
  WorkspaceMyWorkResponse,
  WorkspaceMyWorkStaleAssignmentItem,
  WorkspaceMyWorkStaleInProgressItem,
  WorkspaceMyWorkStrandedPaneItem,
  WorkspaceMyWorkTaskItem,
  WorkspaceMyWorkUnavailableResponse,
  WorkspaceTaskSodEvidence
} from './workspace-view-types.js'
import type { TaskGraph, TaskGraphNode, TaskRecord } from './task-record-types.js'
import type { RuntimeSessionRecord, TerminalBindingRecord } from './terminal-binding-types.js'
import type { WorkspaceRecord } from './workspaces.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { SummaryTaskWorkflowRecord, SummaryTaskRosterSlotRecord } from './summary-workflow.js'
import type { ReviewFindingRecord, QaResultRecord } from './findings.js'
import type { IdentityGateDeps } from './identity-diagnostics.js'
import type { MemoryDigests } from './memory.js'
import type { CuratedMemoryLayer } from '../memory/files.js'
import type { MemoryScope } from '../memory/scopes.js'
import type { LastActivityDigest } from './session-records.js'

export interface WorkspaceBriefsDeps {
  getAdapter: () => StorageAdapter
  getSqliteDb: () => any
  getOptions: () => MemoryServiceOptions
  getBriefCache: () => Map<string, { brief: WorkspaceBrief; at: number }>
  getLeadConsecutiveNoOpCounts: () => Map<string, number>
  getLeadWakeLastDecisions: () => Map<string, LeadWakeDecision>
  getWakeAcknowledgementStates?: (workspaceId: string) => WakeAcknowledgementState[]
  getCapacityRunwayReport?: (workspaceId: string) => CapacityRunwayReport | undefined
  noteAgentQueueEmpty?: (workspaceId: string, agentId: string) => void
  getTaskGraph: (listId: string) => TaskGraph
  getTaskGraphAsync: (listId: string) => Promise<TaskGraph>
  getWorkspaceByIdAsync: (workspaceId: string) => Promise<WorkspaceRecord | null>
  getAgentInstanceByIdAsync: (agentId: string) => Promise<AgentInstanceRecord | null>
  getRuntimeSessionByIdAsync: (sessionId: string) => Promise<RuntimeSessionRecord | null>
  getSummaryWorkflowStateAsync: (summaryTaskId: string, fallbackMetadata?: Record<string, unknown>) => Promise<SummaryTaskWorkflowRecord | null>
  listActionableTasksAsync: (listId: string, roles: AgentRole[], agentId?: string, limit?: number, activeAgentIds?: Set<string>, family?: string) => Promise<TaskRecord[]>
  listActiveAgentInstancesAsync: (workspaceId: string, options?: { includeHistoricalRoster?: boolean }) => Promise<AgentInstanceRecord[]>
  listActiveAgentInstancesBySessionAsync: (workspaceId: string, sessionId: string) => Promise<AgentInstanceRecord[]>
  listCapabilityMatrixAsync: () => Promise<any[]>
  listQaResultsAsync: (workspaceId: string, options?: { taskId?: string; limit?: number }) => Promise<QaResultRecord[]>
  listRegisteredAgentsAsync: (workspaceId: string) => Promise<AgentInstanceRecord[]>
  listAgentLossIncidentsAsync?: (workspaceId: string) => Promise<import('./unexpected-agent-loss.js').AgentLossReadIncident[]>
  listRecentlyExpiredAgentInstancesAsync: (workspaceId: string) => Promise<AgentInstanceRecord[]>
  listUnknownStatusAgentInstancesAsync: (workspaceId: string) => Promise<AgentInstanceRecord[]>
  listReviewFindings: (workspaceId: string, options?: { taskId?: string; status?: ReviewFindingRecord['status']; scope?: 'raw' | 'actionable' }) => ReviewFindingRecord[]
  listReviewFindingsAsync: (workspaceId: string, options?: { taskId?: string; status?: ReviewFindingRecord['status']; scope?: 'raw' | 'actionable' }) => Promise<ReviewFindingRecord[]>
  refreshCodexModelAsync?: (workspaceId: string, agentId: string) => Promise<boolean>
  listTerminalBindings: (workspaceId: string) => Promise<TerminalBindingRecord[]>
  listWorkspaces: (options?: { includeArchived?: boolean }) => WorkspaceRecord[]
  listWorkspacesAsync: (options?: { includeArchived?: boolean }) => Promise<WorkspaceRecord[]>
  countDistillOnlyMemoryAsync: (workspaceId?: string) => Promise<number>
  getLastActivityDigest: (workspaceId: string) => Promise<LastActivityDigest | null>
  computeDeliveryHealthSnapshot: (task: TaskRecord, graph: TaskGraph) => any
  memoryConsistencyChecks: (workspaceId: string) => Promise<MemoryConsistencyCheckResult>
  listGlobalPreferencesAsync: () => Promise<SearchResult[]>
  listScopedMemoryAsync: (scope: MemoryScope, projectPath?: string, agentFamily?: string) => Promise<SearchResult[]>
  buildMemoryDigestsForWorkspace: (workspace: WorkspaceRecord, preferenceResults?: SearchResult[]) => Promise<MemoryDigests>
  listWorkspaceMemoryHighlights: (workspace: WorkspaceRecord) => string[]
  readBootstrapCuratedMemory: (workspace?: WorkspaceRecord) => { global?: CuratedMemoryLayer; workspace?: CuratedMemoryLayer } | undefined
  readWorkspaceFamilyPauses: (workspace: WorkspaceRecord) => WorkspaceFamilyPauseRecord[]
  alertStaleInProgressAsync: (input: { workspaceId: string; task: TaskRecord; windowMs: number; stale: WorkspaceMyWorkStaleInProgressItem }) => Promise<void>
  // Read-only capture-pane check (task 269fc171): lets the stale-in-progress
  // watchdog tell a genuinely quiet pane from one that is visibly mid-turn
  // despite stale/absent durable MCP evidence. Optional so any other
  // construction site (tests, future callers) need not stub tmux.
  hasVisibleAgentWorkInPane?: (target: string, tmuxPaneId?: string, family?: string) => boolean
  // Current tmux pane snapshot, or null when none is trustworthy. Used to spot a live pane still
  // running an agent CLI behind an expired identity. Optional for the same reason as above.
  getPanePresence?: () => PanePresence | null
  consumeDirectedWakeRedeliveryMarkersAsync: (workspaceId: string, agentId: string, source: 'session_start' | 'workspace_my_work') => Promise<boolean>
  evaluateSessionWatchdogAlerts: (workspaceId: string, options?: { nowMs?: number; stallMs?: number; alertCooldownMs?: number; emitChannelAlert?: boolean }) => Promise<SessionWatchdogResult[]>
  fillWorkspaceReadyBacklogAsync: (workspaceId: string, listId: string) => Promise<void>
  getDispatchableAgentsAsync: (workspaceId: string, options?: { runSamePaneMerge?: boolean }) => Promise<{ dispatchable: AgentInstanceRecord[]; diagnostics: WorkspaceIdleReportDiagnostic[] }>
  observeWorkerProgressAsync?: (workspaceId: string, tasks: TaskGraphNode[], leadAgentId: string | undefined, dispatchable: AgentInstanceRecord[], diagnostics: WorkspaceIdleReportDiagnostic[]) => Promise<ReadonlyMap<string, import('./work-conservation.js').WorkerProgressObservation>>
  getLeadWakeCooldownMs: (workspace: WorkspaceRecord, leadAgentId: string) => { cooldownMs: number; consecutiveNoOpCount: number; multiplier: number }
  identityGateDeps: () => IdentityGateDeps
  repairStageInvalidAssignmentPinsAsync: (workspaceId: string, graph: TaskGraph, agents: AgentInstanceRecord[]) => Promise<boolean>
  startRuntimeSessionAsync: (input: unknown) => Promise<RuntimeSessionRecord>
  touchLivenessAsync: (sessionId: string) => Promise<{ sessionTouched: boolean }>
  capabilityTierMapFrom: (rows: Pick<AgentCapabilityRow, 'family' | 'model' | 'capabilityTier' | 'status'>[]) => Map<string, number>
  resolveAgentTierFromMap: (agent: Pick<AgentInstanceRecord, 'family' | 'model' | 'metadata'>, tiers: Map<string, number>) => number
  resolveAgentRoutingScoreFromMap: (agent: Pick<AgentInstanceRecord, 'family' | 'model' | 'metadata'>, tiers: Map<string, number>) => number
  taskRequiredRolesForCapability: (task: Pick<TaskRecord, 'metadata'>) => AgentRole[]
  buildPresenceRemediationForDispatchDiagnostic: (agent: AgentInstanceRecord, agents: AgentInstanceRecord[], diagnostic: WorkspaceIdleReportDiagnostic) => NonNullable<WorkspaceMyWorkResponse['presenceRemediation']>
  getEffectiveAgentFamilyPolicyAsync?: (workspaceId: string) => Promise<EffectiveAgentFamilyPolicy>
}

/**
 * Live panes still running an agent CLI behind an expired identity (task 07520eba AC2).
 *
 * The reaper no longer expires an idle-but-live pane, but an identity can still end up expired
 * while its CLI runs — a proven-dead session process, a phantom misread, an unregister, a runtime
 * restart — and until now nothing reported it. The fleet just lost a dev/reviewer/qa slot in
 * silence while work queued, and the only way to find it was diffing `tmux list-panes` against the
 * roster by hand.
 *
 * Two guards keep this from crying wolf, both consequences of the pane outliving its CLI:
 *  - occupancy comes from `pane_current_command`, so a pane sitting at a bare shell is dead and is
 *    reported as nothing at all. Keying on the binding would make every abandoned pane look
 *    stranded forever.
 *  - a pane a still-live identity is bound to belongs to that identity. An expired predecessor
 *    sharing the coordinates was replaced, not stranded, and reporting it would send the lead
 *    chasing a slot that is already filled.
 */
async function collectStrandedPanes(
  deps: WorkspaceBriefsDeps,
  workspaceId: string,
  liveAgentIds: ReadonlySet<string>,
  assignmentCountByAgent: ReadonlyMap<string, number>
): Promise<WorkspaceMyWorkStrandedPaneItem[]> {
  const loadPanePresence = deps.getPanePresence
  if (!loadPanePresence) return []
  const expiredAgents = await deps.listRecentlyExpiredAgentInstancesAsync(workspaceId)
  if (expiredAgents.length === 0) return []

  const bindings = await deps.listTerminalBindings(workspaceId)
  const bindingsByAgent = new Map<string, TerminalBackedAgentSnapshot['bindings'][number][]>()
  const livePaneKeys = new Set<string>()
  for (const binding of bindings) {
    const paneKey =
      binding.tmuxSessionName && typeof binding.tmuxPaneIndex === 'number'
        ? buildPaneCoordinateKey(binding.tmuxSessionName, binding.tmuxWindowIndex, binding.tmuxPaneIndex)
        : null
    if (paneKey && liveAgentIds.has(binding.agentId) && binding.status !== 'replaced') livePaneKeys.add(paneKey)
    const bucket = bindingsByAgent.get(binding.agentId) || []
    bucket.push({
      status: binding.status,
      tmuxSessionName: binding.tmuxSessionName ?? null,
      tmuxWindowIndex: binding.tmuxWindowIndex ?? null,
      tmuxPaneIndex: binding.tmuxPaneIndex ?? null,
      updatedAt: binding.updatedAt
    })
    bindingsByAgent.set(binding.agentId, bucket)
  }

  const expiredById = new Map(expiredAgents.map((agent) => [agent.id, agent]))
  const occupied = collectAgentOccupiedPanes({
    agents: expiredAgents.map((agent) => ({
      id: agent.id,
      workspaceId: agent.workspaceId,
      family: agent.family,
      nonTerminal: readBooleanFlag(agent.metadata?.nonTerminal),
      registeredAt: agent.registeredAt,
      bindings: bindingsByAgent.get(agent.id) || []
    })),
    panePresence: loadPanePresence
  })

  const items: WorkspaceMyWorkStrandedPaneItem[] = []
  for (const pane of occupied) {
    if (livePaneKeys.has(pane.paneKey)) continue
    const agent = expiredById.get(pane.id)
    if (!agent) continue
    items.push({
      agentId: agent.id,
      displayName: agent.displayName,
      family: agent.family,
      roles: agent.roles,
      paneKey: pane.paneKey,
      currentCommand: pane.currentCommand,
      expiredAt: agent.expiresAt,
      exitReason: agent.exitReason,
      assignmentCount: assignmentCountByAgent.get(agent.id) || 0,
      recoverySuggestion: `Pane ${pane.paneKey} is running ${pane.currentCommand} but ${agent.displayName || agent.id} is expired. Have that pane re-register (agent_register with priorAgentId and primaryPaneId) to recover the slot, or reassign its work.`
    })
  }
  return items.sort((left, right) => String(right.expiredAt || '').localeCompare(String(left.expiredAt || '')))
}

export type WorkspaceTaskCounts = Record<TaskStatus, number> & {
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

function emptyWorkspaceTaskCounts(): WorkspaceTaskCounts {
  return {
    total: 0,
    draft: 0,
    ready: 0,
    in_progress: 0,
    blocked: 0,
    ready_for_review: 0,
    review_in_progress: 0,
    changes_required: 0,
    ready_for_qa: 0,
    qa_in_progress: 0,
    qa_failed: 0,
    tested: 0,
    done: 0,
    cancelled: 0,
    inProgress: 0,
    readyForReview: 0,
    reviewInProgress: 0,
    changesRequired: 0,
    readyForQa: 0,
    qaInProgress: 0,
    qaFailed: 0,
    blockedStale: 0
  }
}

function readBlockedTaskReason(metadata: Record<string, unknown> | undefined): string | undefined {
  return readStringValue(metadata?.blockedReason) || readStringValue(metadata?.waitingForHumanReason)
}

function summarizeBlockedTaskCounts(graph: TaskGraph): { actionable: number; stale: number } {
  let actionable = 0
  let stale = 0
  for (const task of graph.tasks) {
    if (task.status !== 'blocked') continue
    const hasGraphBlocker = task.blockedBy.length > 0
    const hasExplicitReason = Boolean(readBlockedTaskReason(task.metadata))
    if (hasGraphBlocker || hasExplicitReason) actionable++
    else stale++
  }
  return { actionable, stale }
}

type PersistedChannelMessage = {
  type: 'message'
  topic: string
  sender?: string
  message: string
  timestamp: string
  metadata?: Record<string, unknown>
  messageId?: string
}

/** Every active release by name; releases of different workspaces are never merged. */
function activeReleasesOf(releases: ReadonlyArray<{ id: string; name: string; state: string }> | undefined) {
  return (releases ?? []).filter((release) => release.state === 'active').map(({ id, name }) => ({ id, name }))
}

export function getWorkspaceSummaries(deps: WorkspaceBriefsDeps): Array<{
    workspace: WorkspaceRecord
    taskCounts: WorkspaceTaskCounts
    summaryTask?: { id: string; title: string; status: string; phase?: string; workflow?: string; executionReady?: boolean }
    agentCount: number
    openFindingsCount: number
    openFindingsRawCount: number
    lastActivity?: string
    metrics: TaskSnapshotMetrics
    flow: FlowKpis
    activeReleases: Array<{ id: string; name: string }>
  }> {
    if (deps.getAdapter().engine !== 'sqlite') {
      deps.getOptions().runtimeLogger?.warn('memory-service', 'workspace-summaries-sync-on-postgres')
      return []
    }
    const workspaces = deps.listWorkspaces({ includeArchived: true }).filter((workspace) => workspace.status !== 'archived')
    if (workspaces.length === 0) return []
    const metricsNow = Date.now()
    const ns = deps.getOptions().namespace
    const prefix = `${ns}::workspace-`

    const taskRows = deps.getSqliteDb().prepare(`
      SELECT list_id,
        COUNT(*) as total,
        SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) as draft,
        SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) as ready,
        SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) as inProgress,
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
        SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) as done,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
        SUM(CASE WHEN status = 'ready_for_review' THEN 1 ELSE 0 END) as readyForReview,
        SUM(CASE WHEN status = 'review_in_progress' THEN 1 ELSE 0 END) as reviewInProgress,
        SUM(CASE WHEN status = 'changes_required' THEN 1 ELSE 0 END) as changesRequired,
        SUM(CASE WHEN status = 'ready_for_qa' THEN 1 ELSE 0 END) as readyForQa,
        SUM(CASE WHEN status = 'qa_in_progress' THEN 1 ELSE 0 END) as qaInProgress,
        SUM(CASE WHEN status = 'qa_failed' THEN 1 ELSE 0 END) as qaFailed,
        SUM(CASE WHEN status = 'tested' THEN 1 ELSE 0 END) as tested,
        MAX(updated_at) as lastActivity
      FROM tasks WHERE list_id LIKE ? GROUP BY list_id
    `).all(`${prefix}%`) as Array<{
      list_id: string; total: number; draft: number; ready: number; inProgress: number
      blocked: number; done: number; cancelled: number; readyForReview: number
      reviewInProgress: number; changesRequired: number; readyForQa: number
      qaInProgress: number; qaFailed: number; tested: number; lastActivity: string | null
    }>
    const taskMap = new Map(taskRows.map((r) => [r.list_id.slice(prefix.length), r]))

    const summaryRows = deps.getSqliteDb().prepare(`
      SELECT t.id, t.list_id, t.title, t.status, t.metadata_json,
        w.phase, w.workflow, w.execution_ready as executionReady
      FROM tasks t
      LEFT JOIN summary_task_workflows w ON w.summary_task_id = t.id
      WHERE t.list_id LIKE ? AND json_extract(t.metadata_json, '$.isSummaryTask') = 1
    `).all(`${prefix}%`) as Array<{
      id: string; list_id: string; title: string; status: string; metadata_json: string | null
      phase: string | null; workflow: string | null; executionReady: number | null
    }>
    const summaryMap = new Map(summaryRows.map((r) => [r.list_id.slice(prefix.length), r]))

    const wsIds = workspaces.map((w) => w.id)
    const placeholders = wsIds.map(() => '?').join(',')

    const liveThreshold = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const agentRows = deps.getSqliteDb().prepare(`
      SELECT a.workspace_id, COUNT(DISTINCT a.id) as cnt
      FROM agent_instances a
      JOIN sessions s ON s.id = a.session_id
      WHERE a.status = 'active'
        AND s.status = 'active'
        AND a.workspace_id IN (${placeholders})
        AND a.updated_at > ?
        AND s.updated_at > ?
      GROUP BY a.workspace_id
    `).all(...wsIds, liveThreshold, liveThreshold) as Array<{ workspace_id: string; cnt: number }>
    const agentMap = new Map(agentRows.map((r) => [r.workspace_id, r.cnt]))

    const findingMap = new Map(
      workspaces.map((workspace) => {
        const actionable = deps.listReviewFindings(workspace.id, { status: 'open', scope: 'actionable' })
        const raw = deps.listReviewFindings(workspace.id, { status: 'open', scope: 'raw' })
        return [
          workspace.id,
          {
            actionable: actionable.length,
            raw: raw.length
          }
        ] as const
      })
    )
    const graphMap = new Map(
      workspaces.map((workspace) => {
        const listId = `${prefix}${workspace.id}`
        return [workspace.id, deps.getTaskGraph(listId)] as const
      })
    )
    const blockedMap = new Map(
      Array.from(graphMap.entries()).map(([workspaceId, graph]) => [workspaceId, summarizeBlockedTaskCounts(graph)] as const)
    )

    return workspaces.map((workspace) => {
      const tc = taskMap.get(workspace.id)
      const st = summaryMap.get(workspace.id)
      const findings = findingMap.get(workspace.id)
      const blockedStats = blockedMap.get(workspace.id)
      return {
        workspace,
        taskCounts: tc ? {
          total: tc.total,
          draft: tc.draft,
          ready: tc.ready,
          in_progress: tc.inProgress,
          blocked: blockedStats?.actionable ?? tc.blocked,
          ready_for_review: tc.readyForReview,
          review_in_progress: tc.reviewInProgress,
          changes_required: tc.changesRequired,
          ready_for_qa: tc.readyForQa,
          qa_in_progress: tc.qaInProgress,
          qa_failed: tc.qaFailed,
          tested: tc.tested,
          done: tc.done,
          cancelled: tc.cancelled,
          inProgress: tc.inProgress,
          readyForReview: tc.readyForReview,
          reviewInProgress: tc.reviewInProgress,
          changesRequired: tc.changesRequired,
          readyForQa: tc.readyForQa,
          qaInProgress: tc.qaInProgress,
          qaFailed: tc.qaFailed,
          blockedStale: blockedStats?.stale ?? 0
        } : emptyWorkspaceTaskCounts(),
        summaryTask: st ? {
          id: st.id,
          title: st.title,
          status: st.status,
          phase: st.phase ?? undefined,
          workflow: st.workflow ?? undefined,
          executionReady: st.executionReady === 1
        } : undefined,
        agentCount: agentMap.get(workspace.id) ?? 0,
        openFindingsCount: findings?.actionable ?? 0,
        openFindingsRawCount: findings?.raw ?? 0,
        metrics: projectTaskSnapshot(graphMap.get(workspace.id)?.tasks ?? [], readInProgressEvidenceWindowMs(workspace.metadata), metricsNow),
        flow: projectFlowKpis(graphMap.get(workspace.id)?.tasks ?? []),
        activeReleases: activeReleasesOf(graphMap.get(workspace.id)?.releases),
        lastActivity: tc?.lastActivity ?? undefined
      }
    })
  }

export async function getWorkspaceSummariesAsync(deps: WorkspaceBriefsDeps): Promise<Array<{
    workspace: WorkspaceRecord
    taskCounts: WorkspaceTaskCounts
    summaryTask?: { id: string; title: string; status: string; phase?: string; workflow?: string; executionReady?: boolean }
    agentCount: number
    openFindingsCount: number
    openFindingsRawCount: number
    lastActivity?: string
    metrics: TaskSnapshotMetrics
    flow: FlowKpis
    activeReleases: Array<{ id: string; name: string }>
  }>> {
    if (deps.getAdapter().engine === 'sqlite') {
      return getWorkspaceSummaries(deps)
    }
    const workspaces = (await deps.listWorkspacesAsync({ includeArchived: true })).filter((workspace) => workspace.status !== 'archived')
    if (workspaces.length === 0) return []
    const metricsNow = Date.now()
    const ns = deps.getOptions().namespace
    const prefix = `${ns}::workspace-`
    const pool = deps.getAdapter().requirePostgres()

    const taskResult = await pool.query<{
      list_id: string
      total: string
      draft: string
      ready: string
      in_progress: string
      blocked: string
      done: string
      cancelled: string
      ready_for_review: string
      review_in_progress: string
      changes_required: string
      ready_for_qa: string
      qa_in_progress: string
      qa_failed: string
      tested: string
      last_activity: Date | null
    }>(`
      SELECT list_id,
        COUNT(*) as total,
        SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) as draft,
        SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) as ready,
        SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) as in_progress,
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
        SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) as done,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
        SUM(CASE WHEN status = 'ready_for_review' THEN 1 ELSE 0 END) as ready_for_review,
        SUM(CASE WHEN status = 'review_in_progress' THEN 1 ELSE 0 END) as review_in_progress,
        SUM(CASE WHEN status = 'changes_required' THEN 1 ELSE 0 END) as changes_required,
        SUM(CASE WHEN status = 'ready_for_qa' THEN 1 ELSE 0 END) as ready_for_qa,
        SUM(CASE WHEN status = 'qa_in_progress' THEN 1 ELSE 0 END) as qa_in_progress,
        SUM(CASE WHEN status = 'qa_failed' THEN 1 ELSE 0 END) as qa_failed,
        SUM(CASE WHEN status = 'tested' THEN 1 ELSE 0 END) as tested,
        MAX(updated_at) as last_activity
      FROM tasks
      WHERE list_id LIKE $1
      GROUP BY list_id
    `, [`${prefix}%`])
    const taskMap = new Map(taskResult.rows.map(r => [r.list_id.slice(prefix.length), {
      total: parseInt(r.total),
      draft: parseInt(r.draft),
      ready: parseInt(r.ready),
      inProgress: parseInt(r.in_progress),
      blocked: parseInt(r.blocked),
      done: parseInt(r.done),
      cancelled: parseInt(r.cancelled),
      readyForReview: parseInt(r.ready_for_review),
      reviewInProgress: parseInt(r.review_in_progress),
      changesRequired: parseInt(r.changes_required),
      readyForQa: parseInt(r.ready_for_qa),
      qaInProgress: parseInt(r.qa_in_progress),
      qaFailed: parseInt(r.qa_failed),
      tested: parseInt(r.tested),
      lastActivity: r.last_activity?.toISOString()
    }]))

    const summaryResult = await pool.query<{ id: string; list_id: string; title: string; status: string; phase?: string; workflow?: string; execution_ready: boolean }>(`
      SELECT t.id, t.list_id, t.title, t.status, w.phase, w.workflow, w.execution_ready
      FROM tasks t
      LEFT JOIN summary_task_workflows w ON t.id = w.summary_task_id
      WHERE t.list_id LIKE $1
        AND (t.metadata_json::jsonb->>'isSummaryTask' = 'true' OR t.metadata_json::jsonb->>'summaryTask' = 'true')
      AND t.status != 'cancelled'
      ORDER BY t.updated_at DESC
    `, [`${prefix}%`])
    const summaryMap = new Map(summaryResult.rows.map(r => [r.list_id.slice(prefix.length), r]))

    const wsIds = workspaces.map(w => w.id)
    const liveThreshold = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const agentResult = await pool.query<{ workspace_id: string; cnt: string }>(`
      SELECT a.workspace_id, COUNT(DISTINCT a.id) as cnt
      FROM agent_instances a
      JOIN sessions s ON s.id = a.session_id
      WHERE a.status = 'active'
        AND s.status = 'active'
        AND a.workspace_id = ANY($1)
        AND a.updated_at > $2
        AND s.updated_at > $2
      GROUP BY a.workspace_id
    `, [wsIds, liveThreshold])
    const agentMap = new Map(agentResult.rows.map(r => [r.workspace_id, parseInt(r.cnt)]))

    const workspaceSummaries = await Promise.all(workspaces.map(async (workspace) => {
      const tc = taskMap.get(workspace.id)
      const st = summaryMap.get(workspace.id)
      const listId = `${prefix}${workspace.id}`
      const [actionableFindings, rawFindings, graph] = await Promise.all([
        deps.listReviewFindingsAsync(workspace.id, { status: 'open', scope: 'actionable' }),
        deps.listReviewFindingsAsync(workspace.id, { status: 'open', scope: 'raw' }),
        deps.getTaskGraphAsync(listId)
      ])
      const blockedStats = summarizeBlockedTaskCounts(graph)
      return {
        workspace,
        taskCounts: tc ? {
          total: tc.total,
          draft: tc.draft,
          ready: tc.ready,
          in_progress: tc.inProgress,
          blocked: blockedStats.actionable,
          ready_for_review: tc.readyForReview,
          review_in_progress: tc.reviewInProgress,
          changes_required: tc.changesRequired,
          ready_for_qa: tc.readyForQa,
          qa_in_progress: tc.qaInProgress,
          qa_failed: tc.qaFailed,
          tested: tc.tested,
          done: tc.done,
          cancelled: tc.cancelled,
          inProgress: tc.inProgress,
          readyForReview: tc.readyForReview,
          reviewInProgress: tc.reviewInProgress,
          changesRequired: tc.changesRequired,
          readyForQa: tc.readyForQa,
          qaInProgress: tc.qaInProgress,
          qaFailed: tc.qaFailed,
          blockedStale: blockedStats.stale
        } : emptyWorkspaceTaskCounts(),
        summaryTask: st ? {
          id: st.id,
          title: st.title,
          status: st.status,
          phase: st.phase || undefined,
          workflow: st.workflow || undefined,
          executionReady: st.execution_ready
        } : undefined,
        agentCount: agentMap.get(workspace.id) ?? 0,
        openFindingsCount: actionableFindings.length,
        openFindingsRawCount: rawFindings.length,
        metrics: projectTaskSnapshot(graph.tasks, readInProgressEvidenceWindowMs(workspace.metadata), metricsNow),
        flow: projectFlowKpis(graph.tasks),
        activeReleases: activeReleasesOf(graph.releases),
        lastActivity: tc?.lastActivity ?? undefined
      }
    }))
    return workspaceSummaries
  }

// Compatibility read: on Postgres this synchronous API is mirror-only. Control decisions must
// use listChannelHistoryAsync (full display rows) or readTopicMetadataRowsAsync (DB telemetry).
export function listChannelHistory(deps: WorkspaceBriefsDeps, topic: string, limit = 20): ChannelAttentionItem[] {
    if (deps.getAdapter().engine === 'postgres') {
      return readChannelHistoryFromFiles(deps.getOptions().dataDir, topic, limit)
    }
    const rows = deps.getSqliteDb()
      .prepare(
        `
        SELECT id, role as sender, content as message, timestamp, metadata_json
        FROM messages
        WHERE session_id IN (
          SELECT id FROM sessions WHERE title = ? OR id = ?
        )
        ORDER BY timestamp DESC
        LIMIT ?
        `
      )
      .all(topic, topic, limit) as Array<{ id: number; sender: string; message: string; timestamp: string; metadata_json?: string }>
    const dbRows = rows.map((r) => {
      const metadata = r.metadata_json ? JSON.parse(r.metadata_json) as Record<string, unknown> : undefined
      return { sender: r.sender, message: r.message, timestamp: r.timestamp, metadata, type: 'message' as const, topic, messageId: `db:${r.id}` }
    })
    // Both stores carry the topic: runtime notices land in the messages table, while channel posts
    // (the web operator UI among them) land only in the file log. Returning the DB rows alone let a
    // single old watchdog row hide every newer post on the same topic (task 0f418f6d).
    const fileRows = readChannelHistoryFromFiles(deps.getOptions().dataDir, topic, limit)
    if (dbRows.length === 0) return fileRows
    if (fileRows.length === 0) return dbRows
    return mergeChannelHistoryRows(dbRows, fileRows).slice(0, limit)
  }

/** Full display history from the authoritative DB on both engines, plus optional file-only posts.
 * This is not an inbox/delivery read: its display dedupe must never advance an ACK frontier.
 */
export async function listChannelHistoryAsync(deps: WorkspaceBriefsDeps, topic: string, limit = 20): Promise<ChannelAttentionItem[]> {
  const adapter = deps.getAdapter()
  type HistoryRow = { id: number | string; sender: string; message: string; timestamp: string | Date; metadata_json?: string | null }
  let rows: HistoryRow[]
  if (adapter.engine === 'postgres') {
    const result = await adapter.requirePostgres().query(
      `SELECT id, role as sender, content as message, timestamp, metadata_json
       FROM messages
       WHERE session_id IN (SELECT id FROM sessions WHERE title = $1 OR id = $2)
       ORDER BY timestamp DESC, id DESC
       LIMIT $3`,
      [topic, topic, limit]
    )
    rows = result.rows as HistoryRow[]
  } else {
    rows = adapter.requireSqlite().prepare(
      `SELECT id, role as sender, content as message, timestamp, metadata_json
       FROM messages
       WHERE session_id IN (SELECT id FROM sessions WHERE title = ? OR id = ?)
       ORDER BY timestamp DESC, id DESC
       LIMIT ?`
    ).all(topic, topic, limit) as HistoryRow[]
  }
  // Keep the DB identity intact (including bigint strings from pg); do not sort ids as text or
  // mask a failed DB read as an empty mirror. TIMESTAMPTZ comes back as Date on Postgres.
  const dbRows: ChannelAttentionItem[] = rows.map(row => ({
    sender: row.sender,
    message: row.message,
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : String(row.timestamp),
    metadata: row.metadata_json ? JSON.parse(row.metadata_json) as Record<string, unknown> : undefined,
    type: 'message',
    topic,
    messageId: `db:${row.id}`
  }))
  const fileRows = readChannelHistoryFromFiles(deps.getOptions().dataDir, topic, limit)
  if (dbRows.length === 0) return fileRows
  if (fileRows.length === 0) return dbRows
  return mergeChannelHistoryRows(dbRows, fileRows).slice(0, limit)
}

// Producers that write the messages table and also post to the channel socket leave the same
// message in both stores, stamped a few milliseconds apart; keep one copy.
const DUAL_WRITE_DEDUPE_WINDOW_MS = 5_000

function mergeChannelHistoryRows(dbRows: ChannelAttentionItem[], fileRows: ChannelAttentionItem[]): ChannelAttentionItem[] {
  const merged = [...dbRows, ...fileRows].sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
  const kept: ChannelAttentionItem[] = []
  for (const row of merged) {
    const at = Date.parse(row.timestamp || '')
    const duplicate = kept.some((other) =>
      other.sender === row.sender &&
      other.message === row.message &&
      Math.abs(Date.parse(other.timestamp || '') - at) <= DUAL_WRITE_DEDUPE_WINDOW_MS
    )
    if (!duplicate) kept.push(row)
  }
  return kept
}

// `m` is the per-agent inbox frontier. It is per store and monotonic in arrival order: `d` is the
// messages-table rowid, `f` the channel-events daily file name plus zero-padded line index, plus
// the byte offset the line ends at so a read resumes there (the channel server never publishes a
// timestamp older than its last one nor inside an archived day, so a file is never appended to
// once a newer day's file exists, and archival keeps a file's name). Neither a timestamp nor a
// message id orders arrival (explicit timestamps are accepted on write, SQLite ids are `db:<n>`
// strings and socket ids are random UUIDs), so a row stored later can sort behind an acknowledged
// one; a store position cannot. A cursor without `m` (minted before task b5224c6a) falls back to
// the durable acknowledgement, so no message is skipped by an older client.
export type InboxFrontier = { d: number; f: string }
type DurableWorkspaceCursor = { v: 2; w: string; l: string; s: number; t?: string; m?: InboxFrontier }

function isInboxFrontier(value: unknown): value is InboxFrontier {
  const frontier = value as InboxFrontier
  return Boolean(value) && typeof value === 'object' && Number.isSafeInteger(frontier.d) && frontier.d >= 0
    && typeof frontier.f === 'string' && isChannelFilePosition(frontier.f)
}

function isChannelFilePosition(position: string): boolean {
  if (position === '') return true
  const match = /^(\d{4}-\d{2}-\d{2}\.jsonl):(\d{10,})(?::(\d{12,}))?$/.exec(position)
  if (!match || match[0] !== position) return false
  const line = Number(match[2])
  const next = match[3] === undefined ? undefined : Number(match[3])
  // Accept the empty frontier, legacy file:line and current file:line:offset forms only.
  // Validate before decode/ACK, not after a malformed seek hint can hide unread file rows.
  return Number.isSafeInteger(line) && line >= 0 && String(line).padStart(10, '0') === match[2]
    && (next === undefined || (Number.isSafeInteger(next) && next >= 0 && String(next).padStart(12, '0') === match[3]))
}

function maxInboxFrontier(left: InboxFrontier, right: InboxFrontier): InboxFrontier {
  return { d: Math.max(left.d, right.d), f: left.f.localeCompare(right.f) >= 0 ? left.f : right.f }
}

// A channel file position: the daily file, the index of the line among that file's non-blank
// lines, and the byte offset just past the line. The file and line are the position's identity
// and order (an older position recorded without the offset still compares and resumes correctly,
// by counting lines); the offset lets a reader resume at the line's end instead of re-reading
// the prefix of the file.
function channelFilePosition(file: string, line: number, next: number): string {
  return `${file}:${String(line).padStart(10, '0')}:${String(next).padStart(12, '0')}`
}

function parseChannelFilePosition(position: string): { file: string; line: number; next: number | undefined; key: string } {
  const [file = '', line = '', next] = position.split(':')
  return { file, line: line ? Number(line) : -1, next: next === undefined ? undefined : Number(next), key: line ? `${file}:${line}` : file }
}

function encodeDurableWorkspaceCursor(cursor: DurableWorkspaceCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

function decodeDurableWorkspaceCursor(value: string): DurableWorkspaceCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    const wellFormed = parsed && parsed.v === 2 && typeof parsed.w === 'string' && typeof parsed.l === 'string' && Number.isInteger(parsed.s) && parsed.s >= 0
      && (parsed.t === undefined || typeof parsed.t === 'string')
      && (parsed.m === undefined || isInboxFrontier(parsed.m))
    return wellFormed ? parsed as DurableWorkspaceCursor : null
  } catch {
    return null
  }
}

/**
 * The same cursor without its inbox position. A cursor a server remembers on the caller's behalf
 * must carry only the task-snapshot position: the caller never read the inbox page that cursor
 * covers when the response was a receipt or a file-ref, so an omitted-cursor read replays the
 * inbox from the durable acknowledgement instead of silently continuing past unread items.
 */
export function stripInboxCursorPosition(cursor: string): string {
  const decoded = decodeDurableWorkspaceCursor(cursor)
  if (!decoded || decoded.m === undefined) return cursor
  const next = { ...decoded }
  delete next.m
  return encodeDurableWorkspaceCursor(next)
}

type DurableAcknowledgement = { eventId: number; message: InboxFrontier }

async function readDurableWorkspaceAcknowledgement(deps: WorkspaceBriefsDeps, workspaceId: string, logicalAgentId: string): Promise<DurableAcknowledgement> {
  const row: { acknowledgedEventId?: number; messageDbId?: number | string | null; messageFilePos?: string | null } | undefined = deps.getAdapter().engine === 'sqlite'
    ? deps.getSqliteDb().prepare('SELECT acknowledged_event_id AS acknowledgedEventId, acknowledged_message_db_id AS messageDbId, acknowledged_message_file_pos AS messageFilePos FROM workspace_event_acknowledgements WHERE workspace_id = ? AND logical_agent_id = ?').get(workspaceId, logicalAgentId) as any
    : (await deps.getAdapter().requirePostgres().query('SELECT acknowledged_event_id AS "acknowledgedEventId", acknowledged_message_db_id AS "messageDbId", acknowledged_message_file_pos AS "messageFilePos" FROM workspace_event_acknowledgements WHERE workspace_id = $1 AND logical_agent_id = $2', [workspaceId, logicalAgentId])).rows[0]
  return {
    eventId: Number(row?.acknowledgedEventId || 0),
    message: { d: Number(row?.messageDbId || 0), f: typeof row?.messageFilePos === 'string' ? row.messageFilePos : '' }
  }
}

// Every component only moves forward, and the comparison happens inside the storage statement:
// two check-ins acknowledging concurrently, or a legacy cursor without an inbox position (NULL),
// can never replace a newer watermark with an older one or with nothing. Exported for tests.
export async function acknowledgeDurableWorkspaceCursor(deps: WorkspaceBriefsDeps, cursor: DurableWorkspaceCursor): Promise<void> {
  if (cursor.m !== undefined && !isInboxFrontier(cursor.m)) return
  const now = new Date().toISOString()
  const messageDbId = cursor.m?.d ?? null
  const messageFilePos = cursor.m?.f ?? null
  if (deps.getAdapter().engine === 'sqlite') {
    deps.getSqliteDb().prepare(`INSERT INTO workspace_event_acknowledgements (workspace_id, logical_agent_id, acknowledged_event_id, acknowledged_message_db_id, acknowledged_message_file_pos, updated_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, logical_agent_id) DO UPDATE SET
      acknowledged_event_id = MAX(acknowledged_event_id, excluded.acknowledged_event_id),
      acknowledged_message_db_id = MAX(COALESCE(acknowledged_message_db_id, 0), COALESCE(excluded.acknowledged_message_db_id, 0)),
      acknowledged_message_file_pos = MAX(COALESCE(acknowledged_message_file_pos, ''), COALESCE(excluded.acknowledged_message_file_pos, '')),
      updated_at = excluded.updated_at`).run(cursor.w, cursor.l, cursor.s, messageDbId, messageFilePos, now)
    return
  }
  await deps.getAdapter().requirePostgres().query(`INSERT INTO workspace_event_acknowledgements (workspace_id, logical_agent_id, acknowledged_event_id, acknowledged_message_db_id, acknowledged_message_file_pos, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT(workspace_id, logical_agent_id) DO UPDATE SET
    acknowledged_event_id = GREATEST(workspace_event_acknowledgements.acknowledged_event_id, excluded.acknowledged_event_id),
    acknowledged_message_db_id = GREATEST(COALESCE(workspace_event_acknowledgements.acknowledged_message_db_id, 0), COALESCE(excluded.acknowledged_message_db_id, 0)),
    acknowledged_message_file_pos = GREATEST(COALESCE(workspace_event_acknowledgements.acknowledged_message_file_pos, ''), COALESCE(excluded.acknowledged_message_file_pos, '')),
    updated_at = excluded.updated_at`, [cursor.w, cursor.l, cursor.s, messageDbId, messageFilePos, now])
}

function partitionByChangedIds<T extends { id: string }>(items: T[], changedIds: ReadonlySet<string>): [T[], string[]] {
  const changed: T[] = []
  const unchangedIds: string[] = []
  for (const item of items) {
    if (changedIds.has(item.id)) changed.push(item)
    else unchangedIds.push(item.id)
  }
  return [changed, unchangedIds]
}

function applyDurableDelta(
  response: WorkspaceMyWorkResponse,
  changed: { tasks: ReadonlySet<string>; findings: ReadonlySet<string>; qa: ReadonlySet<string>; agents: number },
  sinceIso: string | undefined
): void {
  ;[response.myBlocked, response.myBlockedUnchangedIds] = partitionByChangedIds(response.myBlocked, changed.tasks)
  response.readyForMyRolesUnchangedIds = {}
  for (const role of Object.keys(response.readyForMyRoles)) {
    ;[response.readyForMyRoles[role], response.readyForMyRolesUnchangedIds[role]] = partitionByChangedIds(response.readyForMyRoles[role], changed.tasks)
  }
  ;[response.openFindings, response.openFindingsUnchangedIds] = partitionByChangedIds(response.openFindings, changed.findings)
  ;[response.recentResults, response.recentResultsUnchangedIds] = partitionByChangedIds(response.recentResults, changed.qa)
  if (sinceIso) {
    response.channelAttention = response.channelAttention.filter((entry) => entry.pendingCompletion || entry.timestamp > sinceIso)
  }
  const leadView = response.leadView
  if (leadView) {
    leadView.staleAssignments = leadView.staleAssignments.filter((item) => changed.tasks.has(item.id))
    leadView.staleInProgress = leadView.staleInProgress.filter((item) => changed.tasks.has(item.id))
    ;[leadView.unrouted, leadView.unroutedUnchangedIds] = partitionByChangedIds(leadView.unrouted, changed.tasks)
    if (leadView.rolePullReady) {
      ;[leadView.rolePullReady, leadView.rolePullReadyUnchangedIds] = partitionByChangedIds(leadView.rolePullReady, changed.tasks)
    }
    if (leadView.executableDrafts) {
      ;[leadView.executableDrafts, leadView.executableDraftsUnchangedIds] = partitionByChangedIds(leadView.executableDrafts, changed.tasks)
    }
    if (changed.agents === 0) {
      leadView.transportDeadAgents = []
      leadView.strandedPanes = []
    }
    if (changed.tasks.size === 0) leadView.activeDeliveries = undefined
  }
}

const DURABLE_EVENT_PAGE = 100
const DURABLE_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

// One page plus one row: the extra row is the truncation signal, never returned as an event.
async function readDurableWorkspaceEvents(deps: WorkspaceBriefsDeps, workspaceId: string, after: number): Promise<{ events: Array<any>; moreChanges: boolean }> {
  const limit = DURABLE_EVENT_PAGE + 1
  const rows: Array<any> = deps.getAdapter().engine === 'sqlite'
    ? deps.getSqliteDb().prepare(`SELECT id, entity_type AS entityType, entity_id AS entityId, action, payload_json AS payloadJson, created_at AS createdAt
      FROM workspace_events WHERE workspace_id = ? AND id > ? ORDER BY id ASC LIMIT ?`).all(workspaceId, after, limit) as Array<any>
    : (await deps.getAdapter().requirePostgres().query(`SELECT id, entity_type AS "entityType", entity_id AS "entityId", action, payload_json AS "payloadJson", created_at AS "createdAt"
    FROM workspace_events WHERE workspace_id = $1 AND id > $2 ORDER BY id ASC LIMIT $3`, [workspaceId, after, limit])).rows
  return { events: rows.slice(0, DURABLE_EVENT_PAGE), moreChanges: rows.length > DURABLE_EVENT_PAGE }
}

// Newest page since `after`, oldest first: what a baseline shows as informational recent history.
async function readRecentDurableWorkspaceEvents(deps: WorkspaceBriefsDeps, workspaceId: string, after: number): Promise<Array<any>> {
  const rows: Array<any> = deps.getAdapter().engine === 'sqlite'
    ? deps.getSqliteDb().prepare(`SELECT id, entity_type AS entityType, entity_id AS entityId, action, payload_json AS payloadJson, created_at AS createdAt
      FROM workspace_events WHERE workspace_id = ? AND id > ? ORDER BY id DESC LIMIT ?`).all(workspaceId, after, DURABLE_EVENT_PAGE) as Array<any>
    : (await deps.getAdapter().requirePostgres().query(`SELECT id, entity_type AS "entityType", entity_id AS "entityId", action, payload_json AS "payloadJson", created_at AS "createdAt"
    FROM workspace_events WHERE workspace_id = $1 AND id > $2 ORDER BY id DESC LIMIT $3`, [workspaceId, after, DURABLE_EVENT_PAGE])).rows
  return rows.reverse()
}

// The ledger head: where a baseline anchors its cursor, because a complete snapshot already
// contains everything the ledger recorded up to now.
async function readDurableWorkspaceHead(deps: WorkspaceBriefsDeps, workspaceId: string): Promise<{ id: number; createdAt?: string } | null> {
  const row: any = deps.getAdapter().engine === 'sqlite'
    ? deps.getSqliteDb().prepare('SELECT id, created_at AS createdAt FROM workspace_events WHERE workspace_id = ? ORDER BY id DESC LIMIT 1').get(workspaceId)
    : (await deps.getAdapter().requirePostgres().query('SELECT id, created_at AS "createdAt" FROM workspace_events WHERE workspace_id = $1 ORDER BY id DESC LIMIT 1', [workspaceId])).rows[0]
  if (!row) return null
  const createdAt = row.createdAt instanceof Date ? row.createdAt.toISOString() : (row.createdAt ? String(row.createdAt) : undefined)
  return { id: Number(row.id), createdAt }
}

// The ledger is a delivery buffer, not an archive: task_events and the entity tables keep the
// history. Pruning rides on acknowledgement, a write path leads exercise regularly, so the live
// table stays bounded without a separate scheduler.
async function pruneDurableWorkspaceEvents(deps: WorkspaceBriefsDeps, workspaceId: string, nowMs: number): Promise<void> {
  const cutoff = new Date(nowMs - DURABLE_EVENT_RETENTION_MS).toISOString()
  if (deps.getAdapter().engine === 'sqlite') {
    deps.getSqliteDb().prepare('DELETE FROM workspace_events WHERE workspace_id = ? AND created_at < ?').run(workspaceId, cutoff)
    return
  }
  await deps.getAdapter().requirePostgres().query('DELETE FROM workspace_events WHERE workspace_id = $1 AND created_at < $2::timestamptz', [workspaceId, cutoff])
}


// Cursor decoding, acknowledgement, ledger head and event page for one workspace_my_work call,
// taken as a unit so the position the response is anchored at is never newer than the snapshot.
async function readLedgerPositionForMyWorkAsync(
  deps: WorkspaceBriefsDeps,
  workspaceId: string,
  me: AgentInstanceRecord,
  options: { cursor?: string; acknowledgeCursor?: string },
  nowMs: number
): Promise<{
  logicalAgentId: string
  requestedDurableCursor: DurableWorkspaceCursor | null
  validRequest: boolean
  baseline: boolean
  head: { id: number; createdAt?: string } | null
  events: Array<any>
  moreChanges: boolean
  acknowledgedMessage: InboxFrontier
}> {
  const logicalAgentId = (me as any).logicalName || me.id
  // `full` is the explicit baseline: same durable contract, complete snapshot, cursor advanced.
  // Anything else that is not a cursor this agent was handed for this workspace is invalid and
  // answered with a baseline flagged cursorExpired/fullResyncRequired.
  const explicitBaseline = options.cursor === 'full'
  const requestedDurableCursor = options.cursor && !explicitBaseline ? decodeDurableWorkspaceCursor(options.cursor) : null
  const acknowledgementCursor = options.acknowledgeCursor ? decodeDurableWorkspaceCursor(options.acknowledgeCursor) : null
  if (acknowledgementCursor && acknowledgementCursor.w === workspaceId && acknowledgementCursor.l === logicalAgentId) {
    await acknowledgeDurableWorkspaceCursor(deps, acknowledgementCursor)
  }
  const validRequest = options.cursor === undefined || explicitBaseline || Boolean(requestedDurableCursor && requestedDurableCursor.w === workspaceId && requestedDurableCursor.l === logicalAgentId)
  // A baseline is a complete snapshot, so its cursor is anchored at the ledger head: nothing the
  // ledger recorded so far is news to a caller that just received everything. The acknowledgement
  // only shapes the informational recent-history list a baseline carries. Baselines also carry the
  // retention sweep, so the ledger stays bounded whether or not anyone acknowledges.
  const baseline = !validRequest || !requestedDurableCursor
  // Read after any acknowledgement above, so the inbox is positioned at what this call acknowledged.
  const acknowledged = await readDurableWorkspaceAcknowledgement(deps, workspaceId, logicalAgentId)
  if (baseline) {
    const head = await readDurableWorkspaceHead(deps, workspaceId)
    const events = await readRecentDurableWorkspaceEvents(deps, workspaceId, acknowledged.eventId)
    await pruneDurableWorkspaceEvents(deps, workspaceId, nowMs)
    await pruneLeadCompletionsAsync(deps.getAdapter(), workspaceId, new Date(nowMs - DURABLE_EVENT_RETENTION_MS).toISOString())
    return { logicalAgentId, requestedDurableCursor, validRequest, baseline, head, events, moreChanges: false, acknowledgedMessage: acknowledged.message }
  }
  const { events, moreChanges } = await readDurableWorkspaceEvents(deps, workspaceId, requestedDurableCursor!.s)
  return { logicalAgentId, requestedDurableCursor, validRequest, baseline, head: null, events, moreChanges, acknowledgedMessage: acknowledged.message }
}

const INBOX_PAGE_COMPACT = 5
const INBOX_PAGE_FULL = 20
// Rows examined per store and per call, counted upward from the frontier. The scan is bounded and
// resumable: the next page, or the acknowledged cursor, continues exactly where this one stopped,
// so no unacknowledged row is ever outside every window.
const INBOX_SCAN_PER_STORE = 500

/** One stored message with its stable id and its arrival position in its own store. */
export type InboxStoreRow = {
  topic: string
  sender: string
  message: string
  timestamp: string
  metadata?: Record<string, unknown>
  id: string
  store: 'db' | 'file'
  position: number | string
}

/**
 * Runtime notices in the messages table (both engines), oldest arrival first, after `afterRowId`.
 * The table is read directly: `listChannelHistory` serves PostgreSQL from the file log alone and
 * applies a content heuristic across stores, and neither is acceptable for delivery.
 */
export async function readInboxDbRows(deps: WorkspaceBriefsDeps, topics: readonly string[], afterRowId: number, limit: number, untilRowId?: number): Promise<InboxStoreRow[]> {
  if (topics.length === 0) return []
  type Row = { id: number | string; topic: string; sender: string; message: string; timestamp: string | Date; metadata_json?: string | null }
  const bounded = untilRowId !== undefined
  const rows: Row[] = deps.getAdapter().engine === 'sqlite'
    ? deps.getSqliteDb().prepare(`SELECT id, session_id AS topic, role AS sender, content AS message, timestamp, metadata_json
        FROM messages WHERE session_id IN (${topics.map(() => '?').join(', ')}) AND id > ?${bounded ? ' AND id <= ?' : ''} ORDER BY id ASC LIMIT ?`).all(...topics, afterRowId, ...(bounded ? [untilRowId] : []), limit)
    : (await deps.getAdapter().requirePostgres().query(`SELECT id, session_id AS topic, role AS sender, content AS message, timestamp, metadata_json
        FROM messages WHERE session_id = ANY($1) AND id > $2${bounded ? ' AND id <= $4' : ''} ORDER BY id ASC LIMIT $3`, [[...topics], afterRowId, limit, ...(bounded ? [untilRowId] : [])])).rows
  return rows.map((row) => ({
    topic: row.topic,
    sender: row.sender,
    message: row.message,
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : String(row.timestamp),
    metadata: row.metadata_json ? JSON.parse(row.metadata_json) as Record<string, unknown> : undefined,
    id: `db:${row.id}`,
    store: 'db',
    position: Number(row.id)
  }))
}

// Every daily channel file name, live or archived, each once. A name is one file: the channel
// server never reopens an archived day's name (its restart floor is the day after the newest
// archived one), and retention moves a file without renaming it.
function listInboxChannelFileNames(historyDir: string): string[] {
  const names = new Set<string>()
  for (const dir of [historyDir, join(historyDir, CHANNEL_HISTORY_ARCHIVE_DIR)]) {
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir)) if (file.endsWith('.jsonl')) names.add(file)
  }
  return [...names].sort((left, right) => left.localeCompare(right))
}

// Where a day's file is, decided when it is opened, not when it was listed: a file retention
// moves between the listing and the read is read from the archive it landed in.
function readInboxChannelFile(historyDir: string, file: string, onLine: (line: string, next: number) => unknown, startOffset: number): number {
  try {
    return forEachChannelHistoryLine(join(historyDir, file), onLine, startOffset)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return forEachChannelHistoryLine(join(historyDir, CHANNEL_HISTORY_ARCHIVE_DIR, file), onLine, startOffset)
  }
}

/** One bounded scan of the channel files: the rows found, where it stopped, and whether more lines remain. */
export type InboxFileScan = { rows: InboxStoreRow[]; scannedTo: string; truncated: boolean }

/**
 * Channel-persisted messages on the agent's topics, oldest arrival first, after `afterPosition`
 * and, when given, up to `untilPosition`. Archived days are read like live ones: retention moves
 * a file, it does not acknowledge what is in it. The work is bounded by `limit` examined lines,
 * whatever their topic: files that end before the frontier are not opened, the frontier's file is
 * resumed at the recorded byte offset (or its earlier lines are counted, never parsed), and the
 * read stops once the allowance is spent or the bound is passed. `scannedTo` is the last examined
 * position, so a caller can move its frontier past examined lines that were not for this agent
 * instead of examining them again; `truncated` says lines remain beyond it. `diagnostics`, when
 * given, receives what the read touched.
 */
export function readInboxFileRows(dataDir: string | undefined, topics: ReadonlySet<string>, afterPosition: string, limit: number, untilPosition?: string, diagnostics?: ChannelReadDiagnostics): InboxFileScan {
  const scan: InboxFileScan = { rows: [], scannedTo: afterPosition, truncated: false }
  if (!dataDir) return scan
  const historyDir = join(dataDir, 'channel-events')
  const after = parseChannelFilePosition(afterPosition)
  const until = untilPosition === undefined ? undefined : parseChannelFilePosition(untilPosition)
  let examined = 0
  for (const file of listInboxChannelFileNames(historyDir)) {
    if (file.localeCompare(after.file) < 0) {
      if (diagnostics) diagnostics.filesSkipped += 1
      continue
    }
    if (until !== undefined && file.localeCompare(until.file) > 0) break
    if (diagnostics) diagnostics.filesScanned += 1
    const resume = file === after.file && after.next !== undefined
    let index = resume ? after.line : -1
    let stop = false
    const bytes = readInboxChannelFile(historyDir, file, (raw, next) => {
      const line = raw.trim()
      if (!line) return
      index += 1
      const key = `${file}:${String(index).padStart(10, '0')}`
      if (key.localeCompare(after.key) <= 0) return
      if (until !== undefined && key.localeCompare(until.key) > 0) {
        stop = true
        return false
      }
      if (examined >= limit) {
        // One line beyond the allowance: there is more, and it is left for the next call.
        scan.truncated = true
        stop = true
        return false
      }
      examined += 1
      if (diagnostics) diagnostics.linesParsed += 1
      const position = channelFilePosition(file, index, next)
      const parsed = parseJsonObject(line) as PersistedChannelMessage | undefined
      if (parsed && parsed.type === 'message' && typeof parsed.topic === 'string' && typeof parsed.message === 'string'
        && typeof parsed.timestamp === 'string' && topics.has(parsed.topic)) {
        scan.rows.push({
          topic: parsed.topic,
          sender: parsed.sender || 'unknown',
          message: parsed.message,
          timestamp: parsed.timestamp,
          metadata: parsed.metadata,
          id: parsed.messageId || `h:${position}`,
          store: 'file',
          position
        })
      }
      scan.scannedTo = position
    }, resume ? after.next! : 0)
    if (diagnostics) diagnostics.bytesRead += bytes
    if (stop) break
  }
  return scan
}

// Two rows are one notice only when they carry the same channel messageId: the one identity a
// publication keeps when the channel fans it out to several topics. Nothing else proves a shared
// publication. Equal text and time never do, and neither does an equal `metadata.signature`: the
// runtime's pending-wake escalation fingerprints workspace, agent, session, binding and prompt
// without the task, so two tasks' notices share one signature and are still two requests.
function inboxTwinKey(row: InboxStoreRow): string | undefined {
  return row.store === 'file' ? `mid:${row.id}` : undefined
}

/**
 * The check-in inbox: every stored message on the agent's topics that is relevant to it and past
 * the durable acknowledgement, not its own post or the runtime's echo of its own write. Each store
 * is consumed strictly in arrival order, so what a page delivers is always a prefix of each store's
 * unacknowledged rows and the frontier after the page can never pass an undelivered one. Across
 * stores the older head goes first. Rows that are not for this agent, and twins of a row already
 * delivered or in the page, are examined and passed over, never delivered. `pendingCount` is
 * anchored at the acknowledgement, not at the page: what earlier pages delivered without an
 * acknowledgement is still pending and still counted. Nothing here acknowledges anything.
 */
async function collectCheckInInbox(
  deps: WorkspaceBriefsDeps,
  input: { agentId: string; roles: string[]; topics: ReadonlySet<string>; acknowledged: InboxFrontier; position: InboxFrontier; pageSize: number; rowFilter?: (row: InboxStoreRow) => boolean }
): Promise<{ inbox: WorkspaceMyWorkInbox; frontier: InboxFrontier }> {
  const dataDir = deps.getOptions().dataDir
  const topics = [...input.topics]
  const from = maxInboxFrontier(input.position, input.acknowledged)
  // Rows between the acknowledgement and this page's start: delivered by earlier pages, pending
  // until acknowledged. Counted, examined for twins, never delivered again here.
  const deliveredDb = from.d > input.acknowledged.d ? await readInboxDbRows(deps, topics, input.acknowledged.d, INBOX_SCAN_PER_STORE, from.d) : []
  const deliveredFiles = from.f.localeCompare(input.acknowledged.f) > 0
    ? readInboxFileRows(dataDir, input.topics, input.acknowledged.f, INBOX_SCAN_PER_STORE, from.f)
    : { rows: [], scannedTo: from.f, truncated: false }
  const delivered = [deliveredDb, deliveredFiles.rows]
  const fileScan = readInboxFileRows(dataDir, input.topics, from.f, INBOX_SCAN_PER_STORE)
  const streams = [
    { rows: await readInboxDbRows(deps, topics, from.d, INBOX_SCAN_PER_STORE), consumed: 0 },
    { rows: fileScan.rows, consumed: 0 }
  ]
  const pageTruncated = streams[0].rows.length >= INBOX_SCAN_PER_STORE || fileScan.truncated
  const scanTruncated = pageTruncated || deliveredDb.length >= INBOX_SCAN_PER_STORE || deliveredFiles.truncated
  const relevant = (row: InboxStoreRow) =>
    row.sender !== input.agentId && readStringValue(row.metadata?.actorAgentId) !== input.agentId &&
    isMessageRelevantToAgent(parseAudienceMetadata(row.metadata), input.agentId, input.roles) &&
    (!input.rowFilter || input.rowFilter(row))
  const twins = new Set<string>()
  const firstOf = (row: InboxStoreRow) => {
    if (!relevant(row)) return false
    const key = inboxTwinKey(row)
    if (key && twins.has(key)) return false
    if (key) twins.add(key)
    return true
  }
  let pendingBefore = 0
  for (const rows of delivered) for (const row of rows) if (firstOf(row)) pendingBefore++

  const frontier: InboxFrontier = { ...from }
  const page: InboxStoreRow[] = []
  while (page.length < input.pageSize) {
    let pick: { stream: typeof streams[number]; row: InboxStoreRow } | undefined
    for (const stream of streams) {
      const row = stream.rows[stream.consumed]
      if (row && (!pick || row.timestamp.localeCompare(pick.row.timestamp) < 0)) pick = { stream, row }
    }
    if (!pick) break
    pick.stream.consumed++
    if (pick.row.store === 'db') frontier.d = pick.row.position as number
    else frontier.f = pick.row.position as string
    if (firstOf(pick.row)) page.push(pick.row)
  }
  // Lines the file scan examined past its last row are not on this agent's topics. Once every
  // row it returned is consumed, the frontier passes them too, so a day of other agents' traffic
  // is examined once per acknowledgement window, not again on every check-in.
  if (streams[1].consumed === streams[1].rows.length && fileScan.scannedTo.localeCompare(frontier.f) > 0) frontier.f = fileScan.scannedTo
  let remaining = 0
  for (const stream of streams) {
    for (const row of stream.rows.slice(stream.consumed)) if (firstOf(row)) remaining++
  }

  // Delivery order inside the page is by stored time; the frontier above is by arrival.
  page.sort((left, right) => {
    const byTimeOrStore = left.timestamp.localeCompare(right.timestamp) || left.store.localeCompare(right.store)
    if (byTimeOrStore) return byTimeOrStore
    // DB positions are validated numbers; lexical order reverses 9/10 and 99/100.
    // File positions retain their existing padded file/line/offset ordering.
    return left.store === 'db' && typeof left.position === 'number' && typeof right.position === 'number'
      ? left.position - right.position
      : String(left.position).localeCompare(String(right.position))
  })
  const items: WorkspaceMyWorkInboxItem[] = page.map((row) => {
    const meta = row.metadata
    return {
      id: row.id,
      topic: row.topic,
      sender: row.sender,
      timestamp: row.timestamp,
      message: row.message,
      eventType: readStringValue(meta?.event) || readStringValue(meta?.type),
      eventTaskId: readStringValue(meta?.taskId),
      eventStatus: readStringValue(meta?.status) || readStringValue(meta?.taskStatus) || readStringValue(meta?.to),
      priority: channelAttentionPriority(row.topic, parseAudienceMetadata(meta), meta)
    }
  })
  const acknowledged = input.acknowledged.d > 0 || input.acknowledged.f
    ? { acknowledged: { messageRowId: input.acknowledged.d, channelPosition: input.acknowledged.f } }
    : {}
  return {
    inbox: {
      items,
      pendingCount: pendingBefore + items.length + remaining,
      hasMore: remaining > 0 || pageTruncated,
      ...(scanTruncated ? { scanTruncated: true } : {}),
      ...acknowledged
    },
    frontier
  }
}

/**
 * Checks whether the current lead has unacknowledged completions or unread inbox attention
 * without advancing durable acknowledgement cursors or modifying message bodies.
 */
export async function hasUnreadRelevantLeadAttentionAsync(
  deps: WorkspaceBriefsDeps,
  workspaceId: string,
  leadAgent: Pick<AgentInstanceRecord, 'id' | 'roles'> & { logicalName?: string }
): Promise<boolean> {
  const logicalAgentId = leadAgent.logicalName || leadAgent.id
  const pendingCompletions = await listUnacknowledgedLeadCompletionsAsync(deps.getAdapter(), workspaceId)
  if (pendingCompletions.length > 0) return true
  const acknowledged = await readDurableWorkspaceAcknowledgement(deps, workspaceId, logicalAgentId)
  const topics = new Set<string>([
    `workspace/${workspaceId}/human`,
    `workspace/${workspaceId}/tasks`,
    `workspace/${workspaceId}/instructions`,
    `workspace/${workspaceId}/lead`,
    `workspace/${workspaceId}/agent/${leadAgent.id}`,
    ...leadAgent.roles.map((role) => `workspace/${workspaceId}/role/${role}`),
    ...GLOBAL_TOPICS
  ])
  const { inbox } = await collectCheckInInbox(deps, {
    agentId: leadAgent.id,
    roles: [...leadAgent.roles],
    topics,
    acknowledged: acknowledged.message,
    position: acknowledged.message,
    pageSize: 1,
    rowFilter: (row) => !(
      row.metadata?.kind === 'work_conservation_progress_notice' &&
      row.metadata?.state === 'resolved'
    )
  })
  return inbox.pendingCount > 0 || inbox.items.length > 0
}

/** Search only explicitly lead-addressed rows. A scan position skips examined unrelated rows,
 * never any pending lead item, and is never persisted as a recipient acknowledgement. */
export async function scanUnreadAddressedLeadAttentionAsync(
  deps: WorkspaceBriefsDeps,
  workspaceId: string,
  lead: Pick<AgentInstanceRecord, 'id' | 'roles' | 'logicalName'>,
  scanned?: InboxFrontier
): Promise<{ pending: boolean; scanned: InboxFrontier }> {
  const prefix = `workspace/${workspaceId}`
  const leadTopics = new Set([`${prefix}/lead`, `${prefix}/role/lead`, `${prefix}/agent/${lead.id}`])
  const acknowledged = await readDurableWorkspaceAcknowledgement(deps, workspaceId, lead.logicalName || lead.id)
  const start = scanned ? maxInboxFrontier(scanned, acknowledged.message) : acknowledged.message
  const { inbox, frontier } = await collectCheckInInbox(deps, {
    agentId: lead.id,
    roles: [...lead.roles, 'lead'],
    topics: new Set([...leadTopics, `${prefix}/human`, `${prefix}/tasks`, `${prefix}/instructions`, ...GLOBAL_TOPICS]),
    acknowledged: start,
    position: start,
    pageSize: 1,
    rowFilter: row => {
      const meta = row.metadata
      // These derived notices mirror the task/completion stores and cannot create new owed items.
      if (meta?.kind === 'work_conservation_progress_notice' ||
        (row.topic === `${prefix}/lead` && meta?.event === 'task_updated' && (meta?.status === 'done' || meta?.status === 'tested'))) return false
      const audience = parseAudienceMetadata(meta)
      const explicitlyAddressed = audience.some(target =>
        (target.type === 'agent' && target.agentId === lead.id) || (target.type === 'role' && target.role === 'lead'))
      const targetsAnotherRecipient = audience.some(target => target.type === 'agent' || target.type === 'role')
      return explicitlyAddressed || (leadTopics.has(row.topic) && !targetsAnotherRecipient)
    }
  })
  return inbox.items.length > 0 ? { pending: true, scanned: start } : { pending: false, scanned: frontier }
}

// Pending receipts remain eligible for retry. A post-publish failure may cause a
// duplicate on retry; delivery is at-least-once rather than falsely complete.
export async function deliverStaleInProgressAlerts(
  deps: Pick<WorkspaceBriefsDeps, 'alertStaleInProgressAsync'>,
  workspaceId: string,
  tasks: TaskRecord[],
  candidates: WorkspaceMyWorkStaleInProgressItem[],
  windowMs: number
): Promise<void> {
  for (const stale of candidates) {
    const task = tasks.find((entry) => entry.id === stale.id)
    if (!task) continue
    const execution = task.metadata?.execution as Record<string, unknown> | undefined
    const alertSince = readStringValue(execution?.staleInProgressAlertSince)
    const delivery = execution?.staleInProgressAlertDelivery as Record<string, unknown> | undefined
    if (stale.alertAt && alertSince === stale.inProgressSince && delivery?.state !== 'pending') continue
    try {
      await deps.alertStaleInProgressAsync({ workspaceId, task, windowMs, stale })
      stale.alertAt = new Date().toISOString()
    } catch (error) {
      if (!(error instanceof TaskUpdateConflictError)) throw error
      console.warn(`[codorq] stale alert task update conflict: ${task.id}`)
    }
  }
}

export async function workspaceMyWork(deps: WorkspaceBriefsDeps, 
    workspaceId: string,
    agentId: string,
    channelLimit = 10,
    options: {
      detail?: 'compact' | 'full',
      includeRecentResults?: boolean,
      activeMcpSessionIds?: Set<string>,
      cursor?: string,
      acknowledgeCursor?: string,
      acknowledgeLeadCompletionEventIds?: number[],
      // False for internal/read-only callers not verified to BE agentId. The service can still
      // build a queue without side effects, but the MCP workspace_my_work handler now refuses an
      // unbound transport before reaching this layer so a read cannot masquerade as check-in.
      // Nothing about the agent changes here: no liveness touch, session revival or cursor ack.
      callerVerified?: boolean
      observeCurrentModel?: boolean
    } = {}
  ): Promise<WorkspaceMyWorkResponse | WorkspaceMyWorkUnavailableResponse> {
    const callerVerified = options.callerVerified !== false
    if (!callerVerified) options = { ...options, acknowledgeCursor: undefined }
    const detail = options.detail ?? 'compact'
    const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
    if (!workspace) {
      return {
        ok: false,
        workspaceId,
        agentId,
        reconnectRequired: false,
        errorCode: 'workspace_not_found',
        message: `Workspace not found: ${workspaceId}`
      }
    }
    let agents = await deps.listRegisteredAgentsAsync(workspaceId)
    let me = agents.find((agent) => agent.id === agentId)
    if (!me) {
      const knownAgent = await deps.getAgentInstanceByIdAsync(agentId)
      if (!knownAgent) {
        return {
          ok: false,
          workspaceId,
          agentId,
          reconnectRequired: true,
          errorCode: 'agent_not_found',
          message: `Agent instance ${agentId} is not registered. Re-register and retry workspace_my_work.`
        }
      }
      if (knownAgent.workspaceId !== workspaceId) {
        return {
          ok: false,
          workspaceId,
          agentId,
          reconnectRequired: false,
          errorCode: 'agent_workspace_mismatch',
          currentStatus: knownAgent.status,
          message: `Agent ${agentId} belongs to workspace ${knownAgent.workspaceId}, not ${workspaceId}.`
        }
      }
      const suggestedAgentId =
        knownAgent.sessionId
          ? (await deps.listActiveAgentInstancesBySessionAsync(workspaceId, knownAgent.sessionId))[0]?.id
          : undefined
      return {
        ok: false,
        workspaceId,
        agentId,
        reconnectRequired: true,
        errorCode: 'agent_not_active',
        currentStatus: knownAgent.status,
        suggestedAgentId,
        message: `Agent ${agentId} is ${knownAgent.status}. Re-register this session before continuing.`
      }
    }
    // A replaced identity must be rejected before any session revival or liveness error.
    const staleSelfIdentity = await evaluateStaleSelfIdentityGate(deps.identityGateDeps(), { workspaceId, agentId, me, agents })
    if (staleSelfIdentity) return staleSelfIdentity

    let recipientSession: RuntimeSessionRecord | null = null
    if (callerVerified && me.sessionId) {
      const sessionId = me.sessionId
      try {
        const session = await deps.getRuntimeSessionByIdAsync(sessionId)
        let refreshed = false
        if (session?.status === 'active') {
          if (!me.isLive && session.agentId === agentId && session.workspaceId === workspaceId) {
            await deps.touchLivenessAsync(sessionId)
            refreshed = true
          }
        } else {
          // A live terminal binding can mask a detached session in the roster. Recovery
          // still has to establish the exact active session before any cursor or wake ACK.
          await deps.startRuntimeSessionAsync({ workspaceId, agentId, sessionId })
          refreshed = true
        }
        if (refreshed) {
          agents = await deps.listRegisteredAgentsAsync(workspaceId)
          me = agents.find((agent) => agent.id === agentId)
        }
        recipientSession = refreshed ? await deps.getRuntimeSessionByIdAsync(sessionId) : session
      } catch (error) {
        deps.getOptions().runtimeLogger?.debug('memory-service', 'workspace-my-work-preflight-touch-failed', {
          agentId,
          sessionId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }

    if (!me?.isLive || (callerVerified && (!recipientSession || recipientSession.status !== 'active' ||
      recipientSession.agentId !== agentId || recipientSession.workspaceId !== workspaceId || recipientSession.sessionId !== me.sessionId))) {
      const suggestedAgentId =
        me?.sessionId
          ? (await deps.listActiveAgentInstancesBySessionAsync(workspaceId, me.sessionId)).find((agent) => agent.isLive)?.id
          : undefined
      return {
        ok: false,
        workspaceId,
        agentId,
        reconnectRequired: true,
        errorCode: 'agent_not_live',
        currentStatus: me?.status,
        suggestedAgentId,
        requiredAction: `Call session_start({ agentId: "${agentId}", workspaceId: "${workspaceId}" }) to bind a live runtime session for this agent (add primaryPaneId/tmuxSessionName if running inside tmux) before retrying workspace_my_work. Claude Code sessions get this from the SessionStart hook automatically; Codex/Antigravity/OpenCode sessions have no such hook and must call session_start themselves right after agent_register.`,
        message: `Agent ${agentId} is registered but has no live runtime session. Call session_start first (see requiredAction), then retry workspace_my_work.`
      }
    }

    // Refuse missing/replaced presence before queue-side acknowledgements or liveness writes.
    let dispatchExclusion: WorkspaceMyWorkResponse['dispatchability']
    try {
      const { diagnostics } = await deps.getDispatchableAgentsAsync(workspaceId)
      const diag = diagnostics.find((entry) => entry.agentId === agentId)
      if (
        diag &&
        (
          diag.reason === 'no_current_channel_state' ||
          diag.reason === 'stale_identity' ||
          diag.reason === 'missing_binding' ||
          diag.reason === 'duplicate_identity' ||
          diag.reason === 'no_current_occupant_confirmation'
        )
      ) {
        const presenceRemediation = deps.buildPresenceRemediationForDispatchDiagnostic(me, agents, diag)
        return {
          ok: false,
          workspaceId,
          agentId,
          reconnectRequired: true,
          errorCode: 'agent_not_dispatchable',
          currentStatus: me.status,
          message: presenceRemediation.message,
          presenceRemediation
        }
      }
      // Non-refusing exclusions (e.g. no_work_evidence_after_assignment) must still be
      // visible to the agent: a guard-blocked check-in otherwise reads exactly like an
      // empty queue, so the agent holds in presence mode and nobody learns why
      // (finding a50d34d3).
      if (diag) {
        dispatchExclusion = { excluded: true, reason: diag.reason, details: diag.details }
      }
    } catch (error) {
      deps.getOptions().runtimeLogger?.debug('memory-service', 'workspace-my-work-presence-remediation-failed', {
        workspaceId,
        agentId,
        error: error instanceof Error ? error.message : String(error)
      })
    }

    if (me.metadata?.paused === true) {
      return {
        ok: false,
        workspaceId,
        agentId,
        reconnectRequired: false,
        errorCode: 'agent_paused',
        currentStatus: me.status,
        message: `Agent ${agentId} is paused.`
      }
    }
    const familyPause = readWorkspaceFamilyPause(workspace, me.family)
    if (familyPause) {
      return {
        ok: false,
        workspaceId,
        agentId,
        reconnectRequired: false,
        errorCode: 'agent_family_paused',
        currentStatus: me.status,
        message: `Agent ${agentId} is paused because family ${me.family} is paused${familyPause.reason ? `: ${familyPause.reason}` : ''}${familyPause.until ? ` until ${familyPause.until}` : ''}.`
      }
    }

    const effectivePolicy = await deps.getEffectiveAgentFamilyPolicyAsync?.(workspaceId)
    const isPolicyDisabled = effectivePolicy ? !isFamilyAutonomousAllowed(me.family, effectivePolicy) : false
    if (isPolicyDisabled) {
      const entry = effectivePolicy![me.family as ExecutionAgentFamily]
      const listId = `${deps.getOptions().namespace}::workspace-${workspaceId}`
      const graph = await deps.getTaskGraphAsync(listId)
      const warmStartFrom = me.metadata?.warmStartFrom as string | undefined
      const hasActiveWork = graph.tasks.some(
        (t) => (t.status === 'in_progress' || t.status === 'review_in_progress' || t.status === 'qa_in_progress') &&
               (t.metadata?.assignedAgentId === agentId || (warmStartFrom && t.metadata?.assignedAgentId === warmStartFrom))
      )
      if (!hasActiveWork) {
        return {
          ok: false,
          workspaceId,
          agentId,
          reconnectRequired: false,
          errorCode: 'agent_family_disabled',
          currentStatus: me.status,
          message: `Agent ${agentId} cannot receive new work because family ${me.family} is disabled by ${entry.source} policy${entry.reason ? `: ${entry.reason}` : ''}.`
        }
      }
    }

    const leadIdentityCollision = evaluateLeadIdentityCollisionGate({ workspaceId, workspace, me, agents, runtimeLogger: deps.getOptions().runtimeLogger })
    if (leadIdentityCollision) return leadIdentityCollision

    // Observe before capability routing and response composition; read-only callers do not mutate.
    if (callerVerified && options.observeCurrentModel !== false && await deps.refreshCodexModelAsync?.(workspaceId, agentId)) {
      agents = await deps.listRegisteredAgentsAsync(workspaceId)
      me = agents.find(agent => agent.id === agentId) || me
    }

    // Keep the calling agent's bound runtime session alive on every check-in.
    // The MCP-level touchLiveness keys on the transport session id, which does not
    // match agent_instances.session_id, so without this the agent expires after the
    // 10-minute stale-sweep threshold despite being actively polling.
    if (callerVerified && me.sessionId) {
      try {
        await deps.touchLivenessAsync(me.sessionId)
      } catch (error) {
        deps.getOptions().runtimeLogger?.debug('memory-service', 'workspace-my-work-touch-failed', {
          agentId,
          sessionId: me.sessionId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }

    const listId = `${deps.getOptions().namespace}::workspace-${workspaceId}`
    await deps.fillWorkspaceReadyBacklogAsync(workspaceId, listId)
    let graph = await deps.getTaskGraphAsync(listId)
    if (await deps.repairStageInvalidAssignmentPinsAsync(workspaceId, graph, agents)) {
      graph = await deps.getTaskGraphAsync(listId)
    }
    if (await deps.consumeDirectedWakeRedeliveryMarkersAsync(workspaceId, agentId, 'workspace_my_work')) {
      graph = await deps.getTaskGraphAsync(listId)
    }

    // The ledger position is read BEFORE the snapshot queries below. Anchoring early can only
    // re-deliver a row the caller already holds; anchoring after the snapshot would drop a change
    // that landed in between until the next baseline.
    if (options.callerVerified === true && workspace.leadAgentId === me.id && options.acknowledgeLeadCompletionEventIds?.length) {
      await acknowledgeLeadCompletionsAsync(deps.getAdapter(), workspaceId, me.id, options.acknowledgeLeadCompletionEventIds)
    }
    const ledgerRead = await readLedgerPositionForMyWorkAsync(deps, workspaceId, me, options, Date.now())

    // 1. Assigned to me (non-terminal statuses only), with warm-start fallback
    const warmStartFrom = me.metadata?.warmStartFrom as string | undefined
    const otherActiveFamilyAgentIds = agents
      .filter((a) => a.family === me.family && a.id !== me.id && a.status === 'active' && a.isLive)
      .map((a) => a.id)
    const releaseHeld = sortTasksForPullOrder(
      graph,
      getReleaseHeldAssignments(graph, agentId, warmStartFrom, otherActiveFamilyAgentIds)
    )
    const rawAssignedToMe = sortTasksForPullOrder(
      graph,
      getAssignedToMeWithWarmStart(deps, graph, agentId, warmStartFrom, otherActiveFamilyAgentIds)
    )
    const assignedToMe = isPolicyDisabled
      ? rawAssignedToMe.filter((task) =>
          task.status === 'in_progress' || task.status === 'review_in_progress' || task.status === 'qa_in_progress' || task.status === 'blocked'
        )
      : rawAssignedToMe

    // 2. My own in-progress work
    const myInProgress = assignedToMe.filter((task) =>
      task.status === 'in_progress' || task.status === 'review_in_progress' || task.status === 'qa_in_progress'
    )
    const myBlocked = assignedToMe.filter((task) => task.status === 'blocked')

    // 3. Role-relevant ready work, grouped by role
    const readyForMyRoles = isPolicyDisabled
      ? {}
      : await listRoleReadyWorkForAgent(deps, graph, me, agents, new Set(assignedToMe.map((task) => task.id)))

    const evidenceWindowMs = readInProgressEvidenceWindowMs(workspace.metadata)
    const nowMs = Date.now()
    const terminalBindings = await deps.listTerminalBindings(workspaceId)
    const terminalBindingByAgentId = new Map(terminalBindings.map((binding) => [binding.agentId, binding]))
    const agentById = new Map(agents.map((agent) => [agent.id, agent]))
    const activeAgentIds = new Set(agents.filter((agent) => agent.isLive).map((agent) => agent.id))
    const activityContextByTaskId = new Map<string, TaskActivityContext>()
    const staleInProgressCandidates = graph.tasks
      .map((task) => {
        const assignedAgentId = readStringValue(task.metadata?.assignedAgentId) || readRoutingAssignedAgentId(task.metadata)
        const terminalBinding = assignedAgentId ? terminalBindingByAgentId.get(assignedAgentId) : undefined
        const hasVisibleAgentWork = deps.hasVisibleAgentWorkInPane && terminalBinding?.tmuxSessionName && typeof terminalBinding.tmuxPaneIndex === 'number'
          ? deps.hasVisibleAgentWorkInPane(
              buildPaneCoordinateTarget(terminalBinding.tmuxSessionName, terminalBinding.tmuxWindowIndex, terminalBinding.tmuxPaneIndex),
              terminalBinding.tmuxPaneId,
              assignedAgentId ? agentById.get(assignedAgentId)?.family : undefined
            )
          : undefined
        const context = {
          assignedAgent: assignedAgentId ? agentById.get(assignedAgentId) : undefined,
          terminalBinding,
          hasVisibleAgentWork
        }
        activityContextByTaskId.set(task.id, context)
        return readStaleInProgressState(task, evidenceWindowMs, nowMs, context)
      })
      .filter((task): task is WorkspaceMyWorkStaleInProgressItem => Boolean(task))
      .filter((task) => !task.assignedAgentId || activeAgentIds.has(task.assignedAgentId))

    await deliverStaleInProgressAlerts(deps, workspaceId, graph.tasks, staleInProgressCandidates, evidenceWindowMs)

    const sessionWatchdogResults = await deps.evaluateSessionWatchdogAlerts(workspaceId, {
      stallMs: evidenceWindowMs,
      alertCooldownMs: Math.max(evidenceWindowMs, 5 * 60 * 1000)
    })

    // P1.1 payload diet: full tier is a working view, not an export. Cap the
    // findings/QA arrays hard (callers still see openFindingsTotal/recentResultsTotal
    // and can page via review_finding_list / qa_result_list). This is what keeps
    // workspace_my_work full off the 52 kB / file-ref-overflow path.
    const findingsCap = detail === 'compact' ? 3 : 10
    const includeRecentResults = detail === 'full' || options.includeRecentResults === true
    const resultsCap = detail === 'compact' ? 3 : 8
    const allOpenFindings = await deps.listReviewFindingsAsync(workspaceId, {
      status: 'open',
      scope: 'actionable'
    })
    const openFindings = allOpenFindings.slice(0, findingsCap)
    const allRecentResults = await deps.listQaResultsAsync(workspaceId, { limit: 100 })
    const recentResults = includeRecentResults ? allRecentResults.slice(0, resultsCap) : []

    const topicSet = new Set<string>([
      `workspace/${workspaceId}/human`,
      `workspace/${workspaceId}/tasks`,
      `workspace/${workspaceId}/instructions`,
      `workspace/${workspaceId}/lead`,
      `workspace/${workspaceId}/agent/${agentId}`
    ])
    for (const role of me.roles) {
      topicSet.add(`workspace/${workspaceId}/role/${role}`)
    }
    for (const globalTopic of GLOBAL_TOPICS) {
      topicSet.add(globalTopic)
    }
    const perTopic = Math.max(3, Math.min(20, channelLimit))
    const attentionRows = (await Promise.all(Array.from(topicSet).map(async (topic) =>
      (await listChannelHistoryAsync(deps, topic, perTopic)).map((row) => ({ ...row, topic }))
    ))).flat()

    // --- FRESHNESS AND ACTIONABILITY FILTERING ---
    const nowTs = Date.now()
    const freshThreshold = new Date(nowTs - 4 * 60 * 60 * 1000).toISOString() // 4h for noise/general
    const actionableThreshold = new Date(nowTs - 24 * 60 * 60 * 1000).toISOString() // 24h for targeted/instructions

    const seenAttention = new Set<string>()
    const sortedAttention = attentionRows
      .filter((row) => {
        const key = `${row.topic}|${row.timestamp || ''}|${row.sender || ''}|${row.message || ''}`
        if (seenAttention.has(key)) return false
        seenAttention.add(key)
        const audience = parseAudienceMetadata(row.metadata)
        if (!isMessageRelevantToAgent(audience, agentId, me.roles)) return false

        const priority = channelAttentionPriority(row.topic, audience, row.metadata)
        const timestamp = row.timestamp || ''

        // Priority < 1: Direct instruction or Direct mention or Role instruction
        if (priority < 1) return timestamp > actionableThreshold

        // Priority >= 1: Role mentions, Here, Workspace, Global
        return timestamp > freshThreshold
      })
      .sort((left, right) => {
        const leftAudience = parseAudienceMetadata(left.metadata)
        const rightAudience = parseAudienceMetadata(right.metadata)
        const priorityDiff =
          channelAttentionPriority(left.topic, leftAudience, left.metadata) -
          channelAttentionPriority(right.topic, rightAudience, right.metadata)
        if (priorityDiff !== 0) return priorityDiff
        return String(right.timestamp || '').localeCompare(String(left.timestamp || ''))
      })

    const seenTaskStatus = new Set<string>()
    const dedupedAttention = detail === 'full'
      ? sortedAttention
      : sortedAttention.filter((row) => {
          const meta = row.metadata as Record<string, unknown> | undefined
          const taskId = typeof meta?.taskId === 'string' ? meta.taskId : undefined
          if (!taskId) return true
          const status = typeof meta?.status === 'string'
            ? meta.status
            : typeof meta?.taskStatus === 'string'
              ? meta.taskStatus
              : typeof meta?.to === 'string'
                ? meta.to
                : ''
          const key = `${taskId}|${status}`
          if (seenTaskStatus.has(key)) return false
          seenTaskStatus.add(key)
          return true
        })

    // A task completion waiting on the lead must not be lost to any history window, to routine lead
    // instructions crowding the capped list, or to a delta cursor. It comes from the durable
    // lead_completion_attention record and stays first until the current lead explicitly acknowledges
    // that exact generation. A work or message cursor cannot skip a completion outside the page.
    const leadTopic = `workspace/${workspaceId}/lead`
    const isLeadCompletion = (row: { topic: string; metadata?: unknown }) => {
      const meta = row.metadata as Record<string, unknown> | undefined
      return row.topic === leadTopic && meta?.event === 'task_updated' && (meta?.status === 'done' || meta?.status === 'tested')
    }
    const pendingCompletions: Array<ChannelAttentionItem & { pendingCompletion: true }> = []
    if (workspace.leadAgentId === me.id) {
      for (const completion of await listUnacknowledgedLeadCompletionsAsync(deps.getAdapter(), workspaceId)) {
        pendingCompletions.push({
          type: 'message',
          topic: leadTopic,
          sender: 'codorq',
          message: `${completion.title} -> ${completion.status}`,
          timestamp: completion.createdAt,
          metadata: { event: 'task_updated', workspaceId, taskId: completion.taskId, status: completion.status, ledgerEventId: completion.ledgerEventId },
          pendingCompletion: true,
          completionEventId: completion.ledgerEventId
        })
      }
    }
    const rankedAttention = [
      ...pendingCompletions,
      ...dedupedAttention.filter((row) => !isLeadCompletion(row))
    ]
    const effectiveChannelLimit = detail === 'compact' ? 5 : channelLimit
    const channelAttention = rankedAttention
      .slice(0, effectiveChannelLimit)
      .map((row) => {
        const meta = row.metadata as Record<string, unknown> | undefined
        const compactRow: ChannelAttentionItem = {
          ...row,
          eventType: readStringValue(meta?.event) || readStringValue(meta?.type),
          eventTaskId: readStringValue(meta?.taskId),
          eventStatus: readStringValue(meta?.status) || readStringValue(meta?.taskStatus) || readStringValue(meta?.to)
        }
        if (detail !== 'full') {
          delete compactRow.metadata
        }
        // --- TRUNCATION FOR COMPACT VIEW ---
        const MAX_LEN = 300
        if (compactRow.message.length > MAX_LEN) {
          return {
            ...compactRow,
            message: compactRow.message.slice(0, MAX_LEN) + '... (truncated, see history for more)'
          }
        }
        return compactRow
      })

    // A delta cursor continues the inbox from the page it delivered; anything else (baseline, full
    // resync, an expired or pre-inbox cursor) restarts from the durable acknowledgement, so a
    // compaction or reconnect can never consume what was not explicitly acknowledged.
    const inboxPosition = (!ledgerRead.baseline && ledgerRead.requestedDurableCursor?.m) || ledgerRead.acknowledgedMessage
    const { inbox, frontier: inboxCursorPosition } = await collectCheckInInbox(deps, {
      agentId,
      roles: me.roles,
      topics: topicSet,
      acknowledged: ledgerRead.acknowledgedMessage,
      position: inboxPosition,
      pageSize: detail === 'full' ? INBOX_PAGE_FULL : INBOX_PAGE_COMPACT
    })

    const queueContextByTaskId = new Map<string, {
      claimMode: 'assigned' | 'role_pull'
      queuePosition: number
      queueReasons: string[]
      visibilityReason: string
    }>()
    const briefCriticalityMap = buildTaskCriticalityMap(graph)
    const bindQueueContext = (
      tasks: TaskRecord[],
      lane: { claimMode: 'assigned' | 'role_pull'; role?: AgentRole }
    ): TaskRecord[] => {
      tasks.forEach((task, index) => {
        queueContextByTaskId.set(task.id, buildWorkspaceQueueContext(graph, task, index, lane, briefCriticalityMap))
      })
      return tasks
    }
    const assignedToMeWithContext = bindQueueContext(assignedToMe, { claimMode: 'assigned' })
    const myInProgressWithContext = bindQueueContext(myInProgress, { claimMode: 'assigned' })
    const myBlockedWithContext = bindQueueContext(myBlocked, { claimMode: 'assigned' })
    const readyForMyRolesWithContext = Object.fromEntries(
      Object.entries(readyForMyRoles).map(([role, tasks]) => [
        role,
        bindQueueContext(tasks, { claimMode: 'role_pull', role: role as AgentRole })
      ])
    )

    const taskById = new Map(graph.tasks.map((task) => [task.id, task]))
    const taskDisplayRef = (task: TaskRecord) => buildTaskDisplayRef(task, taskById)

    const summarizeTask = (task: TaskRecord & Pick<TaskGraphNode, 'releaseState'>): WorkspaceMyWorkTaskItem => {
      const blockerTaskIds = graph.dependencies
        .filter((d) => d.taskId === task.id)
        .map((d) => d.dependsOnTaskId)
      const blockerTasks = blockerTaskIds.map((id) => graph.tasks.find((t) => t.id === id))
      const blockerTitles = blockerTasks
        .map((t) => t?.title)
        .filter((title): title is string => !!title)
      const blockerStatuses = blockerTasks
        .map((t) => t?.status)
        .filter((s): s is TaskStatus => !!s)
      const queueContext = queueContextByTaskId.get(task.id)
      const execution = readInProgressExecutionSummary(task, evidenceWindowMs, nowMs, activityContextByTaskId.get(task.id))
      const ref = taskDisplayRef(task)

      return {
        id: task.id,
        title: task.title,
        displayRef: ref.displayRef,
        summaryTaskId: ref.summaryTaskId,
        summaryTitle: ref.summaryTitle,
        status: task.status,
        priority: task.priority,
        complexity: task.complexity,
        updatedAt: task.updatedAt,
        kind: isTaskKind(task.metadata?.kind) ? task.metadata?.kind : undefined,
        releaseId: task.releaseId ?? undefined,
        releaseState: task.releaseState ?? undefined,
        assignedAgentId:
          task.metadata && typeof task.metadata.assignedAgentId === 'string'
            ? task.metadata.assignedAgentId
            : undefined,
        claimMode: queueContext?.claimMode,
        queuePosition: queueContext?.queuePosition,
        queueReasons: queueContext?.queueReasons,
        visibilityReason: queueContext?.visibilityReason,
        warmStart: task.metadata?.warmStart === true ? true : undefined,
        predecessorId: typeof task.metadata?.predecessorId === 'string' ? task.metadata.predecessorId : undefined,
        blockerTaskIds: blockerTaskIds.length > 0 ? blockerTaskIds : undefined,
        blockerTitles: blockerTitles.length > 0 ? blockerTitles : undefined,
        blockerStatuses: blockerStatuses.length > 0 ? blockerStatuses : undefined,
        sodEvidence: readTaskSodEvidence(task),
        execution
      }
    }

    const summarizeFinding = (finding: ReviewFindingRecord): WorkspaceMyWorkFindingItem =>
      workspaceView.summarizeReviewFinding(finding, taskById, taskDisplayRef)

    const summarizeQa = (result: QaResultRecord): WorkspaceMyWorkQaItem =>
      workspaceView.summarizeQaResult(result, taskById, taskDisplayRef)

    let leadView: WorkspaceMyWorkLeadView | undefined
    if (me.isLead) {
      const activeMcpSessionIds = options.activeMcpSessionIds

      // Routing liveness is based on the durable runtime session heartbeat.
      // Do not require the agent's runtime session to be bound to this server's
      // in-memory MCP transport map: after runtime restart or tool hydration, a
      // terminal can have a fresh session heartbeat even if the current process
      // has not seen that transport yet.
      const liveAgentList = agents.filter((agent) => {
        if (agent.isLive !== true) return false
        if (!agent.sessionId) return false
        return true
      })
      const liveAgentIds = new Set(liveAgentList.map((agent) => agent.id))

      const READY_STATUSES: TaskStatus[] = ['ready', 'ready_for_review', 'ready_for_qa']
      const ACTIVE_TASK_STATUSES: TaskStatus[] = [
        'ready',
        'in_progress',
        'blocked',
        'ready_for_review',
        'review_in_progress',
        'changes_required',
        'ready_for_qa',
        'qa_in_progress',
        'qa_failed'
      ]
      const activeTaskStatusSet = new Set<TaskStatus>(ACTIVE_TASK_STATUSES)
      const readyStatusSet = new Set<TaskStatus>(READY_STATUSES)

      const staleAssignments: WorkspaceMyWorkStaleAssignmentItem[] = []
      const staleInProgress = staleInProgressCandidates.map((stale) => {
        const task = taskById.get(stale.id)
        return task ? { ...stale, ...taskDisplayRef(task) } : stale
      })
      const unroutedTasks: TaskRecord[] = []
      const rolePullReady: TaskRecord[] = []
      const executableDrafts: TaskRecord[] = []
      const assignmentCountByAgent = new Map<string, number>()
      const openWorkByStatus: Record<string, number> = {}

      for (const task of graph.tasks) {
        if (task.status === 'draft' && task.blockedBy.length === 0 && isExecutableDraftTask(task)) {
          executableDrafts.push(task)
        }
        if (!activeTaskStatusSet.has(task.status)) continue
        openWorkByStatus[task.status] = (openWorkByStatus[task.status] || 0) + 1
        const assignedAgentId =
          readStringValue(task.metadata?.assignedAgentId) || readRoutingAssignedAgentId(task.metadata) || null

        if (assignedAgentId) {
          assignmentCountByAgent.set(assignedAgentId, (assignmentCountByAgent.get(assignedAgentId) || 0) + 1)
        }

        const isReadyStatus = readyStatusSet.has(task.status)
        const ownerLive = assignedAgentId ? liveAgentIds.has(assignedAgentId) : false

        if (assignedAgentId && !ownerLive) {
          const owner = agents.find((a) => a.id === assignedAgentId)
          const isTransportDead = owner?.status === 'transport_dead'
          const recoverySuggestion = activeTaskStatusSet.has(task.status)
            ? 'Use task_update with assignmentRecovery to return this active task to its stage queue or assign a replacement.'
            : isTransportDead
              ? 'Transport dead. Wait for re-registration or reassign.'
              : 'Agent stale/expired. Reassign.'
          staleAssignments.push({
            id: task.id,
            title: task.title,
            ...taskDisplayRef(task),
            status: task.status,
            priority: task.priority,
            assignedAgentId,
            updatedAt: task.updatedAt,
            recoverySuggestion
          })
        }

        if (isReadyStatus && !ownerLive) {
          unroutedTasks.push(task)
        }
        if (task.status === 'ready' && !assignedAgentId) {
          rolePullReady.push(task)
        }
      }

      const transportDeadAgents: WorkspaceMyWorkLeadAgentItem[] = []
      const transportDeadThreshold = new Date(Date.now() - 30 * 60 * 1000).toISOString()
      for (const agent of agents) {
        if (liveAgentIds.has(agent.id)) continue

        const isTransportDead = agent.status === 'transport_dead'

        if (isTransportDead && (agent.expiresAt || agent.registeredAt) > transportDeadThreshold) {
          transportDeadAgents.push({
            id: agent.id,
            displayName: agent.displayName,
            family: agent.family,
            roles: agent.roles,
            lastSeenAt: agent.expiresAt || agent.registeredAt,
            assignmentCount: assignmentCountByAgent.get(agent.id) || 0
          })
        }
      }

      const strandedPanes = await collectStrandedPanes(deps, workspaceId, liveAgentIds, assignmentCountByAgent)

      const agentAvailability: Record<string, { idle: number; active: number }> = {}
      for (const agent of liveAgentList) {
        const busy = (assignmentCountByAgent.get(agent.id) || 0) > 0
        for (const role of agent.roles || []) {
          const slot = agentAvailability[role] || (agentAvailability[role] = { idle: 0, active: 0 })
          if (busy) slot.active += 1
          else slot.idle += 1
        }
      }

      const activeDeliveries: WorkspaceMyWorkDeliveryItem[] = graph.tasks
        .filter((t) => t.metadata?.delivery && t.status !== 'done')
        .map((t) => {
          const delivery = t.metadata?.delivery as any
          const phases = (delivery.phases || []) as any[]
          const activePhase = phases.find((p) => p.status === 'active')?.title
          const notes = (delivery.operatorNotes || []) as any[]
          const latestOperatorNote = notes.length > 0 ? notes[notes.length - 1] : undefined
          const healthSnapshot = deps.computeDeliveryHealthSnapshot(t, graph)
          return {
            id: t.id,
            title: t.title,
            status: t.status,
            priority: t.priority,
            updatedAt: t.updatedAt,
            activePhase,
            latestOperatorNote,
            healthSnapshot,
            stalled: healthSnapshot?.momentum === 'stalled',
            agentAvailability
          }
        })
        .sort((a, b) => {
          // Priority ASC (0 = highest)
          const byPriority = comparePriority(a.priority, b.priority)
          if (byPriority !== 0) return byPriority
          // Active phase first
          if (a.activePhase && !b.activePhase) return -1
          if (!a.activePhase && b.activePhase) return 1
          // Stalled deliveries surface before quiet ones at equal priority/phase state
          if (a.stalled && !b.stalled) return -1
          if (!a.stalled && b.stalled) return 1
          return String(b.updatedAt).localeCompare(String(a.updatedAt))
        })

      const sortByPriorityAsc = <T extends { priority: number; updatedAt: string }>(items: T[]): T[] =>
        items.sort((left, right) => {
          const byPriority = comparePriority(left.priority, right.priority)
          if (byPriority !== 0) return byPriority
          return String(right.updatedAt).localeCompare(String(left.updatedAt))
        })

      const deliverySummaryTask = selectActiveSummaryTask(graph.tasks)
      const integrationQueue = buildIntegrationQueue(graph, { nowMs, workspaceMetadata: workspace.metadata })
      const liveAgents = liveAgentList.map((agent) => ({
        id: agent.id,
        displayName: agent.displayName,
        family: agent.family,
        roles: agent.roles,
        assignmentCount: assignmentCountByAgent.get(agent.id) || 0
      }))
      leadView = {
        unexpectedAgentLoss: await summarizeAgentLoss(deps, workspaceId),
        currentSummaryScope: deliverySummaryTask ? taskReleaseScope(deliverySummaryTask, graph) : undefined,
        deliveryInvariant: LEAD_DELIVERY_INVARIANT,
        releaseProgress: buildLeadReleaseProgress(graph, { liveAgents, leadAgentId: me.id, integrationRows: integrationQueue.rows }),
        integrationQueue,
        releaseRunway: releaseRunway(graph),
        liveAgents,
        staleAssignments: sortByPriorityAsc(staleAssignments).slice(0, 25),
        staleInProgress: sortByPriorityAsc(staleInProgress).slice(0, 25),
        sessionWatchdog: sessionWatchdogResults
          .filter((result) => result.status === 'stalled')
          .map((result) => ({
            agentId: result.agentId,
            taskId: result.taskId,
            taskTitle: result.taskTitle,
            status: result.status,
            reason: result.reason,
            recommendation: result.recommendation,
            alertedAt: readStringValue(
              agents.find((agent) => agent.id === result.agentId)?.metadata?.sessionWatchdog &&
              typeof agents.find((agent) => agent.id === result.agentId)?.metadata?.sessionWatchdog === 'object'
                ? (agents.find((agent) => agent.id === result.agentId)?.metadata?.sessionWatchdog as Record<string, unknown>).lastAlertAt
                : undefined
            ),
            stalledForSeconds: result.stalledForMs === undefined ? undefined : Math.floor(result.stalledForMs / 1000)
          }))
          .slice(0, 25),
        unrouted: sortByPriorityAsc(unroutedTasks.map(summarizeTask)).slice(0, 25),
        rolePullReady: sortTasksForPullOrder(graph, rolePullReady).map(summarizeTask).slice(0, 25),
        executableDrafts: sortTasksForPullOrder(graph, executableDrafts).map(summarizeTask).slice(0, 25),
        transportDeadAgents: transportDeadAgents.sort((a, b) =>
          String(b.lastSeenAt).localeCompare(String(a.lastSeenAt))
        ),
        strandedPanes,
        capacityRunway: deps.getCapacityRunwayReport?.(workspaceId),
        activeDeliveries,
        openWork: {
          byStatus: openWorkByStatus,
          total: Object.values(openWorkByStatus).reduce((sum, count) => sum + count, 0),
          executableDrafts: executableDrafts.length,
          truncatedBuckets: ([
            ['unrouted', unroutedTasks.length],
            ['rolePullReady', rolePullReady.length],
            ['executableDrafts', executableDrafts.length],
            ['staleAssignments', staleAssignments.length],
            ['staleInProgress', staleInProgress.length]
          ] as Array<[string, number]>).filter(([, count]) => count > 25).map(([name]) => name)
        }
      }
    }

    // Phase 1 file mirror (research e3dd23c6): write-through the agent's my-work
    // view so routine check-ins can Read a file instead of a full MCP payload.
    // Best-effort and non-fatal; regenerated from this exact visibility data.
    try {
      const mirrorBaseDir = deps.getOptions().dataDir || process.env.CODORQ_DIR || join(homedir(), '.codorq')
      writeAgentMyWorkMirror(mirrorBaseDir, {
        workspaceId,
        agentId: me.id,
        generatedAt: new Date(nowMs).toISOString(),
        sourceEtag: `workspace:${workspaceId}/agent:${me.id}`,
        assigned: assignedToMeWithContext.map(summarizeTask),
        inProgress: myInProgressWithContext.map(summarizeTask),
        roleReady: Object.fromEntries(
          Object.entries(readyForMyRolesWithContext).map(([role, tasks]) => [role, tasks.map(summarizeTask)])
        ),
        recentQa: recentResults.map((result) => ({
          taskId: result.taskId,
          outcome: result.outcome,
          failingChecks: Array.isArray(result.failingChecks) ? result.failingChecks.length : undefined
        })),
        channelAttention: channelAttention.map((row) => ({
          eventType: row.eventType,
          eventTaskId: row.eventTaskId,
          eventStatus: row.eventStatus,
          sender: row.sender
        }))
      })
    } catch (error) {
      deps.getOptions().runtimeLogger?.debug('memory-service', 'agent-my-work-mirror-write-failed', {
        workspaceId,
        agentId: me.id,
        error: error instanceof Error ? error.message : String(error)
      })
    }

    // A live non-lead agent reading an empty queue is the runway's most direct evidence: capacity
    // is present and work is not, right now. Reported, not decided: the runway evaluation owns the
    // dedupe and the lead wake.
    if (
      !me.isLead && !dispatchExclusion &&
      assignedToMe.length === 0 && myInProgress.length === 0 &&
      Object.values(readyForMyRoles).every((tasks) => tasks.length === 0)
    ) {
      deps.noteAgentQueueEmpty?.(workspaceId, me.id)
    }

    const response: WorkspaceMyWorkResponse = {
      ok: true,
      workspaceId,
      agentId,
      agentInstanceId: me.id,
      logicalName: me.logicalName,
      operatorLabel: me.operatorLabel,
      displayName: me.displayName,
      operatorOutputReminder: 'Use the full agent displayName/callsign and task title in human-facing text; keep raw IDs in typed fields or secondary diagnostics.',
      family: me.family,
      roles: me.roles,
      ...(me.model ? { model: me.model } : {}),
      ...(readStringValue(me.metadata?.effortLevel) || readStringValue(me.metadata?.effort)
        ? { effortLevel: readStringValue(me.metadata?.effortLevel) || readStringValue(me.metadata?.effort) }
        : {}),
      ...(me.worktreePath ? { worktreePath: me.worktreePath } : {}),
      detail,
      ...(dispatchExclusion ? { dispatchability: dispatchExclusion } : {}),
      assignedToMe: assignedToMeWithContext.map(summarizeTask),
      releaseHeld: releaseHeld.map(summarizeTask),
      myInProgress: myInProgressWithContext.map(summarizeTask),
      myBlocked: myBlockedWithContext.map(summarizeTask),
      readyForMyRoles: Object.fromEntries(
        Object.entries(readyForMyRolesWithContext).map(([role, tasks]) => [role, tasks.map(summarizeTask)])
      ),
      openFindings: openFindings.map(summarizeFinding),
      recentResults: recentResults.map(summarizeQa),
      channelAttention,
      openFindingsTotal: allOpenFindings.length,
      recentResultsTotal: allRecentResults.length,
      channelAttentionTotal: dedupedAttention.length,
      inbox,
      ...(leadView ? { leadView } : {})
    }

    const { logicalAgentId, requestedDurableCursor, validRequest, baseline, head, events, moreChanges } = ledgerRead
    {
      if (moreChanges) response.moreChanges = true
      const changed = { tasks: new Set<string>(), findings: new Set<string>(), qa: new Set<string>(), agents: 0 }
      // SQLite triggers record the task's metadata, Postgres triggers the whole row; the current
      // graph is the one source both engines share for the status a lead reconciles against.
      const taskStatusById = new Map(graph.tasks.map((task) => [task.id, task.status] as const))
      response.changesSinceLastCheck = events.map((event) => {
        const entityId = typeof event.entityId === 'string' ? event.entityId : undefined
        if (event.entityType === 'tasks' && entityId) changed.tasks.add(entityId)
        else if (event.entityType === 'review_findings' && entityId) changed.findings.add(entityId)
        else if (event.entityType === 'qa_results' && entityId) changed.qa.add(entityId)
        else if (event.entityType === 'agent_instances') changed.agents++
        // The ledger row carries the whole entity; the check-in only needs to know WHAT moved.
        // The status is kept for tasks (it is what tells a lead a row left its queue), the rest
        // of the payload is reachable through task_get / review_finding_list / qa_result_list.
        const payload = event.payloadJson ? parseJsonObject(event.payloadJson) : undefined
        const status = payload && typeof payload.status === 'string'
          ? payload.status
          : (event.entityType === 'tasks' && entityId ? taskStatusById.get(entityId) : undefined)
        return {
          id: `${workspaceId}:${event.id}`,
          sequence: Number(event.id),
          type: `${event.entityType}.${event.action}`,
          ...(event.entityType === 'tasks' && entityId ? { taskId: entityId } : {}),
          // Without the id, concurrent first registrations of distinct panes read as anonymous
          // agent rows that a recipient cannot tell apart from a duplicate of itself (f79f4634).
          ...(event.entityType === 'agent_instances' && entityId ? { agentId: entityId } : {}),
          createdAt: event.createdAt instanceof Date ? event.createdAt.toISOString() : String(event.createdAt),
          ...(status ? { payload: { status } } : {})
        }
      })
      const lastSequence = baseline
        ? (head?.id ?? 0)
        : (events.length ? Number(events[events.length - 1].id) : requestedDurableCursor!.s)
      const lastEventAt = baseline
        ? head?.createdAt
        : (events.length
          ? response.changesSinceLastCheck[response.changesSinceLastCheck.length - 1].createdAt
          : requestedDurableCursor?.t)
      response.nextCursor = encodeDurableWorkspaceCursor({ v: 2, w: workspaceId, l: logicalAgentId, s: lastSequence, ...(lastEventAt ? { t: lastEventAt } : {}), m: inboxCursorPosition })
      // On a delta: nothing moved since the cursor. On a baseline: nothing since the acknowledged
      // position, i.e. the informational history is empty.
      response.noChange = events.length === 0
      if (!validRequest) {
        response.cursorExpired = true
        response.fullResyncRequired = true
      }
      // A baseline (no cursor) keeps the full snapshot. A valid cursor is a promise that the caller
      // already holds the previous snapshot, so only rows touched since then are sent in full; the
      // rest travel as ids, and a row in neither place has left the queue. Own actionable work is
      // the exception and always travels whole: a caller that lost local state (compaction, a fresh
      // pane) must still see what it has to act on from a noChange response.
      // A truncated page cannot say which rows beyond it moved, so the snapshot stays complete and
      // moreChanges tells the caller to come straight back with nextCursor for the rest.
      if (!baseline && !moreChanges) {
        applyDurableDelta(response, changed, requestedDurableCursor!.t)
      }
    }

    return response
  }

async function summarizeAgentLoss(deps: WorkspaceBriefsDeps, workspaceId: string) {
  const incidents = await deps.listAgentLossIncidentsAsync?.(workspaceId) ?? []
  return { unresolvedCount: incidents.length, incidents: incidents.slice(0, 25) }
}

export async function workspaceIdleReport(deps: WorkspaceBriefsDeps, workspaceId: string): Promise<WorkspaceIdleReport> {
    const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
    if (!workspace) {
      throw new Error(`Workspace not found: ${workspaceId}`)
    }

    const listId = `${deps.getOptions().namespace}::workspace-${workspaceId}`
    const graph = await deps.getTaskGraphAsync(listId)
    const taskById = new Map(graph.tasks.map((entry) => [entry.id, entry]))

    const activeAgents = await deps.listActiveAgentInstancesAsync(workspaceId)
    const registeredAgents = await deps.listRegisteredAgentsAsync(workspaceId)
    const registeredAgentById = new Map(registeredAgents.map((agent) => [agent.id, agent]))
    const { dispatchable, diagnostics } = await deps.getDispatchableAgentsAsync(workspaceId)
    const canonicalDispatchable = dispatchable.map((agent) => {
      const current = registeredAgentById.get(agent.id)
      return current && current.workspaceId === workspaceId && current.status === 'active' ? current : agent
    })
    const canonicalDiagnostics = diagnostics.map((diagnostic) => {
      const current = registeredAgentById.get(diagnostic.agentId)
      if (!current || current.workspaceId !== workspaceId) return diagnostic
      return {
        ...diagnostic,
        displayName: current.displayName,
        family: current.family,
        roles: current.roles
      }
    })
    const activeAgentIds = new Set(canonicalDispatchable.map((agent) => agent.id))
    const activeAgentById = new Map(canonicalDispatchable.map((agent) => [agent.id, agent]))
    const occupiedAgentIds = new Set<string>()
    const occupyingTaskByAgentId = new Map<string, TaskRecord>()

    for (const task of graph.tasks) {
      if (task.status !== 'in_progress' && task.status !== 'review_in_progress' && task.status !== 'qa_in_progress') {
        continue
      }
      const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
      if (assignedAgentId && activeAgentIds.has(assignedAgentId)) {
        occupiedAgentIds.add(assignedAgentId)
        if (!occupyingTaskByAgentId.has(assignedAgentId)) occupyingTaskByAgentId.set(assignedAgentId, task)
      }
    }

    const toIdleReportAgent = (agent: AgentInstanceRecord): WorkspaceIdleReportAgent => {
      // agent.model, not agent.metadata.model: registration resolves the model from
      // CODORQ_AGENT_MODEL into the agent_instances.model column without copying it into metadata,
      // and toAgentInstanceRecord already applies the column-then-metadata precedence. Reading
      // metadata alone left an env-configured Fable agent fenced by the scheduler but unexplained
      // in the report, which is the silent half of the failure (finding fa339cc1).
      const model = readStringValue(agent.model) ?? readStringValue(agent.metadata?.model)
      const prAuth = isExceptionalUseModel(agent.family, model)
        ? resolveOperatorPrReviewerAuthorization(agent, workspace)
        : null
      const baseReason = `Reserved for exceptional use: routine automatic routing skips ${model} because of its cost. It stays selectable for complexity-${EXCEPTIONAL_USE_MIN_TASK_COMPLEXITY} work or an explicit lead/operator assignment.`
      return {
        id: agent.id,
        displayName: agent.displayName,
        family: agent.family,
        roles: agent.roles,
        lastHeartbeatAt: agent.lastHeartbeatAt,
        ageSeconds: agent.lastHeartbeatAt ? Math.max(0, Math.floor((Date.now() - Date.parse(agent.lastHeartbeatAt)) / 1000)) : undefined,
        ...(isExceptionalUseModel(agent.family, model)
          ? {
              exceptionalUse: {
                model: model as string,
                minTaskComplexity: EXCEPTIONAL_USE_MIN_TASK_COMPLEXITY,
                reason: prAuth
                  ? `${baseReason} Operator-authorized in ${prAuth.workspaceId} for automatic PR review (${prAuth.aspects.join(', ')}) at any complexity; other tasks remain fenced.`
                  : baseReason,
                ...(prAuth
                  ? {
                      prReviewAuthorization: {
                        workspaceId: prAuth.workspaceId,
                        aspects: prAuth.aspects,
                        source: prAuth.source
                      }
                    }
                  : {})
              }
            }
          : {})
      }
    }

    const idleAgents = canonicalDispatchable
      .filter((agent) => !occupiedAgentIds.has(agent.id))
      .map(toIdleReportAgent)

    // Busy agents are correctly excluded from the idle list, but this report is the
    // lead's only roster surface: without them here, busy and gone are
    // indistinguishable, and a lead cannot obtain the backend id workspace_agent_prompt
    // needs to reach a working agent (finding a50d34d3).
    const busyAgents = canonicalDispatchable
      .filter((agent) => occupiedAgentIds.has(agent.id))
      .map((agent): WorkspaceIdleReportBusyAgent => {
        const task = occupyingTaskByAgentId.get(agent.id)!
        return {
          ...toIdleReportAgent(agent),
          currentTaskId: task.id,
          currentTaskTitle: task.title
        }
      })

    // The report must be total over agents the lead may still care about: an agent the
    // reaper just expired, or one that slipped through every predicate above, must stay
    // visible as a diagnostic rather than silently vanishing from all lists at once.
    const reportedAgentIds = new Set<string>([
      ...canonicalDispatchable.map((agent) => agent.id),
      ...canonicalDiagnostics.map((diagnostic) => diagnostic.agentId)
    ])
    for (const agent of registeredAgents) {
      if (reportedAgentIds.has(agent.id)) continue
      reportedAgentIds.add(agent.id)
      canonicalDiagnostics.push({
        agentId: agent.id,
        displayName: agent.displayName,
        family: agent.family,
        roles: agent.roles,
        reason: 'not_reported',
        details: `Registered agent (status ${agent.status}) matched no dispatchability predicate; this is a reporting gap, not a classification`
      })
    }
    try {
      // A deliberate exit (rotate, bindings-replaced) is only silent when its
      // replacement is actually visible above. On the live board a whole
      // rotate -> bindings-replaced chain expired within 19 seconds and both
      // links were hidden, leaving a live, heartbeating pane with no row on any
      // surface (task b4b34f36). So: hide an expired row only when the agent it
      // was replaced by is itself dispatchable or busy right now.
      const visibleLiveAgentIds = new Set(canonicalDispatchable.map((agent) => agent.id))
      for (const agent of await deps.listRecentlyExpiredAgentInstancesAsync(workspaceId)) {
        if (reportedAgentIds.has(agent.id)) continue
        const replacedById = readStringValue(agent.metadata?.replacedByAgentId)
        if (replacedById && visibleLiveAgentIds.has(replacedById)) continue
        reportedAgentIds.add(agent.id)
        canonicalDiagnostics.push({
          agentId: agent.id,
          displayName: agent.displayName,
          family: agent.family,
          roles: agent.roles,
          reason: 'expired',
          details: `Expired${agent.exitReason ? ` (${agent.exitReason})` : ''}${agent.expiresAt ? ` at ${agent.expiresAt}` : ''}${replacedById ? `; replaced by ${replacedById}, which is not currently live` : ''}; re-register to rejoin the roster`
        })
      }
      for (const agent of await deps.listUnknownStatusAgentInstancesAsync(workspaceId)) {
        if (reportedAgentIds.has(agent.id)) continue
        reportedAgentIds.add(agent.id)
        canonicalDiagnostics.push({
          agentId: agent.id,
          displayName: agent.displayName,
          family: agent.family,
          roles: agent.roles,
          reason: 'not_reported',
          details: `Registered agent (status ${agent.status}) matched no dispatchability predicate; this is a reporting gap, not a classification`
        })
      }
    } catch {
      // Expired-agent visibility is additive; a lookup failure must not break the report.
    }

    let maintenanceMode: WorkspaceIdleReport['maintenanceMode']
    const workspaceHold = resolveWorkspaceHold(workspace)
    if (workspaceHold) {
      maintenanceMode = {
        status: workspaceHold.state,
        activeAgentCount: activeAgents.length,
        isDrained: activeAgents.length === 0
      }
    }

    const toReportTask = (task: TaskRecord): WorkspaceIdleReportTask => ({
      id: task.id,
      listId: task.listId,
      title: task.title,
      ...buildTaskDisplayRef(task, taskById),
      status: task.status,
      priority: task.priority,
      complexity: task.complexity,
      ownerAgent: task.ownerAgent || readStringValue(task.metadata?.ownerAgent),
      assignedAgentId: readStringValue(task.metadata?.assignedAgentId),
      requiredRoles: normalizeAgentRoles(task.metadata?.requiredRoles),
      sodEvidence: readTaskSodEvidence(task),
      updatedAt: task.updatedAt,
      wakeBackoff: task.metadata?.wakeBackoff && typeof task.metadata.wakeBackoff === 'object'
        ? (task.metadata.wakeBackoff as any)
        : undefined
    })

    // changes_required is a pull-queue status, not a parking lot: a reviewer routing work
    // back is the documented flow, so the lead's dispatch surface must show it alongside the
    // other actionable lanes. It stays its own bucket so "who owes the fix" survives.
    const actionable = graph.tasks
      .filter((task) =>
        (
          task.status === 'ready' ||
          task.status === 'ready_for_review' ||
          task.status === 'ready_for_qa' ||
          task.status === 'changes_required' ||
          task.status === 'tested'
        ) &&
        task.blockedBy.length === 0
      )
      .sort((left, right) => compareTasksForIdleReport(left, right))

    const actionableTasks = {
      ready: actionable.filter((task) => task.status === 'ready').map(toReportTask),
      ready_for_review: actionable.filter((task) => task.status === 'ready_for_review').map(toReportTask),
      ready_for_qa: actionable.filter((task) => task.status === 'ready_for_qa').map(toReportTask),
      changes_required: actionable.filter((task) => task.status === 'changes_required').map(toReportTask),
      // QA-passed Git work owed serial integration by its implementer or integration owner (f83b1e7b).
      tested: actionable.filter((task) => task.status === 'tested').map(toReportTask)
    }

    const suggestedPairings: WorkspaceIdleReportPairing[] = []
    // Specialisation ranking (task 87c39fef): a task with required roles is only
    // offered to the most specific eligible idle agents. With a live specialist,
    // the dev-umbrella generalist is not offered the task at all; with no
    // specialist, the generalist offer is exactly the point of the umbrella.
    const bestSpecificityByTaskId = new Map<string, number>()
    for (const task of actionable) {
      const requiredRoles = normalizeAgentRoles(task.metadata?.requiredRoles)
      if (requiredRoles.length === 0) continue
      let best = 0
      for (const agent of idleAgents) {
        const specificity = requiredRolesSpecificity(agent.roles, requiredRoles)
        if (specificity > best) best = specificity
      }
      bestSpecificityByTaskId.set(task.id, best)
    }
    for (const agent of idleAgents) {
      for (const task of actionable) {
        const bestSpecificity = bestSpecificityByTaskId.get(task.id)
        if (
          bestSpecificity !== undefined &&
          requiredRolesSpecificity(agent.roles, normalizeAgentRoles(task.metadata?.requiredRoles)) < bestSpecificity
        ) {
          continue
        }
        const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
        if (assignedAgentId && assignedAgentId !== agent.id) {
          const assignedAgent = activeAgentById.get(assignedAgentId)
          const impliedRole = getImpliedRoleForReadyStatus(task.status)
          const assignedAgentStillOwnsThisLane = assignedAgent && (
            task.status === 'ready' ||
            (impliedRole ? roleSatisfies(impliedRole, assignedAgent.roles) : false)
          )
          if (assignedAgentStillOwnsThisLane) continue
        }
        const reason = describeIdlePairingReason(agent, task)
        if (!reason) continue
        suggestedPairings.push({
          agentId: agent.id,
          taskId: task.id,
          taskTitle: task.title,
          taskDisplayRef: buildTaskDisplayRef(task, taskById).displayRef,
          reason
        })
        break
      }
    }

    const openActionableFindings = maintenanceMode
      ? []
      : await deps.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'actionable' })
    const assignedNonLiveReasons = graph.tasks
      .filter((task) =>
        task.status !== 'done' &&
        task.status !== 'cancelled' &&
        Boolean(readStringValue(task.metadata?.assignedAgentId))
      )
      .filter((task) => {
        const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
        const owner = assignedAgentId ? registeredAgentById.get(assignedAgentId) : undefined
        return !owner?.isLive
      })
      .sort((left, right) => compareTasksForIdleReport(left, right))
      .slice(0, 5)
      .map((task) => {
        const assignedAgentId = readStringValue(task.metadata?.assignedAgentId) || 'unknown-agent'
        const owner = registeredAgentById.get(assignedAgentId)
        const label = owner?.displayName || assignedAgentId
        return `Assigned-to-non-live-agent: "${task.title}" is pinned to ${label}; wait for rebind redelivery or recover the assignment.`
      })
    const detectedLeadAction = maintenanceMode
      ? { stalled: false, reasons: [] }
      : detectLeadActionStall({
          graph,
          dispatchableAgents: canonicalDispatchable,
          occupiedAgentIds,
          leadAgentId: workspace.leadAgentId,
          openActionableFindings
        })
    // Work conservation is a superset condition, not a replacement: the stage-handoff
    // stall answers "does the lead need to route something", this answers "is anything
    // moving at all". They are merged into one `leadAction.reasons` list so the existing
    // cause-scoped fingerprint, cooldown and backoff machinery governs both, rather than
    // standing up a second wake path that could disagree with the first.
    const workConservation = maintenanceMode
      ? undefined
      : detectWorkConservationStall({
          tasks: graph.tasks,
          dispatchableAgents: canonicalDispatchable,
          occupiedAgentIds,
          leadAgentId: workspace.leadAgentId,
          workspaceStatus: resolveWorkspaceHold(workspace)?.state ?? workspace.status,
          workerObservations: await deps.observeWorkerProgressAsync?.(workspaceId, graph.tasks, workspace.leadAgentId, canonicalDispatchable, diagnostics),
          dispatchAttemptsByTaskId: await readWorkConservationDispatchEvidenceAsync(deps, workspaceId),
          now: Date.now(),
          // The lead-wake gate reads this option too; without it the two surfaces would disagree
          // about whether a dispatched task is still inside its window.
          graceMs: deps.getOptions().workConservationGraceMs
        })
    const currentLead = workspace.leadAgentId ? await deps.getAgentInstanceByIdAsync(workspace.leadAgentId) : null
    const pendingCompletions = !maintenanceMode && currentLead
      ? await listUnacknowledgedLeadCompletionsAsync(deps.getAdapter(), workspaceId)
      : []
    const integrationQueue = buildIntegrationQueue(graph, { nowMs: Date.now(), workspaceMetadata: workspace.metadata,
      dispatchableOwnerIds: new Set(canonicalDispatchable.map(agent => agent.id)) })
    const mergedStallReasons = [
      ...integrationQueueReasons(integrationQueue),
      ...detectedLeadAction.reasons,
      ...(workConservation?.reasons ?? []),
      ...assignedNonLiveReasons,
      ...pendingLeadCompletionReasons(pendingCompletions)
    ]
    const unexpectedAgentLoss = await summarizeAgentLoss(deps, workspaceId)
    if (unexpectedAgentLoss.unresolvedCount > 0) {
      mergedStallReasons.push(unexpectedAgentLoss.unresolvedCount + ' unresolved unexpected agent loss incident(s); lead disposition required before no-work conclusion')
    }
    const idleNowMs = Date.now()
    const expiredWorktreeRetentions = graph.tasks
      .map((task) => {
        const retention = extractRetentionRecord(task.metadata, idleNowMs)
        if (!retention || !retention.expired) return null
        return {
          taskId: task.id,
          title: task.title,
          status: task.status,
          ...(typeof task.metadata?.worktreePath === 'string' ? { worktreePath: task.metadata.worktreePath } : {}),
          owner: retention.owner,
          reason: retention.reason,
          expiresAt: retention.expiresAt
        }
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    if (expiredWorktreeRetentions.length > 0) {
      mergedStallReasons.push(`${expiredWorktreeRetentions.length} expired worktree retention(s) require lead sweep review`)
    }
    const leadAction = mergedStallReasons.length > detectedLeadAction.reasons.length
      ? { stalled: true, reasons: mergedStallReasons }
      : detectedLeadAction
    const wakeDelivery = await readWorkspaceWakeDeliverySummaryAsync(deps, workspaceId)
    const durableDecision = workspace.leadAgentId
      ? await readDurableLeadWakeDecisionAsync(deps, workspaceId, workspace.leadAgentId)
      : undefined
    let leadWakeCadence: ReturnType<typeof projectLeadWakeCadenceDiagnostic> | undefined = undefined
    if (workspace.leadAgentId) {
      let row: Awaited<ReturnType<typeof readCurrentLeadWakeSlot>> = undefined
      let readFailed = false
      try {
        row = await readCurrentLeadWakeSlot(deps.getAdapter(), {
          namespace: workspace.namespace,
          workspaceId,
          leadAgentId: workspace.leadAgentId
        })
      } catch {
        readFailed = true
      }
      leadWakeCadence = projectLeadWakeCadenceDiagnostic({
        namespace: workspace.namespace,
        workspaceId,
        leadAgentId: workspace.leadAgentId,
        row,
        readFailed,
        nowMs: Date.now()
      })
    }
    return {
      ok: true,
      workspaceId,
      generatedAt: new Date().toISOString(),
      maintenanceMode,
      familyPauses: deps.readWorkspaceFamilyPauses(workspace),
      idleAgents,
      busyAgents,
      actionableTasks,
      suggestedPairings,
      nonDispatchableDiagnostics: canonicalDiagnostics,
      unexpectedAgentLoss,
      ...(expiredWorktreeRetentions.length > 0 ? { expiredWorktreeRetentions } : {}),
      integrationQueue,
      releaseRunway: releaseRunway(graph),
      wakeDelivery,
      wakeAcknowledgement: deps.getWakeAcknowledgementStates?.(workspaceId),
      leadAction,
      // AC7: silence has to be diagnosable without reading the scheduler source.
      // Reports the cause, the bounded concrete task ids, how big the real backlog
      // is behind that bound, and which tasks are inside their dispatch grace window
      // right now (the state that looks identical to health at a single instant).
      workConservation,
      capacityRunway: deps.getCapacityRunwayReport?.(workspaceId),
      leadWakeBackoff: workspace.leadAgentId
        ? {
            leadAgentId: workspace.leadAgentId,
            consecutiveNoOpCount: deps.getLeadConsecutiveNoOpCounts().get(`${workspaceId}::${workspace.leadAgentId}`) || 0,
            cooldownMs: deps.getLeadWakeCooldownMs(workspace, workspace.leadAgentId).cooldownMs,
            // Without this the two numbers above are unreadable: a streak of 0 looks the same
            // whether the cause genuinely changed or unrelated churn reset it (task 9a1104ce AC6).
            durableDecision,
            cadence: leadWakeCadence,
            runtimeStateAvailable: deps.getLeadWakeLastDecisions().has(`${workspaceId}::${workspace.leadAgentId}`),
            lastDecision: deps.getLeadWakeLastDecisions().get(`${workspaceId}::${workspace.leadAgentId}`)
          }
        : undefined
    }
  }

// A busy multi-agent workspace can produce far more than a handful of scheduler-channel rows
// between two checks of this summary; a small window lets unrelated activity for OTHER
// tasks/agents evict a specific task's own genuine wake attempts entirely, making attempted/sent
// read as 0 even though real delivery attempts happened (finding da853f89's reported shape,
// reproduced in tests/assigned-not-claimed-user-input-recovery.test.ts). 300 is not a guarantee
// against eviction in an arbitrarily busy fleet, but it is a meaningful improvement over 50, and
// `truncated` below tells a caller when the window may not cover full recent history.
const WAKE_DELIVERY_SUMMARY_WINDOW = 300

// Generous enough that a real workspace's current-stage attempts are always in range;
// truncation can only delay a stall, never fabricate one (see the reader's note).
const WORK_CONSERVATION_EVIDENCE_ROW_LIMIT = 1000

// This summary deliberately does NOT go through listChannelHistory. That helper is synchronous, so
// on Postgres it cannot query the database and falls back to reading the `channel-events/*.jsonl`
// mirror written by the channel socket (src/channel/socket.ts persistChannelMessage). But
// recordSchedulerWakeAsync writes wake telemetry into the `messages` TABLE, so on Postgres the
// writer and the reader never met and every wake -- scheduler-initiated and agent-initiated alike --
// reported attempted=0 while real deliveries and refusals were happening (task 86113e38). The
// sqlite branch read the table directly, which is why the whole test suite stayed green while
// production was blind.
//
// The mirror is also the wrong dependency for a telemetry counter on its own merits: it only exists
// if the channel socket process is alive, and that socket has been observed missing entirely while
// the runtime was still up. Wake telemetry must not disappear because a sidecar died, so this reads
// the durable table on both engines.
function buildWakeDeliverySummaryFromRows(
  rows: Array<{ metadata?: Record<string, unknown>; timestamp: string }>
): WorkspaceIdleReportWakeDeliverySummary {
    const recent: WorkspaceIdleReportWakeDeliveryEntry[] = []
    const reasonCodes: Record<string, number> = {}
    const targetDisplayNames = new Set<string>()

    for (const row of rows) {
      const metadata = row.metadata || {}
      const kind = readStringValue(metadata.kind)
      if (!kind?.startsWith('scheduler_wake_')) continue
      const wakeKind = kind.slice('scheduler_wake_'.length)
      const reason = readStringValue(metadata.reason) || ''
      const reasonCode = normalizeWakeDeliveryReasonCode(reason)
      const targetDisplayName = readStringValue(metadata.agentDisplayName) || readStringValue(metadata.agentId)
      if (targetDisplayName) targetDisplayNames.add(targetDisplayName)
      reasonCodes[reasonCode] = (reasonCodes[reasonCode] || 0) + 1
      recent.push({
        kind: wakeKind,
        taskId: readStringValue(metadata.taskId),
        taskTitle: readStringValue(metadata.taskTitle),
        agentId: readStringValue(metadata.agentId),
        targetDisplayName,
        reasonCode,
        reason,
        target: readStringValue(metadata.target),
        timestamp: row.timestamp
      })
    }

    return {
      attempted: recent.length,
      sent: recent.filter((entry) => entry.kind === 'sent').length,
      skipped: recent.filter((entry) => entry.kind === 'skipped').length,
      reasonCodes,
      targetDisplayNames: [...targetDisplayNames],
      recent: recent.slice(0, 10),
      windowSize: WAKE_DELIVERY_SUMMARY_WINDOW,
      truncated: rows.length >= WAKE_DELIVERY_SUMMARY_WINDOW
    }
  }

export async function readDurableLeadWakeDecisionAsync(
  deps: WorkspaceBriefsDeps,
  workspaceId: string,
  agentId: string
): Promise<NonNullable<WorkspaceIdleReport['leadWakeBackoff']>['durableDecision']> {
  const adapter = deps.getAdapter()
  const topic = `workspace/${workspaceId}/scheduler`
  const kinds = ['sent', 'attention', 'skipped', 'held', 'deduped', 'retried', 'escalated'].map(kind => `scheduler_wake_${kind}`)
  let row: { timestamp: string | Date; metadata_json: string } | undefined
  if (adapter.engine === 'postgres') {
    const result = await adapter.requirePostgres().query(
      `SELECT timestamp, metadata_json FROM messages
       WHERE session_id IN (SELECT id FROM sessions WHERE title = $1 OR id = $1)
       AND metadata_json::jsonb ->> 'agentId' = $2
       AND metadata_json::jsonb ->> 'kind' = ANY($3::text[])
       ORDER BY timestamp DESC, id DESC LIMIT 1`, [topic, agentId, kinds])
    row = result.rows[0]
  } else {
    row = adapter.requireSqlite().prepare(
      `SELECT timestamp, metadata_json FROM messages
       WHERE session_id IN (SELECT id FROM sessions WHERE title = ? OR id = ?)
       AND json_extract(metadata_json, '$.agentId') = ?
       AND json_extract(metadata_json, '$.kind') IN (${kinds.map(() => '?').join(',')})
       ORDER BY timestamp DESC, id DESC LIMIT 1`).get(topic, topic, agentId, ...kinds) as typeof row
  }
  if (!row) return undefined
  const metadata = parseJsonObject(row.metadata_json)
  if (!metadata) return undefined
  const kind = String(metadata.kind).replace('scheduler_wake_', '')
  const terminal = kind === 'sent' || kind === 'retried'
  return {
    workspaceId, agentId,
    at: row.timestamp instanceof Date ? row.timestamp.toISOString() : String(row.timestamp),
    target: readStringValue(metadata.target), kind,
    outcome: kind === 'attention' ? 'attention_only' : terminal ? 'terminal_delivery_recorded'
      : kind === 'escalated' ? 'escalated' : kind === 'held' ? 'held' : 'suppressed',
    reason: readStringValue(metadata.reason) ?? 'reason unavailable',
    terminalSubmission: terminal ? metadata.terminalSubmission === 'verified' ? 'verified' : 'unknown'
      : metadata.terminalSubmission === 'inserted_unsubmitted' ? 'inserted_unsubmitted' : 'not_attempted',
    source: 'scheduler_record'
  }
}

/**
 * Reads the scheduler-wake rows for one workspace straight from the `messages` table on whichever
 * engine is configured. Mirrors the topic/limit the sqlite branch of listChannelHistory used, so
 * the 300-row window and `truncated` semantics from task 6234ff7c are preserved exactly.
 */
async function readWorkspaceWakeDeliverySummaryAsync(
  deps: WorkspaceBriefsDeps,
  workspaceId: string
): Promise<WorkspaceIdleReportWakeDeliverySummary> {
  return buildWakeDeliverySummaryFromRows(
    await readTopicMetadataRowsAsync(deps, `workspace/${workspaceId}/scheduler`, WAKE_DELIVERY_SUMMARY_WINDOW)
  )
}

/**
 * Newest-first rows for one control topic, read straight from the `messages` table on whichever
 * engine is configured.
 *
 * Callers that read telemetry written by `addMessageAsync` must use this rather than the
 * synchronous `listChannelHistory`: that helper cannot query Postgres and falls back to the
 * `channel-events/*.jsonl` mirror written by the channel socket, so on Postgres the writer and the
 * reader never meet and every row reads as absent (task 86113e38).
 */
export async function readTopicMetadataRowsAsync(
  deps: WorkspaceBriefsDeps,
  topic: string,
  limit: number
): Promise<Array<{ timestamp: string; metadata?: Record<string, unknown> }>> {
  const adapter = deps.getAdapter()
  const raw: Array<{ metadata_json?: string | null; timestamp: string | Date }> = []

  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const result = await pool.query(
      `
      SELECT timestamp, metadata_json
      FROM messages
      WHERE session_id IN (
        SELECT id FROM sessions WHERE title = $1 OR id = $2
      )
      ORDER BY timestamp DESC, id DESC
      LIMIT $3
      `,
      [topic, topic, limit]
    )
    raw.push(...(result.rows as Array<{ metadata_json?: string | null; timestamp: string | Date }>))
  } else {
    const rows = adapter.requireSqlite()
      .prepare(
        `
        SELECT timestamp, metadata_json
        FROM messages
        WHERE session_id IN (
          SELECT id FROM sessions WHERE title = ? OR id = ?
        )
        ORDER BY timestamp DESC, id DESC
        LIMIT ?
        `
      )
      .all(topic, topic, limit) as Array<{ metadata_json?: string | null; timestamp: string }>
    raw.push(...rows)
  }

  return raw.map((row) => ({
    // Postgres returns TIMESTAMPTZ as a Date; sqlite stores an ISO string. Normalize so callers
    // and the entry `timestamp` field see one shape.
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : String(row.timestamp),
    metadata: row.metadata_json ? parseJsonObject(row.metadata_json) : undefined
  }))
}

/**
 * Rebuild work-conservation dispatch evidence from the durable scheduler channel instead of
 * process memory, so grace windows and per-task outcomes survive a runtime restart (finding
 * 26aae3c4). Every wake outcome already writes a row carrying taskId, kind, reason and target, so
 * no new table is needed.
 *
 * Returns ALL attempts per task, oldest first. Selecting the ones belonging to the task's current
 * stage run is the predicate's job, because only it knows when the task entered its present status
 * (finding d8f4ca81).
 *
 * The row cap cannot cause a false stall: a task with no attempt in range is treated as "not
 * dispatched yet", which opens a fresh grace window rather than reporting one.
 */
export async function readWorkConservationDispatchEvidenceAsync(
  deps: WorkspaceBriefsDeps,
  workspaceId: string
): Promise<Map<string, WorkConservationDispatchAttempt[]>> {
  const byTaskId = new Map<string, WorkConservationDispatchAttempt[]>()
  const rows = await readTopicMetadataRowsAsync(
    deps,
    `workspace/${workspaceId}/scheduler`,
    WORK_CONSERVATION_EVIDENCE_ROW_LIMIT
  )

  for (const row of rows) {
    const metadata = row.metadata || {}
    const kind = readStringValue(metadata.kind)
    if (!kind?.startsWith('scheduler_wake_')) continue
    const taskId = readStringValue(metadata.taskId)
    if (!taskId) continue
    const atMs = Date.parse(row.timestamp)
    if (!Number.isFinite(atMs)) continue

    const list = byTaskId.get(taskId)
    const attempt: WorkConservationDispatchAttempt = {
      atMs,
      outcome: kind.slice('scheduler_wake_'.length),
      at: row.timestamp,
      reason: readStringValue(metadata.reason),
      target: readStringValue(metadata.target),
      agentDisplayName: readStringValue(metadata.agentDisplayName)
    }
    if (list) list.push(attempt)
    else byTaskId.set(taskId, [attempt])
  }

  // Rows arrive newest first; the predicate wants oldest first so it can take the first attempt of
  // the current stage run as the window start.
  for (const list of byTaskId.values()) list.sort((a, b) => a.atMs - b.atMs)
  return byTaskId
}

// Bootstrap only reads. It used to expire stale agents and recover their blocked tasks first,
// which made every bootstrap GET a writer that deadlocked with concurrent requests (task
// d8d2d4e4); the long-lived service's reaper runs that sweep for every workspace instead.
export async function workspaceBootstrap(deps: WorkspaceBriefsDeps, workspaceId: string, agentId?: string, options: boolean | { lite?: boolean; sections?: string[]; includeHistoricalRoster?: boolean } = {}): Promise<WorkspaceBootstrap | null> {
    const lite = typeof options === 'boolean' ? options : options.lite
    const sections = typeof options === 'object' ? options.sections : undefined
    const includeHistoricalRoster = typeof options === 'object' ? options.includeHistoricalRoster : false

    const wants = (section: string) => {
      if (sections) return sections.includes(section)
      if (lite) {
        return ['workspace', 'me', 'lead', 'brief', 'tasks'].includes(section)
      }
      return true
    }

    const out: WorkspaceBootstrap = { lite: Boolean(lite) }

    if (wants('workspace')) {
      const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
      if (!workspace) return null
      out.workspace = workspace
    }

    let agents: AgentInstanceRecord[] | undefined
    if (wants('agents') || wants('me') || wants('lead') || wants('tasks')) {
      agents = await deps.listActiveAgentInstancesAsync(workspaceId, { includeHistoricalRoster })
    }

    if (wants('agents')) {
      out.agents = agents
    }

    let me = (wants('me') || wants('tasks')) && agents ? (agentId ? agents.find((agent) => agent.id === agentId) : undefined) : undefined

    // Fallback: if agentId is provided but agent is not active, try to load it from DB
    // to get their family/roles for bootstrap context (e.g. for re-registration signal).
    if (!me && agentId && (wants('me') || wants('tasks'))) {
      const known = await deps.getAgentInstanceByIdAsync(agentId)
      if (known) {
        if (known.workspaceId === workspaceId) {
          me = known
        } else {
          const error = new Error(`agent_workspace_mismatch: Agent ${agentId} belongs to workspace ${known.workspaceId}, not ${workspaceId}.`)
          Object.assign(error, { code: 'agent_workspace_mismatch' })
          throw error
        }
      }
    }

    if (wants('me')) {
      out.me = me
    }

    if (wants('lead') && agents) {
      out.lead = agents.find((agent) => agent.isLead)
    }

    let graph: any | undefined
    if (wants('tasks') || wants('blocked') || wants('reviews') || wants('qa')) {
      const listId = `${deps.getOptions().namespace}::workspace-${workspaceId}`
      graph = await deps.getTaskGraphAsync(listId)
    }

    if (wants('tasks') && graph) {
      const routingAgents = await deps.listActiveAgentInstancesAsync(workspaceId, { includeHistoricalRoster: true })
      if (!me && agentId) me = routingAgents.find((agent) => agent.id === agentId)
      const currentAgent = me
      const warmStartFrom = me?.metadata?.warmStartFrom as string | undefined
      const otherActiveFamilyAgentIds =
        currentAgent
          ? routingAgents
              .filter((a) => a.family === currentAgent.family && a.id !== currentAgent.id && a.status === 'active' && a.isLive)
              .map((a) => a.id)
          : []
      const assignedToMe = getAssignedToMeWithWarmStart(deps, graph, agentId || '', warmStartFrom, otherActiveFamilyAgentIds)

      const readyForMyRoles: Record<string, TaskRecord[]> = {}
      if (currentAgent) {
        const capabilities = await deps.listCapabilityMatrixAsync()
        const assignedIds = new Set(assignedToMe.map((t: any) => t.id))
        const seenBootstrap = new Set<string>()
        const queuePinAgentIds = new Set(
          routingAgents
            .filter((agent) => agentRetainsQueuePin(agent, deps.getOptions().agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS))
            .map((agent) => agent.id)
        )
        const lanePinHolderAgentIds = new Set(routingAgents.filter(agentHoldsLanePin).map((agent) => agent.id))
        for (const [role, status] of ROLE_STATUS_MAP) {
          if (!roleSatisfies(role, currentAgent.roles)) continue
          const tasks = rankAndFenceTasksForAgent(deps, 
            graph,
            listActionableTasksByStatusFromGraph(graph, currentAgent.roles, status, currentAgent.id, 20, queuePinAgentIds, currentAgent.family, lanePinHolderAgentIds),
            currentAgent,
            routingAgents,
            capabilities,
            deps.getOptions().capabilityDownwardFenceDelta ?? 2
          )
            .filter((t: any) => {
              if (seenBootstrap.has(t.id) || assignedIds.has(t.id)) return false

              const taskRequiredRoles = (t.metadata?.requiredRoles || []) as AgentRole[]
              const matchesRole = taskRequiredRoles.length === 0 || usesFixOwnerFallbackLane(status, taskRequiredRoles)
                ? role === 'dev'
                : agentSatisfiesRequiredRoles([role], taskRequiredRoles)

              const impliedRole = getImpliedRoleForReadyStatus(status)
              const matchesStatus = impliedRole === role

              if (!matchesRole && !matchesStatus) return false

              seenBootstrap.add(t.id)
              return true
            })
          if (tasks.length > 0) readyForMyRoles[role] = tasks
        }
      }

      const taskById = new Map<string, Pick<TaskRecord, 'id' | 'title' | 'metadata'>>(
        graph.tasks.map((task: TaskRecord) => [task.id, task])
      )
      const summarizeTask = (task: TaskRecord): WorkspaceMyWorkTaskItem => {
        const ref = buildTaskDisplayRef(task, taskById)
        return {
          id: task.id,
          title: task.title,
          displayRef: ref.displayRef,
          summaryTaskId: ref.summaryTaskId,
          summaryTitle: ref.summaryTitle,
          status: task.status,
          priority: task.priority,
          complexity: task.complexity,
          sodEvidence: readTaskSodEvidence(task),
          updatedAt: task.updatedAt
        }
      }

      const assignedToMeItems = assignedToMe.map(summarizeTask)
      const myInProgressCount = assignedToMe.filter((t) => ['in_progress', 'review_in_progress', 'qa_in_progress'].includes(t.status)).length

      const readyForMyRolesItems: Record<string, WorkspaceMyWorkTaskItem[]> = {}
      let readyForMyRolesCount = 0

      for (const [role, tasks] of Object.entries(readyForMyRoles)) {
        readyForMyRolesItems[role] = tasks.map(summarizeTask)
        readyForMyRolesCount += tasks.length
      }

      out.tasks = {
        assignedToMe: assignedToMeItems,
        myInProgressCount,
        readyForMyRoles: readyForMyRolesItems,
        readyForMyRolesCount
      }
    }

    if (wants('brief')) {
      out.brief = await workspaceBrief(deps, workspaceId) || undefined
    }

    if (wants('blocked') && graph) {
      const blockedRelevant = graph.tasks.filter((task: any) => task.status === 'blocked').slice(0, 50)
      if (out.tasks) {
        out.tasks.blockedRelevant = blockedRelevant
      } else {
        out.tasks = { assignedToMe: [], readyForMyRoles: {}, blockedRelevant }
      }
    }

    if (wants('reviews')) {
      const taskById = new Map<string, TaskRecord>((graph?.tasks || []).map((task: TaskRecord) => [task.id, task]))
      out.reviews = {
        openFindings: (await deps.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'actionable' }))
          .slice(0, 50)
          .map((finding) => {
            const task = taskById.get(finding.taskId)
            const ref = task ? buildTaskDisplayRef(task, taskById) : undefined
            return { ...finding, taskTitle: task?.title, taskDisplayRef: ref?.displayRef }
          })
      }
    }

    if (wants('qa')) {
      const taskById = new Map<string, TaskRecord>((graph?.tasks || []).map((task: TaskRecord) => [task.id, task]))
      out.qa = {
        recentResults: (await deps.listQaResultsAsync(workspaceId, { limit: 20 }))
          .map((result) => {
            const task = taskById.get(result.taskId)
            const ref = task ? buildTaskDisplayRef(task, taskById) : undefined
            return { ...result, taskTitle: task?.title, taskDisplayRef: ref?.displayRef }
          })
      }
    }

    if (wants('roleBriefs')) {
      out.roleBriefs = deps.getAdapter().engine === 'postgres' ? undefined : await buildDefaultRoleBriefs(deps, workspaceId)
    }

    if (wants('agentBrief')) {
      out.agentBrief = deps.getAdapter().engine === 'postgres'
        ? undefined
        : me
          ? await agentBrief(deps, workspaceId, me.id) || undefined
          : undefined
    }

    if (wants('consistency')) {
      out.consistencyChecks = await deps.memoryConsistencyChecks(workspaceId)
    }

    if (wants('preferences')) {
      const workspace = out.workspace || await deps.getWorkspaceByIdAsync(workspaceId)
      const preferences = await deps.listGlobalPreferencesAsync()
      out.preferences = preferences
      if (workspace) {
        const digests = await deps.buildMemoryDigestsForWorkspace(workspace, preferences)
        out.memoryDigests = digests

        const globalResults = await deps.listScopedMemoryAsync('global')
        const familyResults = me?.family ? await deps.listScopedMemoryAsync('family', undefined, me.family) : []
        const workspaceResults = await deps.listScopedMemoryAsync('workspace', workspace.primaryPath || undefined)

        const myTasks = out.tasks?.assignedToMe || []
        const taskResults: SearchResult[] = []
        for (const task of myTasks) {
          const results = await deps.listScopedMemoryAsync('task', workspace.primaryPath || undefined, undefined)
          // Filter to just this task's daily files (simplification for bootstrap)
          taskResults.push(...results.filter(r => r.path?.includes(task.id)))
        }

        out.memory = {
          global: globalResults,
          family: familyResults,
          workspace: workspaceResults,
          task: taskResults,
          curated: deps.readBootstrapCuratedMemory(workspace),
          digests
        }
      }
    }

    if (!sections && !lite) {
      deps.getOptions().runtimeLogger?.info('memory-service', 'workspace-bootstrap', {
        workspaceId,
        agentId: agentId || null,
        activeAgents: agents?.length || 0,
        assignedToMe: out.tasks?.assignedToMe.length || 0,
        readyForMyRoles: Object.values(out.tasks?.readyForMyRoles || {}).reduce((sum, arr) => sum + arr.length, 0),
        blockedRelevant: out.tasks?.blockedRelevant?.length || 0,
        openFindings: out.reviews?.openFindings.length || 0,
        recentQa: out.qa?.recentResults.length || 0,
        consistencyChecks: out.consistencyChecks?.length || 0,
        preferences: out.preferences?.length || 0
      })
    }

    return out
  }

function getReleaseHeldAssignments(graph: TaskGraph, agentId: string, warmStartFrom?: string, otherActiveFamilyAgentIds: string[] = []): TaskRecord[] {
  const matchesAssignment = (task: TaskRecord, assignedTo: string): boolean => {
    const metadata = task.metadata || {}
    const assignedAgentId = readStringValue(metadata.assignedAgentId) || readRoutingAssignedAgentId(metadata)
    return assignedAgentId === assignedTo && !isTerminalTaskStatus(task.status) && !isReleaseEligibleForNewClaim(task)
  }
  const direct = graph.tasks.filter((task) => matchesAssignment(task, agentId))
  if (direct.length > 0 || !warmStartFrom || otherActiveFamilyAgentIds.length > 0) return direct
  return graph.tasks.filter((task) => matchesAssignment(task, warmStartFrom))
}

function getAssignedToMeWithWarmStart(deps: WorkspaceBriefsDeps, graph: TaskGraph, agentId: string, warmStartFrom?: string, otherActiveFamilyAgentIds: string[] = []): TaskRecord[] {
    let assignedToMe = graph.tasks.filter((task) => {
      const metadata = task.metadata || {}
      const assignedAgentId = readStringValue(metadata.assignedAgentId) || readRoutingAssignedAgentId(metadata)
      return assignedAgentId === agentId && !isTerminalTaskStatus(task.status) && isReleaseEligibleForNewClaim(task)
    })

    if (assignedToMe.length === 0 && warmStartFrom) {
      // Logic Guard: If there are other active agents of the same family, they have precedence
      // or are already holding the work. Inheritance is a recovery action for when the family
      // is completely detached or missing.
      if (otherActiveFamilyAgentIds.length > 0) {
        return []
      }

      assignedToMe = graph.tasks.filter((task) => {
        const metadata = task.metadata || {}
        const assignedAgentId = readStringValue(metadata.assignedAgentId) || readRoutingAssignedAgentId(metadata)
        const recoveredFrom = typeof metadata.assignmentRecoveredFrom === 'string' ? metadata.assignmentRecoveredFrom : undefined

        // Match if directly assigned to predecessor, or if unassigned but recently recovered from predecessor
        const isCurrentlyUnassigned = !assignedAgentId
        const match = (assignedAgentId === warmStartFrom) || (isCurrentlyUnassigned && recoveredFrom === warmStartFrom)

        return match && !isTerminalTaskStatus(task.status) && isReleaseEligibleForNewClaim(task)
      }).map(t => ({
        ...t,
        metadata: { ...t.metadata, warmStart: true, predecessorId: warmStartFrom }
      }))
    }
    return assignedToMe
  }

export async function workspaceBrief(deps: WorkspaceBriefsDeps, workspaceId: string): Promise<WorkspaceBrief | null> {
    const cached = deps.getBriefCache().get(workspaceId)
    const TTL = 5 * 60 * 1000 // 5 minutes
    if (cached && Date.now() - cached.at < TTL) {
      return cached.brief
    }

    const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
    if (!workspace) return null
    const agents = await deps.listActiveAgentInstancesAsync(workspaceId, { includeHistoricalRoster: true })
    const liveAgentCount = agents.filter((a) => a.isLive).length
    const lead = agents.find((agent) => agent.isLead)
    const listId = `${deps.getOptions().namespace}::workspace-${workspaceId}`
    const graph = await deps.getTaskGraphAsync(listId)
    const summaryTask = selectWorkspaceBriefSummary(graph.tasks)
    const workflow = summaryTask ? await deps.getSummaryWorkflowStateAsync(summaryTask.id, summaryTask.metadata) : null
    const workflowState = workflow?.summaryTaskId === summaryTask?.id && workflow?.workspaceId === workspaceId ? workflow : null
    const openFindings = (await deps.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'actionable' })).slice(0, 3)
    const recentResults = await deps.listQaResultsAsync(workspaceId, { limit: 5 })
    const lastActivityDigest = await deps.getLastActivityDigest(workspaceId)

    const blockers = graph.tasks
      .filter((task) => task.status === 'blocked')
      .slice(0, 3)
      .map((task) => ({ id: task.id, title: task.title }))
    const findingLines = openFindings.map((finding) => `[${finding.severity}] ${finding.title}`)
    // A bare task id is the exact form the canonical Reporting contract prohibits, and a brief is
    // the surface that contract is delivered through -- it must not violate it (task 9fa66dfd).
    const briefTaskTitleById = new Map(graph.tasks.map((task) => [task.id, task.title]))
    const qaSignals = recentResults.map((result) => {
      const failingChecks = result.failingChecks || []
      const title = briefTaskTitleById.get(result.taskId)
      const reference = title ? `${title} (${result.taskId.slice(0, 8)})` : result.taskId.slice(0, 8)
      return `${result.outcome.toUpperCase()} ${reference}${failingChecks.length ? ` • ${failingChecks.join(', ')}` : ''}`
    })
    const distillOnlyMemoryCount = await deps.countDistillOnlyMemoryAsync(workspaceId)
    const distillSignals = distillOnlyMemoryCount > 0 ? [`Distill-only memory: ${distillOnlyMemoryCount} items (high drift risk)`] : []
    const memoryHighlights = deps.getAdapter().engine === 'postgres'
      ? []
      : deps.listWorkspaceMemoryHighlights(workspace).slice(0, 3)
    const preferenceResults = await deps.listGlobalPreferencesAsync()
    const memoryDigests = await deps.buildMemoryDigestsForWorkspace(workspace, preferenceResults)
    const preferencesClipped: ClippedText[] = []
    const preferences = memoryDigests.preferencesDigest.map((p) => p.text)
    for (const p of preferenceResults.slice(0, memoryDigests.preferencesDigest.length || 8)) {
      const clipped = smartClip(p.snippet, 120, p.path)
      preferencesClipped.push(clipped)
    }
    const summary = summaryTask
      ? {
          id: summaryTask.id,
          title: summaryTask.title,
          status: summaryTask.status,
          kind: isTaskKind(summaryTask.metadata?.kind) ? summaryTask.metadata?.kind : undefined,
          workflow: workflowState?.workflow,
          phase: workflowState?.phase,
          planStatus: workflowState?.planStatus,
          reviewStatus: workflowState?.reviewStatus,
          analysisStatus: workflowState?.analysisStatus,
          executionReady: workflowState?.executionReady,
          executionMode: typeof summaryTask.metadata?.executionMode === 'string' ? summaryTask.metadata.executionMode : undefined,
          rosterStartupPolicy: typeof summaryTask.metadata?.rosterStartupPolicy === 'string' ? summaryTask.metadata.rosterStartupPolicy : undefined
        }
      : undefined

    const livingBrief = workflowState?.livingBrief
    const livingBriefClipped = livingBrief ? smartClip(livingBrief, 300, summaryTask?.id) : undefined

    const digestLines = lastActivityDigest ? [
      lastActivityDigest.recentChanges.length ? `Recent: ${lastActivityDigest.recentChanges.join('; ')}` : '',
      lastActivityDigest.nextSteps.length ? `Next: ${lastActivityDigest.nextSteps.join('; ')}` : '',
      lastActivityDigest.handoffs.length ? `Handoffs: ${lastActivityDigest.handoffs.join('; ')}` : '',
      lastActivityDigest.staleRecoveryNote ? `Recovery: ${lastActivityDigest.staleRecoveryNote}` : ''
    ].filter(Boolean) : []

    const lines = [
      `Workspace ${workspace.title} (${workspace.id}).`,
      'Core Discipline: treat Codorq MCP as the source of truth; do not rely on terminal chat or guessed SQL; persist all outcomes through MCP tools before reporting completion.',
      `Agents: ${agents.length} registered, ${liveAgentCount} live.`,
      lead ? `Lead: ${lead.displayName}.` : 'Lead: unassigned.',
      summaryTask ? `Current summary scope: ${JSON.stringify(taskReleaseScope(summaryTask, graph))}.` : '',
      `Lead sweep invariant: ${LEAD_DELIVERY_INVARIANT} Refresh workspace_my_work after compact before acting.`,
      `Release runway snapshot: ${JSON.stringify(releaseRunway(graph))}.`,
      `Integration queue snapshot: ${JSON.stringify(buildIntegrationQueue(graph, { nowMs: Date.now(), workspaceMetadata: workspace.metadata }).rows.slice(0, 3).map(row => ({ task: row.title, accepted: row.acceptedCommit, owner: row.ownerAgentId, nextGate: row.nextGate, blocker: row.blocker, ageSeconds: row.ageSeconds })))}.`,
      summary
        ? `Current summary task: ${summary.title} [${summary.status}]${summary.phase ? ` • phase=${summary.phase}` : ''}${summary.planStatus ? ` • plan=${summary.planStatus}` : ''}${summary.executionReady ? ' • executionReady=yes' : ''}${summary.executionMode ? ` • mode=${summary.executionMode}` : ''}.`
        : 'Current summary task: none selected.',
      livingBriefClipped ? `Living brief: ${livingBriefClipped.text}` : '',
      digestLines.length ? `Last activity: ${digestLines.join(' | ')}` : '',
      blockers.length ? `Blockers: ${blockers.map(b => b.title).join('; ')}.` : 'Blockers: none.',
      findingLines.length ? `Open findings: ${findingLines.join('; ')}.` : 'Open findings: none.',
      qaSignals.length ? `QA: ${qaSignals.join('; ')}.` : 'QA: no recent results.',
      distillSignals.length ? `Distillation: ${distillSignals.join('; ')}.` : '',
      memoryHighlights.length ? `Memory highlights: ${memoryHighlights.join('; ')}.` : 'Memory highlights: none.',
      memoryDigests.preferencesDigest.length ? `User preferences: ${memoryDigests.preferencesDigest.map((item) => item.text).join('; ')}.` : 'User preferences: none.',
      memoryDigests.workflowRulesDigest.length ? `Workflow rules: ${memoryDigests.workflowRulesDigest.map((item) => item.text).join('; ')}.` : '',
      memoryDigests.repoRulesDigest.length ? `Repo rules: ${memoryDigests.repoRulesDigest.map((item) => item.text).join('; ')}.` : '',
      memoryDigests.recentLessonsDigest.length ? `Recent lessons: ${memoryDigests.recentLessonsDigest.map((item) => item.text).join('; ')}.` : ''
    ].filter(Boolean)

    const out: WorkspaceBrief = {
      workspaceId: workspace.id,
      title: workspace.title,
      lead: lead?.displayName,
      activeAgentCount: agents.length,
      liveAgentCount,
      currentSummaryTask: summary,
      livingBriefSummaryTaskId: workflowState?.summaryTaskId,
      livingBrief: livingBrief || undefined,
      livingBriefClipped,
      lastActivityDigest: lastActivityDigest || undefined,
      blockers,
      openFindings: findingLines,
      qaSignals,
      memoryHighlights,
      memoryDigests,
      preferences,
      preferencesClipped,
      text: lines.join(' ')
    }
    deps.getBriefCache().set(workspaceId, { brief: out, at: Date.now() })
    deps.getOptions().runtimeLogger?.debug('memory-service', 'workspace-brief', {
      workspaceId,
      currentSummaryTaskId: summary?.id || null,
      blockers: blockers.length,
      openFindings: findingLines.length,
      qaSignals: qaSignals.length,
      memoryHighlights: memoryHighlights.length
    })
    return out
  }

export async function agentBrief(deps: WorkspaceBriefsDeps, workspaceId: string, agentId: string): Promise<AgentBrief | null> {
    const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
    if (!workspace) return null
    const agent = await deps.getAgentInstanceByIdAsync(agentId)
    if (!agent || agent.workspaceId !== workspaceId) return null

    const listId = `${deps.getOptions().namespace}::workspace-${workspaceId}`
    const graph = await deps.getTaskGraphAsync(listId)
    const warmStartFrom = agent.metadata?.warmStartFrom as string | undefined
    const agents = await deps.listActiveAgentInstancesAsync(workspaceId)
    const otherActiveFamilyAgentIds = agents
      .filter((a) => a.family === agent.family && a.id !== agent.id && a.status === 'active')
      .map((a) => a.id)
    const assignedTasks = getAssignedToMeWithWarmStart(deps, graph, agentId, warmStartFrom, otherActiveFamilyAgentIds)
    const assignedWork = assignedTasks
      .slice(0, 4)
      .map((task) => {
        const title = task.title
        return task.metadata?.warmStart ? `${title} (warm-start from ${task.metadata.predecessorId})` : title
      })
    // listActionableTasksAsync only covers the 'ready' role-pull queue, so an exact assignment
    // that is currently changes_required or qa_failed shows up in assignedWork but never here --
    // the agent sees it, but has no legal claim path surfaced, and stays in Presence Mode
    // waiting for an instruction that never comes (finding a6f1753c). Both statuses are legally
    // resumable by their exact assignee via a status -> in_progress transition.
    const exactAssignedResumableWork = assignedTasks
      .filter((task) => task.status === 'changes_required' || task.status === 'qa_failed')
      .map((task) => task.title)
    const roleReadyActionableWork = (await deps.listActionableTasksAsync(listId, agent.roles, agent.id, 4, undefined, agent.family)).map((task) => task.title)
    const actionableWork = [...new Set([...exactAssignedResumableWork, ...roleReadyActionableWork])].slice(0, 4)
    const relevantTaskIds = new Set(
      graph.tasks
        .filter((task) => {
          const metadata = task.metadata || {}
          const assignedAgentId = readStringValue(metadata.assignedAgentId)
          const recoveredFrom = readStringValue(metadata.assignmentRecoveredFrom)
          const isCurrentlyUnassigned = !assignedAgentId

          const isAssignedToMeOrPred = assignedAgentId === agentId ||
                                       assignedAgentId === warmStartFrom ||
                                       (isCurrentlyUnassigned && recoveredFrom === warmStartFrom)

          const requiredRoles = Array.isArray(metadata.requiredRoles)
            ? (metadata.requiredRoles as string[]).filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
            : []
          return isAssignedToMeOrPred || agentSatisfiesRequiredRoles(agent.roles, requiredRoles)
        })
        .map((task) => task.id)
    )
    const relevantFindings = (await deps.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'actionable' }))
      .filter((finding) => relevantTaskIds.has(finding.taskId))
      .slice(0, 4)
      .map((finding) => `[${finding.severity}] ${finding.title}`)
    // Families outside ACTIVE_SKILL_FAMILIES have no skills directory for skills-sync to install
    // into, so the canonical contract reaches them only here. Keyed on the family rather than a
    // hardcoded 'opencode' so a future family is covered the moment it is added, and delivered
    // through MCP so a hand-run session in an ordinary terminal is covered as well as an adapter-
    // or tmux-launched one (task 9fa66dfd).
    const reportingContractClauses = isSkillFamily(agent.family) ? [] : readCanonicalReportingClauses()
    const taskTitleById = new Map(graph.tasks.map((task) => [task.id, task.title]))
    const qaSignals = (await deps.listQaResultsAsync(workspaceId, { limit: 10 }))
      .filter((result) => result.agentId === agentId || relevantTaskIds.has(result.taskId))
      .slice(0, 4)
      .map((result) => {
        const title = taskTitleById.get(result.taskId)
        const shortId = result.taskId.slice(0, 8)
        return `${result.outcome.toUpperCase()} ${title ? `${title} (${shortId})` : shortId}`
      })
    const memoryHighlights = deps.getAdapter().engine === 'postgres'
      ? []
      : deps.listWorkspaceMemoryHighlights(workspace).slice(0, 2)
    const preferenceResults = await deps.listGlobalPreferencesAsync()
    const memoryDigests = await deps.buildMemoryDigestsForWorkspace(workspace, preferenceResults)
    const preferencesClipped: ClippedText[] = []
    const preferences = memoryDigests.preferencesDigest.slice(0, 2).map((p) => p.text)
    for (const p of preferenceResults.slice(0, preferences.length || 2)) {
      preferencesClipped.push(smartClip(p.snippet, 120, p.path))
    }

    const lines = [
      `Agent brief for ${agent.displayName}.`,
      `Roles: ${agent.roles.join(', ')}.`,
      assignedWork.length ? `Assigned work: ${assignedWork.join('; ')}.` : 'Assigned work: none.',
      actionableWork.length ? `Actionable work: ${actionableWork.join('; ')}.` : 'Actionable work: none.',
      relevantFindings.length ? `Relevant findings: ${relevantFindings.join('; ')}.` : 'Relevant findings: none.',
      qaSignals.length ? `QA signals: ${qaSignals.join('; ')}.` : 'QA signals: none.',
      memoryHighlights.length ? `Memory highlights: ${memoryHighlights.join('; ')}.` : 'Memory highlights: none.',
      preferences.length ? `User preferences: ${preferences.join('; ')}.` : 'User preferences: none.',
      memoryDigests.workflowRulesDigest.length ? `Workflow rules: ${memoryDigests.workflowRulesDigest.slice(0, 3).map((item) => item.text).join('; ')}.` : '',
      memoryDigests.repoRulesDigest.length ? `Repo rules: ${memoryDigests.repoRulesDigest.slice(0, 3).map((item) => item.text).join('; ')}.` : '',
      memoryDigests.recentLessonsDigest.length ? `Recent lessons: ${memoryDigests.recentLessonsDigest.slice(0, 3).map((item) => item.text).join('; ')}.` : '',
      reportingContractClauses.length ? `Canonical contract: ${reportingContractClauses.join(' ')}` : ''
    ]

    const out: AgentBrief = {
      workspaceId,
      agentId,
      displayName: agent.displayName,
      ...(agent.worktreePath ? { worktreePath: agent.worktreePath } : {}),
      roles: agent.roles,
      assignedWork,
      actionableWork,
      relevantFindings,
      qaSignals,
      memoryHighlights,
      memoryDigests,
      preferences,
      preferencesClipped,
      text: lines.join(' ')
    }
    deps.getOptions().runtimeLogger?.debug('memory-service', 'agent-brief', {
      workspaceId,
      agentId,
      roles: agent.roles,
      assignedWork: assignedWork.length,
      actionableWork: actionableWork.length,
      relevantFindings: relevantFindings.length,
      qaSignals: qaSignals.length
    })
    return out
  }

export async function roleBrief(deps: WorkspaceBriefsDeps, workspaceId: string, role: AgentRole, agentId: string): Promise<RoleBrief | null> {
    const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
    if (!workspace) return null
    const agent = await deps.getAgentInstanceByIdAsync(agentId)
    if (!agent || agent.workspaceId !== workspaceId || agent.status !== 'active') {
      throw new Error(`Agent is not active in workspace: ${agentId}`)
    }
    if (!roleSatisfies(role, agent.roles)) {
      throw new Error(`Agent ${agent.displayName} is registered for roles ${agent.roles.join(', ') || 'none'}, which does not satisfy ${role}`)
    }
    return buildWorkspaceRoleBrief(deps, workspaceId, role, agentId)
  }

export async function buildWorkspaceRoleBrief(deps: WorkspaceBriefsDeps, workspaceId: string, role: AgentRole, agentId?: string): Promise<RoleBrief | null> {
    const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
    if (!workspace) return null
    const brief = await workspaceBrief(deps, workspaceId)
    if (!brief) return null
    const listId = `${deps.getOptions().namespace}::workspace-${workspaceId}`
    const immediateWork = (await deps.listActionableTasksAsync(listId, [role], undefined, 3)).map((task) => task.title)
    const blockedRelevant = (await deps.getTaskGraphAsync(listId)).tasks
      .filter((task) => task.status === 'blocked')
      .slice(0, 3)
      .map((task) => task.title)
    const memoryHighlights = deps.getAdapter().engine === 'postgres'
      ? []
      : deps.listWorkspaceMemoryHighlights(workspace).slice(0, 2)
    const preferences = brief.preferences.slice(0, 2)
    const memoryDigests = brief.memoryDigests

    let focus: string[] = []
    if (role === 'lead') {
      focus = [
        brief.currentSummaryTask
          ? `Drive ${brief.currentSummaryTask.title}`
          : 'Establish the active summary task',
        'Fill eligible idle capacity with executable work; name gates or plan exhaustion',
        brief.openFindings.length ? 'Triage open findings' : 'Watch for new review and QA signals',
        'Dispose of unresolved unexpected capacity losses before concluding no work; channel acknowledgement does not resolve a loss'
      ]
    } else if (role === 'reviewer') {
      focus = [
        brief.openFindings.length ? 'Review and refine open findings' : 'Inspect review-ready work',
        'Check for missing risks, gaps, and weak assumptions',
        brief.currentSummaryTask?.phase ? `Align reviews with phase=${brief.currentSummaryTask.phase}` : 'Align with the active workflow'
      ]
    } else if (role === 'qa') {
      focus = [
        brief.qaSignals.length ? 'Validate failing or recent QA signals' : 'Prepare validation coverage',
        'Check acceptance criteria and regression risk',
        brief.currentSummaryTask?.executionReady ? 'Track execution outputs approaching QA' : 'Shape validation strategy before release'
      ]
    } else if (role === 'docs_dev') {
      focus = [
        immediateWork.length ? 'Take the next documentation task' : 'Wait for documentation work to be released',
        'Update docs, guides, changelogs, tutorials, skills, templates, and terminology with focused evidence',
        brief.currentSummaryTask?.phase ? `Keep documentation aligned with phase=${brief.currentSummaryTask.phase}` : 'Keep documentation aligned with the active workflow'
      ]
    } else if (role === 'maintenance_dev') {
      focus = [
        immediateWork.length ? 'Take the next maintenance task' : 'Wait for low-risk upkeep work to be released',
        'Handle bounded audits, link checks, terminology sweeps, changelog hygiene, fixtures, and generated artifact checks',
        'Avoid lead decisions, review/QA gates, architecture choices, broad refactors, risky implementation, and security-sensitive changes'
      ]
    } else {
      focus = [
        immediateWork.length ? 'Take the next actionable implementation task' : 'Wait for executable work to be released',
        'Keep implementation evidence and local tests honest',
        brief.currentSummaryTask?.phase ? `Stay aligned with phase=${brief.currentSummaryTask.phase}` : 'Stay aligned with the active workflow'
      ]
    }

    const lines = [
      `${role} brief for workspace ${workspace.title}.`,
      'Core Discipline: treat Codorq MCP as the source of truth; do not rely on terminal chat or guessed SQL; persist all outcomes through MCP tools before reporting completion.',
      `Focus: ${focus.join('; ')}.`,
      immediateWork.length ? `Immediate work: ${immediateWork.join('; ')}.` : 'Immediate work: none.',
      blockedRelevant.length ? `Blocked items: ${blockedRelevant.join('; ')}.` : 'Blocked items: none.',
      memoryHighlights.length ? `Memory highlights: ${memoryHighlights.join('; ')}.` : 'Memory highlights: none.',
      preferences.length ? `User preferences: ${preferences.join('; ')}.` : 'User preferences: none.',
      memoryDigests?.workflowRulesDigest.length ? `Workflow rules: ${memoryDigests.workflowRulesDigest.slice(0, 3).map((item) => item.text).join('; ')}.` : '',
      memoryDigests?.repoRulesDigest.length ? `Repo rules: ${memoryDigests.repoRulesDigest.slice(0, 3).map((item) => item.text).join('; ')}.` : '',
      memoryDigests?.recentLessonsDigest.length ? `Recent lessons: ${memoryDigests.recentLessonsDigest.slice(0, 3).map((item) => item.text).join('; ')}.` : ''
    ]

    const out = {
      workspaceId,
      role,
      agentId: agentId || undefined,
      focus,
      immediateWork,
      blockers: blockedRelevant,
      memoryHighlights,
      memoryDigests,
      preferences,
      text: lines.join(' ')
    }
    deps.getOptions().runtimeLogger?.debug('memory-service', 'role-brief', {
      workspaceId,
      role,
      immediateWork: immediateWork.length,
      blockers: blockedRelevant.length,
      memoryHighlights: memoryHighlights.length
    })
    return out
  }

export function findLeadFallback(deps: WorkspaceBriefsDeps, 
    rosterSlots: SummaryTaskRosterSlotRecord[],
    agentById: Map<string, AgentInstanceRecord>,
    sessionsById: Map<string, { updatedAt: string }>
  ): SummaryTaskRosterSlotRecord | null {
    for (const slot of rosterSlots) {
      if (slot.role !== 'lead') continue
      if (!slot.assignedAgentId) continue
      const agent = agentById.get(slot.assignedAgentId)
      if (!agent || agent.status !== 'active' || !agent.sessionId) continue
      const session = sessionsById.get(agent.sessionId)
      if (session && !isStaleTimestamp(session.updatedAt)) {
        return slot
      }
    }
    return null
  }

function readTaskSodEvidence(task: Pick<TaskRecord, 'status' | 'metadata'>): WorkspaceTaskSodEvidence | undefined {
  const exception = readSodException(task.metadata)
  if (exception && sodExceptionFor(task.metadata, task.status, exception.agentId)) return {
    status: 'exception_authorized', independent: false, reason: exception.reason, recordedAt: exception.authorizedAt,
    authorizedBy: exception.authorizedBy, agentId: exception.agentId, stage: exception.stage, candidateCommit: exception.candidateCommit
  }
  if (
    task.status !== 'review_in_progress' &&
    task.status !== 'ready_for_qa' &&
    task.status !== 'qa_in_progress' &&
    task.status !== 'done' &&
    task.status !== 'qa_failed'
  ) {
    return undefined
  }
  const metadata = task.metadata || {}
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown>
    : {}
  const reason =
    readStringValue(routing.sodRelaxationReason) ||
    readStringValue(routing.sodOverrideReason) ||
    readStringValue((metadata.sodOverride as Record<string, unknown> | undefined)?.reason)
  const recordedAt = readStringValue(routing.sodRelaxationRecordedAt)
  if (readBooleanFlag(routing.allowSodRelaxation) === true || readBooleanFlag(routing.sodOverride) === true || reason) {
    return {
      status: 'fallback_approved',
      ...(reason ? { reason } : {}),
      ...(recordedAt ? { recordedAt } : {})
    }
  }
  return { status: 'clean' }
}

function normalizeWakeDeliveryReasonCode(reason: string): string {
  const dispatchabilityMatch = reason.match(/not dispatchable:\s*([a-z_]+)/)
  if (dispatchabilityMatch?.[1]) return dispatchabilityMatch[1]
  const noTerminalMatch = reason.match(/^no-terminal-control:\s*([a-z_ -]+)/)
  if (noTerminalMatch?.[1]) return noTerminalMatch[1].trim().replace(/\s+/g, '_')
  const leadingMatch = reason.match(/^([a-z_ -]+?)(?::|\(|$)/)
  const normalized = leadingMatch?.[1]?.trim().replace(/\s+/g, '_')
  return normalized || 'unspecified'
}

async function buildDefaultRoleBriefs(deps: WorkspaceBriefsDeps, workspaceId: string): Promise<RoleBrief[]> {
  const roles: AgentRole[] = ['lead', 'reviewer', 'qa', 'maintenance_dev', 'docs_dev', 'dev', 'frontend_dev', 'backend_dev']
  const results = await Promise.all(roles.map((role) => buildWorkspaceRoleBrief(deps, workspaceId, role)))
  return results.filter((brief): brief is RoleBrief => Boolean(brief))
}

/** The role-pull rows shown by workspace_my_work, shared with role-attention wake gating. */
export async function listRoleReadyWorkForAgent(
  deps: WorkspaceBriefsDeps,
  graph: TaskGraph,
  agent: AgentInstanceRecord,
  agents: AgentInstanceRecord[],
  assignedIds: ReadonlySet<string> = new Set()
): Promise<Record<string, TaskRecord[]>> {
  const capabilities = await deps.listCapabilityMatrixAsync()
  return listRoleReadyWorkForAgentWithCapabilities(deps, graph, agent, agents, capabilities, assignedIds)
}

function readChannelHistoryFromFiles(
  dataDir: string | undefined,
  topic: string,
  limit: number
): ChannelAttentionItem[] {
  if (!dataDir) return []
  const rows = readAllPersistedChannelHistory(dataDir)
  return rows
    .filter((row) => row.topic === topic)
    .slice(0, limit)
    .map((row) => ({
      sender: row.sender || 'unknown',
      message: row.message,
      timestamp: row.timestamp,
      metadata: row.metadata,
      type: 'message' as const,
      topic: row.topic,
      ...(typeof row.messageId === 'string' ? { messageId: row.messageId } : {})
    }))
}

function readAllPersistedChannelHistory(dataDir: string): PersistedChannelMessage[] {
  const historyDir = join(dataDir, 'channel-events')
  if (!existsSync(historyDir)) return []

  const files = readdirSync(historyDir)
    .filter((file) => file.endsWith('.jsonl'))
    .sort()
  // The daemon appends synchronously, so a file whose size and mtime are unchanged holds nothing
  // new. A time-based cache instead hid a post for up to its TTL after it was written.
  const signature = files.map((file) => {
    const stat = statSync(join(historyDir, file))
    return `${file}:${stat.size}:${stat.mtimeMs}`
  }).join('|')
  if (channelHistoryCache.dataDir === dataDir && channelHistoryCache.signature === signature) {
    return channelHistoryCache.rows
  }

  const out: PersistedChannelMessage[] = []
  for (const file of files) {
    const text = readFileSync(join(historyDir, file), 'utf-8')
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
    for (const line of lines) {
      const parsed = parseJsonObject(line) as PersistedChannelMessage | undefined
      if (!parsed || parsed.type !== 'message') continue
      if (typeof parsed.topic !== 'string' || typeof parsed.message !== 'string' || typeof parsed.timestamp !== 'string') continue
      out.push(parsed)
    }
  }

  out.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  channelHistoryCache.dataDir = dataDir
  channelHistoryCache.signature = signature
  channelHistoryCache.rows = out
  return out
}

const channelHistoryCache = {
  dataDir: '',
  signature: '',
  rows: [] as PersistedChannelMessage[]
}
