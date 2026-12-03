import { record } from './delivery-receipt.js'
import { retireWorktreesOnTaskClose } from './worktree-close-retire.js'
import { integrationProgressKey } from './integration-plan.js'
import { assertDeclaredReleaseScope } from './release-scope.js'
import { overlayDependencies } from './credentials/dependency-overlay.js'
import { coreTaskWakeDependencies } from './credentials/task-wake-dependencies.js'
import { coreTaskAgentDependencies } from './credentials/task-agent-dependencies.js'
import { currentCorePrincipal } from './credentials/execution-context.js'
import { CoreAuthError } from './credentials/types.js'
import { assertCoreTaskControlMetadata } from './credentials/task-input-policy.js'
import { applySodExceptionInput, assertSodExceptionNotSeededOnCreate, sodExceptionFor, sodExceptionRequestedAgentId } from './sod-exception.js'
import { retireWakeTracking } from './wake-submission.js'
import { applySourceIntegrationWrite } from './source-integration.js'
import { deliveryRepoPath } from './task-actor-guards.js'
import { dependencyClaimRefusal, hasVerifiedSourceIntegration, isDependencyGatedClaim, openDependencyIdsPostgres, openDependencyIdsSqlite } from './dependency-satisfaction.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { assertRetainedCleanupWrite, involvesRetainedCleanup, loadCoResidentSourcesPostgres, loadCoResidentSourcesSqlite } from './retained-source.js'
import { checkSharedRetentionPostgres, checkSharedRetentionSqlite, type SharedRetainedSourceWrite } from './shared-retained-source.js'
import { applyDeliveryWrite, assertDeliveryKeyWrites, assertQaAddendumNotHeld, blockedFromQaFailedPostgres, blockedFromQaFailedSqlite, deliveryFactNeeds, laneConflictMessage, liveLaneHoldersPostgres, liveLaneHoldersSqlite, nonGitResultPostgres, nonGitResultSqlite, releaseDeliveryState, roundQaResultPostgres, roundQaResultSqlite, toDeliveryActor } from './delivery-guards.js'
import { isLeadCompletionTransition, recordLeadCompletionInTransactionAsync, recordLeadCompletionInTransactionSync } from './lead-completions.js'
import type { PoolClient } from 'pg'
import { TaskUpdateConflictError } from './task-update-conflict.js'
import * as releases from './releases.js'
import { advanceSodSourceFallbackSelection, applySodSourceFallbackInput, assertSodSourceFallbackNotSeededOnCreate } from './sod-source-fallback.js'
import { join } from 'node:path'
import {
  agentSatisfiesRequiredRoles,
  roleSatisfies
} from '../agents.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { RuntimeLogger } from '../runtime/logger.js'
import {
  DEFAULT_TASK_PRIORITY
} from '../tasks/priority.js'
import {
  canTransitionTaskStatus,
  getInvalidTaskTransitionMessage,
  isReviewRecoveryTransition,
  isSummaryCoordinationCloseTransition,
  type TaskStatus
} from '../tasks/status.js'
import { validateImplementationHandoffWorktree } from '../git-worktree.js'
import type { AgentInstanceRecord } from './agents-service.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS } from './agent-liveness.js'
import { SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY } from './assignment-recovery-store.js'
import type { LiveEventType } from './event-bus.js'
import {
  normalizeAgentRoles,
  normalizeStringArray,
  readStringValue,
  isStaleTimestamp
} from './metadata-utils.js'
import { capabilityFloorComplexity, requiresQualifiedFinalSignoff, weakensProtectedCapabilityFloor } from './capability-router.js'
import { getAgentDispatchDiagnostics, readWorkspaceFamilyPause } from './scheduler-assignment.js'
import { isNonLeadExecutableSchedulerWakeTask } from './scheduler-wake.js'
import {
  PrReviewStartInputSchema,
  TaskCreateInputSchema,
  TaskUpdateInputSchema
} from './schemas.js'
import type { RuntimeSessionRecord, TerminalBindingRecord } from './terminal-binding-types.js'
import type {
  TaskDependencyRecord,
  TaskEventRecord,
  TaskGraph,
  TaskGraphNode,
  TaskGraphPortfolioSummary,
  TaskListRecord,
  TaskRecord
} from './task-record-types.js'
import {
  canonicalizeTaskAssignmentMetadata,
  collectStatusStageRoutingAgentIds,
  isActiveTaskStatus,
  isRecoverableAssignmentStatus,
  isSummaryTaskMetadata,
  normalizeStatusStageRoutingMetadata,
  mergeSourceSodActors,
  preserveActiveQaClaimMetadata,
  remapStatusAfterAssignmentRecovery,
  repairStatusStageDrift,
  readSourceSodActors,
  warnRoutingAssignmentMisuse,
  withExecutionClaimAssignment,
  withQaFailureCorrectionMarker,
  type SourceSodActors
} from './task-stage-routing.js'
import {
  formatTaskClaimConflictMessage,
  hasCompletedImplementationHandoffEvidence,
  mergeMetadata,
  namespaceFromMetadata,
  validateExecutionHint,
  withNamespace
} from './task-metadata-merge.js'
import {
  parseTokenUsage,
  withTaskExecutionEvidence,
  withTaskExecutionProvenance,
  readTaskStageEntryAt
} from './task-execution-tracking.js'
import { withJiraInProgressSyncRequirement, withNormalizedJiraSyncOutcome } from './jira-sync.js'
import {
  buildTaskGraphPortfolioSummary,
  workspaceIdFromTaskListId
} from './task-graph-portfolio.js'
import * as taskGraphRecords from './task-graph-records.js'
import { TASK_METADATA_HISTORY_EVENT, partitionTaskMetadata } from './task-metadata-contract.js'
import type { TaskGraphDeps } from './task-graph-records.js'
import { assertNoBlockingFindings, withFindingVerificationHandoff } from './finding-routing.js'
import type { ReviewFindingRecord } from './findings.js'
import * as tasksService from './tasks-service.js'
import type { TasksServiceDeps } from './tasks-service.js'
import * as workspaceBriefs from './workspace-briefs.js'
import type { WorkspaceRecord } from './workspaces.js'
import { describeWorkspaceHold, resolveWorkspaceHold } from './operator-holds.js'

type SessionRecord = {
  id: string
  agent: string
  updatedAt: string
  projectPath?: string
  title?: string
}

type AssignmentInstructionInput = {
  workspaceId: string
  taskId: string
  title: string
  assignedAgentId: string
  actorAgent: string
  requiredRoles: string[]
}

type WorkflowViolationInput = {
  workspaceId: string
  taskId: string
  title: string
  actorAgentId: string
  actorDisplayName: string
  error: string
  headline?: string
  kind?: string
}

export interface TasksCrudDeps {
  db: any
  options: {
    namespace: string
    verifiedOperator?: boolean
    verifiedActorAgentId?: string
    agentHeartbeatTtlMs?: number
    jiraInProgressSyncEnabled?: boolean
    agentWorktree?: { baseDir?: string }
    channelSocketPath?: string
    mcpSessionId?: string
    runtimeLogger?: RuntimeLogger
  }
  getAdapter(): StorageAdapter
  getAgentInstanceById(agentId: string): AgentInstanceRecord | null
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  getTaskById(taskId: string): TaskRecord | null
  getTaskByIdAsync(taskId: string): Promise<TaskRecord | null>
  listReviewFindings(workspaceId: string, options: { taskId: string; status: 'open'; scope: 'raw' }): ReviewFindingRecord[]
  listReviewFindingsAsync(workspaceId: string, options: { taskId: string; status: 'open'; scope: 'raw' }): Promise<ReviewFindingRecord[]>
  touchActorLivenessAsync(actorAgentId?: string): Promise<void>
  getTaskList(listId: string): TaskListRecord | null
  getTaskListAsync(listId: string): Promise<TaskListRecord | null>
  getWorkspaceById(workspaceId: string): WorkspaceRecord | null
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  getRuntimeSessionById(sessionId: string): RuntimeSessionRecord | null
  getRuntimeSessionByIdAsync(sessionId: string): Promise<RuntimeSessionRecord | null>
  getSessionById(sessionId: string): SessionRecord | null
  getSessionByIdAsync(sessionId: string): Promise<SessionRecord | null>
  getTaskGraphAsync(listId: string): Promise<TaskGraph>
  getActiveChannelStateFiles(): Array<{
    name: string
    agentId: string
    tmuxPane: string
    watchPid: number | null
    sessionId: string | null
  }>
  listActiveAgentInstances(
    workspaceId: string,
    options?: { includeHistoricalRoster?: boolean }
  ): AgentInstanceRecord[]
  listActiveAgentInstancesAsync(
    workspaceId: string,
    options?: { includeHistoricalRoster?: boolean }
  ): Promise<AgentInstanceRecord[]>
  listTerminalBindingsSync(workspaceId: string): TerminalBindingRecord[]
  listTerminalBindings(workspaceId: string): Promise<TerminalBindingRecord[]>
  updateAgentInstance(input: unknown): AgentInstanceRecord
  updateAgentInstanceAsync(input: unknown): Promise<AgentInstanceRecord>
  ensureTaskExecutabilityForStatus(
    metadata: Record<string, unknown> | undefined,
    status: TaskStatus,
    taskId: string
  ): void
  validateTaskAssignment(
    metadata: Record<string, unknown> | undefined,
    status: TaskStatus
  ): void
  validateTaskAssignmentAsync(
    metadata: Record<string, unknown> | undefined,
    status: TaskStatus
  ): Promise<void>
  validateTaskExecutionActor(
    metadata: Record<string, unknown> | undefined,
    status: TaskStatus,
    taskId: string,
    actorAgentId?: string,
    previousStatus?: TaskStatus,
    currentMetadata?: Record<string, unknown>,
    administrativeExceptionWrite?: boolean
  ): void
  validateTaskExecutionActorAsync(
    metadata: Record<string, unknown> | undefined,
    status: TaskStatus,
    taskId: string,
    actorAgentId?: string,
    previousStatus?: TaskStatus,
    currentMetadata?: Record<string, unknown>,
    administrativeExceptionWrite?: boolean
  ): Promise<void>
  assertActiveStageClaimActorDispatchableAsync(input: {
    workspaceId?: string
    taskId: string
    taskTitle: string
    currentStatus: TaskStatus
    nextStatus: TaskStatus
    actorAgentId?: string
    assignedAgentId?: string
  }): Promise<void>
  assertRecoveryReplacementDispatchableAsync(task: TaskRecord, workspaceId: string, agentId: string): Promise<void>
  assertTaskCapabilityFloorAsync(input: {
    workspaceId?: string
    nextWorkspaceId?: string
    taskId: string
    taskTitle: string
    taskComplexity?: number | null
    currentStatus: TaskStatus
    nextStatus: TaskStatus
    actorAgentId?: string
    actorAgent?: string
    currentAssignedAgentId?: string
    nextAssignedAgentId?: string
    revalidateAssignedAgent?: boolean
    nextMetadata?: Record<string, unknown>
    protectedFloorWeakened: boolean
    overrideWritten: boolean
    signoffRequiresQualifiedAgent?: boolean
  }): Promise<string | undefined>
  withSingleAgentSodRelaxationMetadata(
    metadata: Record<string, unknown> | undefined,
    status: TaskStatus,
    actorAgentId?: string,
    actor?: AgentInstanceRecord | null
  ): Record<string, unknown> | undefined
  withSingleAgentSodRelaxationMetadataAsync(
    metadata: Record<string, unknown> | undefined,
    status: TaskStatus,
    actorAgentId?: string,
    actor?: AgentInstanceRecord | null
  ): Promise<Record<string, unknown> | undefined>
  insertTaskEvent(
    listId: string,
    taskId: string | undefined,
    eventType: string,
    actorAgent?: string,
    payload?: Record<string, unknown>,
    actorAgentId?: string
  ): void
  insertTaskEventAsync(
    listId: string,
    taskId: string | undefined,
    eventType: string,
    actorAgent?: string,
    payload?: Record<string, unknown>,
    actorAgentId?: string,
    client?: PoolClient
  ): Promise<void>
  invalidateCaches(workspaceId?: string): void
  logEvent(event: {
    action: string
    entity: string
    entityId?: string
    actorAgent?: string
    actorAgentId?: string
    projectPath?: string
    sessionId?: string
    metadata?: Record<string, unknown>
  }): void
  publishLiveEvent(
    type: LiveEventType,
    workspaceId: string | undefined,
    payload: Record<string, unknown>
  ): void
  writeTaskFileMirrorsForTask(task: TaskRecord): void
  writeTaskFileMirrorsForTaskAsync(task: TaskRecord): Promise<void>
  syncSummaryWorkflowStateFromTask(
    taskId: string,
    metadata: Record<string, unknown> | undefined
  ): void
  syncSummaryWorkflowStateFromTaskAsync(
    taskId: string,
    metadata: Record<string, unknown> | undefined
  ): Promise<void>
  maybeEmitTaskAssignmentInstruction(input: AssignmentInstructionInput): void
  maybeEmitTaskAssignmentInstructionAsync(input: AssignmentInstructionInput): Promise<void>
  maybeWakeAssignedAgentForTaskAsync(
    task: Pick<TaskRecord, 'id' | 'title' | 'status' | 'metadata'>,
    reason: 'task_created' | 'task_updated'
  ): Promise<void>
  maybeWakeRoleReadyAgentForTaskAsync(
    task: Pick<TaskRecord, 'id' | 'listId' | 'title' | 'status' | 'priority' | 'complexity' | 'metadata'>,
    reason: 'task_created' | 'task_updated'
  ): Promise<void>
  maybeWakeStageBacklogAfterTransitionAsync(
    workspaceId: string,
    listId: string,
    triggerTaskId: string
  ): Promise<void>
  maybePromoteUnblockedTasksAsync(
    completedTask: TaskRecord,
    actorAgentId?: string
  ): Promise<void>
  maybePromoteWorkflowGateHeldChildrenFromTaskTransitionAsync(
    previous: TaskRecord,
    next: TaskRecord,
    actorAgentId?: string
  ): Promise<void>
  maybeWakeLeadForEventAsync(
    workspaceId: string,
    eventDetails: string,
    taskId?: string,
    milestoneKey?: string
  ): void
  maybeWakeLeadOnEmptyExecutableBacklogAsync(
    workspaceId: string,
    completed: TaskRecord,
    transitionTo?: TaskStatus,
    label?: string
  ): Promise<void>
  maybeAutoContinueActorAsync(input: {
    workspaceId: string
    actorAgentId: string
    fromStatus: TaskStatus
    toStatus: TaskStatus
    taskId: string
    title: string
  }): Promise<void>
  alertIntegrityViolation(input: {
    workspaceId: string
    taskId: string
    title?: string
    reason: string
    actorAgentId?: string
    detail?: string
  }): Promise<void>
  alertWorkflowViolation(input: WorkflowViolationInput): void
  alertWorkflowViolationAsync(input: WorkflowViolationInput): Promise<void>
  taskGraphDeps(): TaskGraphDeps
  tasksServiceDeps(): TasksServiceDeps
}

function coreTaskActorInput(input: unknown): unknown {
  const principal = currentCorePrincipal()
  if (!principal) return input
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CoreAuthError('scope_denied')
  const value = input as Record<string, unknown>
  assertCoreTaskControlMetadata(value.metadata)
  if (value.releaseId !== undefined) throw new CoreAuthError('policy_denied')
  const metadata = value.metadata as Record<string, unknown> | undefined
  if (value.listId !== undefined && value.listId !== `${principal.actor.namespace}::workspace-${principal.actor.workspaceId}` ||
    metadata?.workspaceId !== undefined && metadata.workspaceId !== principal.actor.workspaceId ||
    metadata?.namespace !== undefined && metadata.namespace !== principal.actor.namespace) throw new CoreAuthError('scope_denied')
  if (value.actorAgentId !== undefined && value.actorAgentId !== principal.actor.agentId ||
    value.actorAgent !== undefined && value.actorAgent !== principal.actor.family) throw new CoreAuthError('scope_denied')
  if (value.actorAgentId === principal.actor.agentId && value.actorAgent === principal.actor.family) return input
  return { ...value, actorAgentId: principal.actor.agentId, actorAgent: principal.actor.family }
}

function coreTaskDependencies(deps: TasksCrudDeps): TasksCrudDeps {
  const principal = currentCorePrincipal()
  if (!principal) return deps
  // Binding is authority, not request data. Assert it before the first read.
  if (deps.options.namespace !== principal.actor.namespace ||
    deps.options.verifiedActorAgentId !== principal.actor.agentId ||
    deps.options.verifiedOperator === true ||
    deps.options.mcpSessionId !== principal.transportId) throw new CoreAuthError('policy_denied')
  const taskView = (task: TaskRecord | null): TaskRecord | null => {
    if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
    if (task && (task.listId !== `${principal.actor.namespace}::workspace-${principal.actor.workspaceId}` ||
      task.metadata?.workspaceId !== undefined && task.metadata.workspaceId !== principal.actor.workspaceId ||
      task.metadata?.namespace !== undefined && task.metadata.namespace !== principal.actor.namespace)) throw new CoreAuthError('scope_denied')
    return task
  }
  return overlayDependencies(coreTaskWakeDependencies(coreTaskAgentDependencies(deps, deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS)), {
    getTaskById: id => taskView(deps.getTaskById(id)),
    getTaskByIdAsync: async id => taskView(await deps.getTaskByIdAsync(id))
  })
}

interface PrMetadata {
  url: string
  provider: string
  org?: string
  repo?: string
  prNumber?: string
  base?: string
  head?: string
}

function parsePrUrl(url: string): PrMetadata {
  const normalized = url.toLowerCase()
  if (normalized.includes('github.com')) {
    const match = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/)
    return {
      url,
      provider: 'github',
      org: match?.[1],
      repo: match?.[2],
      prNumber: match?.[3]
    }
  }
  if (normalized.includes('bitbucket.org')) {
    const match = url.match(/bitbucket\.org\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)/)
    return {
      url,
      provider: 'bitbucket',
      org: match?.[1],
      repo: match?.[2],
      prNumber: match?.[3]
    }
  }
  // Generic fallback
  return { url, provider: 'other' }
}

function isActiveTaskClaimTransition(
  currentStatus: TaskStatus,
  nextStatus: TaskStatus
): boolean {
  return currentStatus !== nextStatus && isActiveTaskStatus(nextStatus)
}

// The hard backstop for the release gate: the scheduler may never dispatch policy-blocked work,
// and this refuses the claim transition even when a caller writes it directly. It decides on the
// release's stored execution mode and the task's own opt-in, never on lifecycle state.
function assertReleaseEligibleForNewClaim(
  current: TaskRecord,
  nextStatus: TaskStatus,
  policy: releases.ReleaseClaimPolicyRow,
  actor: AgentInstanceRecord | null,
  releaseGateOverride: boolean | undefined
): boolean {
  if (current.status !== 'ready' || nextStatus !== 'in_progress') return false
  if (!current.releaseId) return false
  const decision = releases.evaluateReleaseDispatchPolicy({
    executionMode: policy.executionMode,
    taskReleaseExecution: current.releaseExecution ?? null
  })
  if (decision.eligible) return false
  const mayOverride = releaseGateOverride === true && Boolean(actor?.roles.some((role) => role === 'lead'))
  if (mayOverride) return true
  throw new releases.ReleaseError(
    'RELEASE_NOT_ACTIVE',
    `Task ${current.id} cannot start: ${decision.detail}`,
    {
      taskId: current.id,
      releaseId: current.releaseId,
      releaseState: policy.state,
      executionMode: policy.executionMode,
      releaseExecution: current.releaseExecution ?? releases.DEFAULT_TASK_RELEASE_EXECUTION,
      reasonCode: decision.reasonCode
    }
  )
}

// A task created with a top-level workspaceId lands in that workspace's list but used to carry no
// metadata.workspaceId, and the role-ready scheduler reads only the metadata: it returned before
// candidate selection, so an unassigned ready task sat idle until a lead patched it by hand (task
// a36c7bdd). The list id already encodes the scope, so derive it rather than asking every caller to
// repeat itself. A metadata id that disagrees with the list is rejected earlier, so deriving here
// can never widen or move the scope. A list naming a workspace with no row derives nothing: that
// scope resolves nowhere, and downstream workspace lookups would fail the task write.
export function ensureWorkspaceScopeMetadata(
  metadata: Record<string, unknown> | undefined,
  listId: string,
  workspaceExists: (workspaceId: string) => boolean
): Record<string, unknown> | undefined {
  if (metadata && typeof metadata.workspaceId === 'string' && metadata.workspaceId) return metadata
  const workspaceId = workspaceIdFromTaskListId(listId)
  if (!workspaceId || !workspaceExists(workspaceId)) return metadata
  return { ...(metadata || {}), workspaceId }
}

// The async preflight authorizes floor overrides and protected policy downgrades. Its one-use
// handoff carries the verified authority into the SQLite write and audit event; callers cannot
// acquire authorization through input fields or retain it by reusing an input object.
const capabilityFloorAuthorizedInputs = new WeakMap<object, { floorAuthority?: string }>()

function assertCapabilityFloorOverrideNotSelfGranted(metadata: Record<string, unknown> | undefined, operation: string): void {
  if (metadata && Object.prototype.hasOwnProperty.call(metadata, 'capabilityFloorOverride')) {
    throw new Error(`capabilityFloorOverride cannot be set by ${operation}; the workspace lead or an operator adds it with task_update on a verified MCP session.`)
  }
}

type SourceSodEventRow = {
  eventType: string
  actorAgentId: string | null
  fromStatus: string | null
  toStatus: string | null
}

type SourceSodDependentRow = {
  id: string
  status: TaskStatus
  metadataJson: string | null
}

type SourceSodPostgresDependentRow = SourceSodDependentRow & { version: string }

// Each source costs a task read and an event scan on every write that refreshes the snapshot.
const MAX_SOURCE_TASK_IDS = 32

function readSourceTaskIds(metadata: Record<string, unknown> | undefined): string[] | null {
  if (!metadata || metadata.sourceTaskIds === undefined) return null
  if (!Array.isArray(metadata.sourceTaskIds) || metadata.sourceTaskIds.length === 0) {
    throw new Error('metadata.sourceTaskIds must be a non-empty array of task ids')
  }
  if (metadata.sourceTaskIds.length > MAX_SOURCE_TASK_IDS) {
    throw new Error(`metadata.sourceTaskIds may list at most ${MAX_SOURCE_TASK_IDS} source tasks`)
  }
  const ids = metadata.sourceTaskIds.map((value) => {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error('metadata.sourceTaskIds must contain only non-empty task ids')
    }
    return value.trim()
  })
  if (new Set(ids).size !== ids.length) {
    throw new Error('metadata.sourceTaskIds must not contain duplicate task ids')
  }
  return ids
}

function actorsFromSourceMetadata(metadata: Record<string, unknown> | undefined): SourceSodActors {
  const routing = metadata?.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown>
    : {}
  const prior = (key: 'sodActors' | 'sourceSodActors'): SourceSodActors => {
    const raw = metadata?.[key] && typeof metadata[key] === 'object' && !Array.isArray(metadata[key])
      ? metadata[key] as Record<string, unknown>
      : {}
    return {
      implementers: normalizeStringArray(raw.implementers),
      reviewers: normalizeStringArray(raw.reviewers)
    }
  }
  return mergeSourceSodActors(
    {
      implementers: [
        metadata?.lastImplementerAgentId,
        metadata?.implementerAgentId,
        metadata?.implementationAssignedAgentId,
        routing.lastImplementerAgentId,
        routing.implementerAgentId,
        routing.implementationAssignedAgentId
      ].map(readStringValue).filter((id): id is string => !!id),
      reviewers: [
        metadata?.lastReviewerAgentId,
        metadata?.reviewerAgentId,
        metadata?.reviewAssignedAgentId,
        routing.lastReviewerAgentId,
        routing.reviewerAgentId,
        routing.reviewAssignedAgentId
      ].map(readStringValue).filter((id): id is string => !!id)
    },
    prior('sodActors'),
    prior('sourceSodActors')
  )
}

function actorsFromSourceEventRows(rows: SourceSodEventRow[]): SourceSodActors {
  const implementers = new Set<string>()
  const reviewers = new Set<string>()
  for (const row of rows) {
    if (!row.actorAgentId) continue
    if (row.eventType === 'review_finding_opened') {
      reviewers.add(row.actorAgentId)
      continue
    }
    if (
      (row.toStatus === 'in_progress' && ['ready', 'changes_required', 'qa_failed'].includes(row.fromStatus || '')) ||
      (row.fromStatus === 'in_progress' && row.toStatus === 'ready_for_review')
    ) implementers.add(row.actorAgentId)
    if (
      (row.fromStatus === 'ready_for_review' && row.toStatus === 'review_in_progress') ||
      (row.fromStatus === 'review_in_progress' && ['changes_required', 'ready_for_qa'].includes(row.toStatus || ''))
    ) reviewers.add(row.actorAgentId)
  }
  return { implementers: [...implementers].sort(), reviewers: [...reviewers].sort() }
}

function readSourceEventActorsSync(deps: TasksCrudDeps, taskId: string): SourceSodActors {
  const rows = deps.getAdapter().requireSqlite().prepare(`
    SELECT event_type AS eventType, actor_agent_id AS actorAgentId,
      json_extract(payload_json, '$.status.from') AS fromStatus,
      json_extract(payload_json, '$.status.to') AS toStatus
    FROM task_events
    WHERE task_id = ? AND actor_agent_id IS NOT NULL
      AND event_type IN ('task_updated', 'review_finding_opened')
  `).all(taskId) as SourceSodEventRow[]
  return actorsFromSourceEventRows(rows)
}

async function readSourceEventActorsAsync(deps: TasksCrudDeps, taskId: string): Promise<SourceSodActors> {
  if (deps.getAdapter().engine === 'sqlite') return readSourceEventActorsSync(deps, taskId)
  const result = await deps.getAdapter().requirePostgres().query(`
    SELECT event_type AS "eventType", actor_agent_id AS "actorAgentId",
      (payload_json::jsonb -> 'status' ->> 'from') AS "fromStatus",
      (payload_json::jsonb -> 'status' ->> 'to') AS "toStatus"
    FROM task_events
    WHERE task_id = $1 AND actor_agent_id IS NOT NULL
      AND event_type IN ('task_updated', 'review_finding_opened')
  `, [taskId])
  return actorsFromSourceEventRows(result.rows as SourceSodEventRow[])
}

function withSourceTaskSodActorsSync(
  deps: TasksCrudDeps,
  metadata: Record<string, unknown> | undefined,
  taskId: string,
  listId: string
): Record<string, unknown> | undefined {
  const sourceTaskIds = readSourceTaskIds(metadata)
  if (!sourceTaskIds) return metadata
  const actorSets: SourceSodActors[] = []
  for (const sourceTaskId of sourceTaskIds) {
    if (sourceTaskId === taskId) throw new Error(`metadata.sourceTaskIds cannot reference task itself: ${taskId}`)
    const source = deps.getTaskById(sourceTaskId)
    if (!source) throw new Error(`Source task not found: ${sourceTaskId}`)
    if (source.listId !== listId) throw new Error(`Source task ${sourceTaskId} must be in the same task list as integration task ${taskId}`)
    actorSets.push(actorsFromSourceMetadata(source.metadata), readSourceEventActorsSync(deps, sourceTaskId))
  }
  return { ...(metadata || {}), sourceTaskIds, sourceSodActors: mergeSourceSodActors(...actorSets) }
}

async function withSourceTaskSodActorsAsync(
  deps: TasksCrudDeps,
  metadata: Record<string, unknown> | undefined,
  taskId: string,
  listId: string
): Promise<Record<string, unknown> | undefined> {
  if (deps.getAdapter().engine === 'sqlite') return withSourceTaskSodActorsSync(deps, metadata, taskId, listId)
  const sourceTaskIds = readSourceTaskIds(metadata)
  if (!sourceTaskIds) return metadata
  const actorSets: SourceSodActors[] = []
  for (const sourceTaskId of sourceTaskIds) {
    if (sourceTaskId === taskId) throw new Error(`metadata.sourceTaskIds cannot reference task itself: ${taskId}`)
    const source = await deps.getTaskByIdAsync(sourceTaskId)
    if (!source) throw new Error(`Source task not found: ${sourceTaskId}`)
    if (source.listId !== listId) throw new Error(`Source task ${sourceTaskId} must be in the same task list as integration task ${taskId}`)
    actorSets.push(actorsFromSourceMetadata(source.metadata), await readSourceEventActorsAsync(deps, sourceTaskId))
  }
  return { ...(metadata || {}), sourceTaskIds, sourceSodActors: mergeSourceSodActors(...actorSets) }
}

function parseSourceSodDependentMetadata(row: SourceSodDependentRow): Record<string, unknown> | undefined {
  if (!row.metadataJson) return undefined
  try {
    const parsed = JSON.parse(row.metadataJson)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function sourceSodMetadataChanged(
  current: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined
): boolean {
  return JSON.stringify(current ?? null) !== JSON.stringify(next ?? null)
}

function clearNewlyExcludedReadyStagePins(
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus
): Record<string, unknown> | undefined {
  if (!metadata || (status !== 'ready_for_review' && status !== 'ready_for_qa')) return metadata
  const sourceActors = readSourceSodActors(metadata)
  const excluded = new Set([...sourceActors.implementers, ...sourceActors.reviewers])
  if (excluded.size === 0) return metadata

  const next = { ...metadata }
  const routing = next.routing && typeof next.routing === 'object' && !Array.isArray(next.routing)
    ? { ...(next.routing as Record<string, unknown>) }
    : {}
  let changed = false
  const clearPin = (
    target: Record<string, unknown>,
    idKey: string,
    displayNameKey: string
  ): void => {
    const id = readStringValue(target[idKey])
    if (!id || !excluded.has(id)) return
    delete target[idKey]
    delete target[displayNameKey]
    changed = true
  }

  clearPin(next, 'assignedAgentId', 'assignedDisplayName')
  clearPin(routing, 'assignedAgentId', 'assignedDisplayName')
  if (status === 'ready_for_review') {
    clearPin(next, 'reviewAssignedAgentId', 'reviewAssignedDisplayName')
    clearPin(routing, 'reviewAssignedAgentId', 'reviewAssignedDisplayName')
    clearPin(routing, 'preferredReviewerAgentId', 'preferredReviewerDisplayName')
  } else {
    clearPin(next, 'qaAssignedAgentId', 'qaAssignedDisplayName')
    clearPin(routing, 'qaAssignedAgentId', 'qaAssignedDisplayName')
    clearPin(routing, 'preferredQaAgentId', 'preferredQaDisplayName')
  }
  for (const key of ['assignedClaim', 'wakeSubmission']) {
    const value = next[key]
    const agentId = value && typeof value === 'object' && !Array.isArray(value)
      ? readStringValue((value as Record<string, unknown>).agentId)
      : undefined
    if (agentId && excluded.has(agentId)) {
      delete next[key]
      changed = true
    }
  }
  if (!changed) return metadata
  next.routing = routing
  return next
}

export function refreshDependentIntegrationSourceActorsSync(
  deps: TasksCrudDeps,
  sourceTaskId: string,
  listId: string,
  now: string,
  actorAgentId?: string
): TaskRecord[] {
  const rows = deps.getAdapter().requireSqlite().prepare(`
    SELECT id, status, metadata_json AS metadataJson
    FROM tasks
    WHERE list_id = ? AND id <> ? AND metadata_json IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM json_each(tasks.metadata_json, '$.sourceTaskIds')
        WHERE value = ?
      )
  `).all(listId, sourceTaskId, sourceTaskId) as SourceSodDependentRow[]
  const changedIds: string[] = []
  for (const row of rows) {
    const metadata = parseSourceSodDependentMetadata(row)
    if (!metadata) continue
    const nextMetadata = clearNewlyExcludedReadyStagePins(
      withSourceTaskSodActorsSync(deps, metadata, row.id, listId),
      row.status
    )
    if (!sourceSodMetadataChanged(metadata, nextMetadata)) continue
    const written = deps.getAdapter().requireSqlite().prepare(
      "UPDATE tasks SET metadata_json = ?, updated_at = ? WHERE id = ? AND status = ? AND metadata_json IS ?"
    ).run(JSON.stringify(nextMetadata), now, row.id, row.status, row.metadataJson)
    if (written.changes !== 1) throw new TaskUpdateConflictError(row.id)
    changedIds.push(row.id)
  }
  if (changedIds.length === 0) return []
  const workspaceId = workspaceIdFromTaskListId(listId)
  deps.invalidateCaches(workspaceId)
  const changed = changedIds
    .map((id) => deps.getTaskById(id))
    .filter((task): task is TaskRecord => Boolean(task))
  for (const dependent of changed) {
    deps.writeTaskFileMirrorsForTask(dependent)
    void deps.maybeWakeRoleReadyAgentForTaskAsync(dependent, 'task_updated')
    deps.publishLiveEvent('task.updated', workspaceId, {
      taskId: dependent.id,
      title: dependent.title,
      status: dependent.status,
      changes: { metadata: { sourceSodActorsRefreshedFrom: sourceTaskId } },
      actorAgentId: actorAgentId || null
    })
  }
  return changed
}

export async function refreshDependentIntegrationSourceActorsAsync(
  deps: TasksCrudDeps,
  sourceTaskId: string,
  listId: string,
  now: string,
  actorAgentId?: string
): Promise<TaskRecord[]> {
  if (deps.getAdapter().engine === 'sqlite') {
    return refreshDependentIntegrationSourceActorsSync(deps, sourceTaskId, listId, now, actorAgentId)
  }
  const pool = deps.getAdapter().requirePostgres()
  const result = await pool.query(`
    SELECT id, status, metadata_json AS "metadataJson", xmin::text AS version
    FROM tasks
    WHERE list_id = $1 AND id <> $2 AND metadata_json IS NOT NULL
      AND (metadata_json::jsonb -> 'sourceTaskIds') ? $2
  `, [listId, sourceTaskId])
  const changedIds: string[] = []
  for (const row of result.rows as SourceSodPostgresDependentRow[]) {
    let current = row
    for (let attempt = 0; attempt < 5; attempt++) {
      const metadata = parseSourceSodDependentMetadata(current)
      if (!metadata || !readSourceTaskIds(metadata)?.includes(sourceTaskId)) break
      const nextMetadata = clearNewlyExcludedReadyStagePins(
        await withSourceTaskSodActorsAsync(deps, metadata, current.id, listId),
        current.status
      )
      if (!sourceSodMetadataChanged(metadata, nextMetadata)) break
      const updateResult = await pool.query(
        'UPDATE tasks SET metadata_json = $1, updated_at = $2 WHERE id = $3 AND xmin = $4::xid',
        [JSON.stringify(nextMetadata), attempt === 0 ? now : new Date().toISOString(), current.id, current.version]
      )
      if (updateResult.rowCount === 1) {
        changedIds.push(current.id)
        break
      }
      if (attempt === 4) throw new TaskUpdateConflictError(current.id)
      const refreshed = await pool.query(
        'SELECT id, status, metadata_json AS "metadataJson", xmin::text AS version FROM tasks WHERE id = $1 AND list_id = $2',
        [current.id, listId]
      )
      if (refreshed.rowCount !== 1) break
      current = refreshed.rows[0] as SourceSodPostgresDependentRow
    }
  }
  if (changedIds.length === 0) return []
  const workspaceId = workspaceIdFromTaskListId(listId)
  deps.invalidateCaches(workspaceId)
  const changed = await Promise.all(changedIds.map((id) => deps.getTaskByIdAsync(id)))
  const dependents = changed.filter((task): task is TaskRecord => Boolean(task))
  for (const dependent of dependents) {
    await deps.writeTaskFileMirrorsForTaskAsync(dependent)
    await deps.maybeWakeRoleReadyAgentForTaskAsync(dependent, 'task_updated')
    deps.publishLiveEvent('task.updated', workspaceId, {
      taskId: dependent.id,
      title: dependent.title,
      status: dependent.status,
      changes: { metadata: { sourceSodActorsRefreshedFrom: sourceTaskId } },
      actorAgentId: actorAgentId || null
    })
  }
  return dependents
}

export function createTask(deps: TasksCrudDeps, input: unknown): TaskRecord {
  const parsed = TaskCreateInputSchema.parse(input)
  assertCapabilityFloorOverrideNotSelfGranted(parsed.metadata, 'task_create')
  assertSodSourceFallbackNotSeededOnCreate(parsed.metadata)
  assertSodExceptionNotSeededOnCreate(parsed.metadata)
  const metadata = canonicalizeTaskAssignmentMetadata(
    withNamespace(parsed.metadata, deps.options.namespace),
    parsed.metadata
  )

  // Ensure list target consistency if workspaceId is supplied.
  const metaWsId = metadata && typeof metadata.workspaceId === 'string' ? metadata.workspaceId : undefined
  if (metaWsId) {
    const expectedListId = `${deps.options.namespace}::workspace-${metaWsId}`
    if (parsed.listId !== expectedListId) {
      throw new Error(
        `Task list mismatch: task metadata has workspaceId ${metaWsId}, but target listId is ${parsed.listId}. ` +
        `Workspace tasks must land in ${expectedListId}.`
      )
    }
  }
  const id = parsed.id || randomUUID()
  let scopedMetadata = withSourceTaskSodActorsSync(
    deps,
    ensureWorkspaceScopeMetadata(metadata, parsed.listId, (workspaceId) => Boolean(deps.getWorkspaceById(workspaceId))),
    id,
    parsed.listId
  )

  const nextStatus = parsed.status || 'draft'
  if (nextStatus !== 'draft' && nextStatus !== 'ready') {
    throw new Error(`Invalid initial task status: ${nextStatus}. New tasks must start as 'draft' or 'ready'.`)
  }

  // The guards below bail out when the metadata has no workspaceId, so they must see the scoped
  // object too: otherwise the exact input this fix exists for -- a top-level workspaceId with an
  // assignedAgentId -- is persisted with a real scope while agent existence, workspace membership,
  // reachability and the MCP actor check are all skipped (finding 11821541).
  deps.validateTaskAssignment(scopedMetadata, nextStatus)
  assertDeliveryKeyWrites({
    taskId: parsed.id || 'new-task', explicitMetadata: scopedMetadata, currentMetadata: undefined,
    actor: toDeliveryActor(parsed.actorAgentId ? deps.getAgentInstanceById(parsed.actorAgentId) : null), actorlessIsOperator: !parsed.actorAgentId
  })
  deps.validateTaskExecutionActor(scopedMetadata, nextStatus, parsed.id || 'new-task', parsed.actorAgentId)
  validateExecutionHint(metadata)
  const now = new Date().toISOString()
  const existingList = deps.getTaskList(parsed.listId)
  if (existingList) {
    const existingNamespace = namespaceFromMetadata(existingList.metadata, deps.options.namespace)
    if (existingNamespace !== deps.options.namespace) {
      throw new Error(`Task list namespace mismatch: ${parsed.listId}`)
    }
  }

  // Ensure list exists so a task can be created from a resolved list id.
  deps.db
    .prepare(
      `
      INSERT INTO task_lists (
        id, title, agent, project_path, created_at, updated_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        updated_at = excluded.updated_at
      `
    )
    .run(
      parsed.listId,
      parsed.listId,
      parsed.ownerAgent || parsed.actorAgent || null,
      null,
      now,
      now,
      JSON.stringify({ namespace: deps.options.namespace })
    )

  deps.ensureTaskExecutabilityForStatus(scopedMetadata, parsed.status || 'draft', id)

  const releaseId = resolveCreateReleaseIdSync(deps, id, scopedMetadata, parsed.releaseId)
  scopedMetadata = validateScopeSync(deps, id, scopedMetadata, releaseId, parsed.releaseId, nextStatus === 'ready')
  const metadataPartition = partitionTaskMetadata(scopedMetadata, now)
  const persistedMetadata = scopedMetadata ? metadataPartition.state : scopedMetadata

  deps.db
    .prepare(
      `
      INSERT INTO tasks (
        id, list_id, title, description, status, priority, complexity, owner_agent,
        tags, created_at, updated_at, metadata_json, release_id, release_execution
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
    )
    .run(
      id,
      parsed.listId,
      parsed.title,
      parsed.description || null,
      parsed.status || 'draft',
      parsed.priority ?? DEFAULT_TASK_PRIORITY,
      parsed.complexity ?? 1,
      parsed.ownerAgent || null,
      parsed.tags && parsed.tags.length ? parsed.tags.join(',') : null,
      now,
      now,
      persistedMetadata ? JSON.stringify(persistedMetadata) : null,
      releaseId,
      parsed.releaseExecution ?? null
    )

  deps.syncSummaryWorkflowStateFromTask(id, persistedMetadata)

  const actorInstance = parsed.actorAgentId ? deps.getAgentInstanceById(parsed.actorAgentId) : null

  deps.insertTaskEvent(parsed.listId, id, 'task_created', actorInstance?.displayName || parsed.actorAgent, {
    title: parsed.title,
    status: parsed.status || 'draft',
    priority: parsed.priority ?? DEFAULT_TASK_PRIORITY,
    complexity: parsed.complexity ?? 1
  }, parsed.actorAgentId)

  if (metadataPartition.archivedKeys.length > 0) {
    deps.insertTaskEvent(
      parsed.listId,
      id,
      TASK_METADATA_HISTORY_EVENT,
      actorInstance?.displayName || parsed.actorAgent,
      { at: now, statusTo: parsed.status || 'draft', fields: metadataPartition.history },
      parsed.actorAgentId
    )
  }

  const assignedAgentId = readStringValue(scopedMetadata?.assignedAgentId)
  if (assignedAgentId) {
    deps.maybeEmitTaskAssignmentInstruction({
      workspaceId: scopedMetadata?.workspaceId as string || 'default',
      taskId: id,
      title: parsed.title,
      assignedAgentId,
      actorAgent: parsed.actorAgent || 'human',
      requiredRoles: (scopedMetadata?.requiredRoles as string[]) || []
    })
  }

  const out = deps.getTaskById(id)
  if (!out) {
    throw new Error(`Unable to load task: ${id}`)
  }
  deps.writeTaskFileMirrorsForTask(out)
  if (assignedAgentId) {
    void deps.maybeWakeAssignedAgentForTaskAsync(out, 'task_created')
  }
  void deps.maybeWakeRoleReadyAgentForTaskAsync(out, 'task_created')
  const workspaceId = readStringValue(out.metadata?.workspaceId)
  if (workspaceId) {
    deps.invalidateCaches(workspaceId)
  }
  deps.publishLiveEvent('task.created', workspaceId, {
    taskId: out.id,
    title: out.title,
    status: out.status,
    priority: out.priority,
    actorAgentId: parsed.actorAgentId || null
  })
  deps.logEvent({
    action: 'write',
    entity: 'task',
    entityId: id,
    actorAgent: parsed.actorAgent || parsed.ownerAgent,
    metadata: { listId: parsed.listId, title: parsed.title, status: parsed.status || 'draft' }
  })
  return out
}

export async function createTaskAsync(deps: TasksCrudDeps, input: unknown): Promise<TaskRecord> {
  if (deps.getAdapter().engine === 'sqlite') {
    return createTask(deps, input)
  }
  const parsed = TaskCreateInputSchema.parse(input)
  assertCapabilityFloorOverrideNotSelfGranted(parsed.metadata, 'task_create')
  assertSodSourceFallbackNotSeededOnCreate(parsed.metadata)
  assertSodExceptionNotSeededOnCreate(parsed.metadata)
  const metadata = canonicalizeTaskAssignmentMetadata(
    withNamespace(parsed.metadata, deps.options.namespace),
    parsed.metadata
  )

  const metaWsId = metadata && typeof metadata.workspaceId === 'string' ? metadata.workspaceId : undefined
  if (metaWsId) {
    const expectedListId = `${deps.options.namespace}::workspace-${metaWsId}`
    if (parsed.listId !== expectedListId) {
      throw new Error(
        `Task list mismatch: task metadata has workspaceId ${metaWsId}, but target listId is ${parsed.listId}. ` +
        `Workspace tasks must land in ${expectedListId}.`
      )
    }
  }
  const id = parsed.id || randomUUID()
  const derivedWorkspaceId = metaWsId ? undefined : workspaceIdFromTaskListId(parsed.listId)
  const derivedWorkspaceExists = derivedWorkspaceId ? Boolean(await deps.getWorkspaceByIdAsync(derivedWorkspaceId)) : false
  let scopedMetadata = await withSourceTaskSodActorsAsync(
    deps,
    ensureWorkspaceScopeMetadata(metadata, parsed.listId, () => derivedWorkspaceExists),
    id,
    parsed.listId
  )

  const nextStatus = parsed.status || 'draft'
  if (nextStatus !== 'draft' && nextStatus !== 'ready') {
    throw new Error(`Invalid initial task status: ${nextStatus}. New tasks must start as 'draft' or 'ready'.`)
  }

  // Same reasoning as the sqlite branch above (finding 11821541).
  await deps.validateTaskAssignmentAsync(scopedMetadata, nextStatus)
  assertDeliveryKeyWrites({
    taskId: parsed.id || 'new-task', explicitMetadata: scopedMetadata, currentMetadata: undefined,
    actor: toDeliveryActor(parsed.actorAgentId ? await deps.getAgentInstanceByIdAsync(parsed.actorAgentId) : null), actorlessIsOperator: !parsed.actorAgentId
  })
  await deps.validateTaskExecutionActorAsync(scopedMetadata, nextStatus, parsed.id || 'new-task', parsed.actorAgentId)
  validateExecutionHint(metadata)
  const now = new Date().toISOString()
  const existingList = await deps.getTaskListAsync(parsed.listId)
  if (existingList) {
    const existingNamespace = namespaceFromMetadata(existingList.metadata, deps.options.namespace)
    if (existingNamespace !== deps.options.namespace) {
      throw new Error(`Task list namespace mismatch: ${parsed.listId}`)
    }
  }

  const pool = deps.getAdapter().requirePostgres()
  await pool.query(
    `
    INSERT INTO task_lists (
      id, title, agent, project_path, created_at, updated_at, metadata_json
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT(id) DO UPDATE SET
      updated_at = excluded.updated_at
    `,
    [
      parsed.listId,
      parsed.listId,
      parsed.ownerAgent || parsed.actorAgent || null,
      null,
      now,
      now,
      JSON.stringify({ namespace: deps.options.namespace })
    ]
  )

  deps.ensureTaskExecutabilityForStatus(scopedMetadata, parsed.status || 'draft', id)

  const releaseId = await resolveCreateReleaseIdAsync(deps, pool, id, scopedMetadata, parsed.releaseId)
  scopedMetadata = await validateScopeAsync(deps, pool, id, scopedMetadata, releaseId, parsed.releaseId, nextStatus === 'ready')
  const metadataPartition = partitionTaskMetadata(scopedMetadata, now)
  const persistedMetadata = scopedMetadata ? metadataPartition.state : scopedMetadata

  await pool.query(
    `
    INSERT INTO tasks (
      id, list_id, title, description, status, priority, complexity, owner_agent,
      tags, created_at, updated_at, metadata_json, release_id, release_execution
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
    `,
    [
      id,
      parsed.listId,
      parsed.title,
      parsed.description || null,
      parsed.status || 'draft',
      parsed.priority ?? DEFAULT_TASK_PRIORITY,
      parsed.complexity ?? 1,
      parsed.ownerAgent || null,
      parsed.tags && parsed.tags.length ? parsed.tags.join(',') : null,
      now,
      now,
      persistedMetadata ? JSON.stringify(persistedMetadata) : null,
      releaseId,
      parsed.releaseExecution ?? null
      ]
      )

      await deps.syncSummaryWorkflowStateFromTaskAsync(id, persistedMetadata)

      const actorInstance = parsed.actorAgentId ? await deps.getAgentInstanceByIdAsync(parsed.actorAgentId) : null

      await deps.insertTaskEventAsync(parsed.listId, id, 'task_created', actorInstance?.displayName || parsed.actorAgent, {
      title: parsed.title,
      status: parsed.status || 'draft',
      priority: parsed.priority ?? DEFAULT_TASK_PRIORITY,
      complexity: parsed.complexity ?? 1
      }, parsed.actorAgentId)

  if (metadataPartition.archivedKeys.length > 0) {
    await deps.insertTaskEventAsync(
      parsed.listId,
      id,
      TASK_METADATA_HISTORY_EVENT,
      actorInstance?.displayName || parsed.actorAgent,
      { at: now, statusTo: parsed.status || 'draft', fields: metadataPartition.history },
      parsed.actorAgentId
    )
  }

  const assignedAgentId = readStringValue(scopedMetadata?.assignedAgentId)
  if (assignedAgentId) {
    await deps.maybeEmitTaskAssignmentInstructionAsync({
      workspaceId: scopedMetadata?.workspaceId as string || 'default',
      taskId: id,
      title: parsed.title,
      assignedAgentId,
      actorAgent: parsed.actorAgent || 'human',
      requiredRoles: (scopedMetadata?.requiredRoles as string[]) || []
    })
  }

  const out = await deps.getTaskByIdAsync(id)
  if (!out) {
    throw new Error(`Unable to load task: ${id}`)
  }
  await deps.writeTaskFileMirrorsForTaskAsync(out)
  if (assignedAgentId) {
    await deps.maybeWakeAssignedAgentForTaskAsync(out, 'task_created')
  }
  await deps.maybeWakeRoleReadyAgentForTaskAsync(out, 'task_created')
  const workspaceId = readStringValue(out.metadata?.workspaceId)
  if (workspaceId) {
    deps.invalidateCaches(workspaceId)
  }
  deps.publishLiveEvent('task.created', workspaceId, {
    taskId: out.id,
    title: out.title,
    status: out.status,
    priority: out.priority,
    actorAgentId: parsed.actorAgentId || null
  })
  deps.logEvent({
    action: 'write',
    entity: 'task',
    entityId: id,
    actorAgent: parsed.actorAgent || parsed.ownerAgent,
    metadata: { listId: parsed.listId, title: parsed.title, status: parsed.status || 'draft' }
  })
  return out
}

export async function startPrReviewAsync(deps: TasksCrudDeps, input: unknown): Promise<{ summaryTask: TaskRecord; reviewTasks: TaskRecord[] }> {
  const parsed = PrReviewStartInputSchema.parse(input)
  const pr = parsePrUrl(parsed.prUrl)

  const workspaceId = parsed.workspaceId
  const listId = `${deps.options.namespace}::workspace-${workspaceId}`
  const reviewerCount = parsed.reviewerCount ?? 2

  const baseBranch = parsed.baseBranch ?? pr.base
  const headBranch = parsed.headBranch ?? pr.head
  const commitRange = parsed.commitRange
  const mergeBase = parsed.mergeBase
  const relatedTickets = parsed.relatedTickets

  const summaryTitle = `PR review: ${pr.repo || pr.provider} ${pr.prNumber || ''}`.trim()
  const descriptionLines = [
    `Review PR ${pr.url}.`,
    `Provider: ${pr.provider}`,
    `Base: ${baseBranch || 'unknown'}`,
    `Head: ${headBranch || 'unknown'}`
  ]
  if (commitRange) descriptionLines.push(`Commit range: ${commitRange}`)
  if (mergeBase) descriptionLines.push(`Merge base: ${mergeBase}`)
  if (relatedTickets && relatedTickets.length > 0) {
    descriptionLines.push(`Related tickets: ${relatedTickets.join(', ')}`)
  }
  descriptionLines.push('Goal: produce structured Codorq findings and a consolidated PR review recommendation.')
  const summaryDescription = descriptionLines.join('\n')

  const summaryTask = await createTaskAsync(deps, {
    listId,
    title: summaryTitle,
    description: summaryDescription,
    status: 'ready',
    priority: 1,
    complexity: 1,
    actorAgentId: parsed.actorAgentId,
    metadata: {
      workspaceId,
      kind: 'pr_review',
      prUrl: pr.url,
      prProvider: pr.provider,
      prOrg: pr.org,
      prRepo: pr.repo,
      prNumber: pr.prNumber,
      prBaseBranch: baseBranch,
      prHeadBranch: headBranch,
      prCommitRange: commitRange,
      prMergeBase: mergeBase,
      prRelatedTickets: relatedTickets,
      workflow: 'review',
      phase: 'review',
      reviewStatus: 'in_progress',
      executionReady: true,
      requiredRoles: ['reviewer'],
      acceptanceCriteria: [
        'PR metadata captured in task metadata.',
        `${reviewerCount} independent scoped review tasks created.`,
        'Findings recorded through structured Codorq review findings.',
        'Final consolidated recommendation recorded on the summary task.'
      ],
      testPlan: [
        'Verify each child review task has findings or an explicit pass verdict.',
        'Verify final synthesis covers blockers, non-blockers, test gaps, and residual risk.'
      ]
    }
  })

  // 3. Create Review Tasks
  const reviewTasks: TaskRecord[] = []

  // Reviewer A: Correctness
  const taskA = await createTaskAsync(deps, {
    listId,
    title: `[Review A] Correctness and runtime: ${summaryTitle}`,
    description: `Review business logic, backend behavior, and data model changes in ${pr.url}.`,
    status: 'ready',
    priority: 1,
    complexity: 1,
    actorAgentId: parsed.actorAgentId,
    metadata: {
      workspaceId,
      kind: 'pr_review',
      summaryTaskId: summaryTask.id,
      requiredRoles: ['reviewer'],
      acceptanceCriteria: [
        'Business logic correctness verified.',
        'Backend/runtime behavior reviewed.',
        'Data model and migration risk assessed.',
        'Concurrency and lifecycle issues checked.',
        'Tests for correctness verified.'
      ],
      testPlan: [
        'Read changed files in scope.',
        'Verify logic against AC.',
        'Create structured findings for all issues.'
      ]
    }
  })
  reviewTasks.push(taskA)

  if (reviewerCount > 1) {
    // Reviewer B: Integration
    const taskB = await createTaskAsync(deps, {
      listId,
      title: `[Review B] Integration and maintainability: ${summaryTitle}`,
      description: `Review API contracts, UI, documentation, and maintainability in ${pr.url}.`,
      status: 'ready',
      priority: 1,
      complexity: 1,

      actorAgentId: parsed.actorAgentId,
      metadata: {
        workspaceId,
        kind: 'pr_review',
        summaryTaskId: summaryTask.id,
        requiredRoles: ['reviewer'],
        acceptanceCriteria: [
          'API contracts and integration verified.',
          'Frontend or operator UI behavior reviewed.',
          'Documentation and configuration updated/accurate.',
          'Readability and maintainability standards met.',
          'Missing edge-case coverage identified.'
        ],
        testPlan: [
          'Read changed files in scope.',
          'Verify integration and docs.',
          'Create structured findings for all issues.'
        ]
      }
    })
    reviewTasks.push(taskB)
  }

  if (reviewerCount > 2) {
    // Reviewer C: Security and edge-case risk
    const taskC = await createTaskAsync(deps, {
      listId,
      title: `[Review C] Security and edge-case risk: ${summaryTitle}`,
      description: `Review security boundaries, authorization, and edge-case risks in ${pr.url}.`,
      status: 'ready',
      priority: 1,
      complexity: 1,
      actorAgentId: parsed.actorAgentId,
      metadata: {
        workspaceId,
        kind: 'pr_review',
        summaryTaskId: summaryTask.id,
        requiredRoles: ['reviewer'],
        acceptanceCriteria: [
          'Security and authorization boundaries verified.',
          'Failure modes and edge-case inputs checked.',
          'Hold, quota, and separation-of-duties invariants assessed.'
        ],
        testPlan: [
          'Read changed files in scope.',
          'Verify security and edge-case behavior.',
          'Create structured findings for all issues.'
        ]
      }
    })
    reviewTasks.push(taskC)
  }

  return { summaryTask, reviewTasks }
}

export function normalizeAssignmentRecoveryRequest(deps: TasksCrudDeps, value: unknown): { replacementAgentId?: string; reason?: string } | null {
  if (value === undefined || value === false) return null
  if (value === true) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.enabled === false) return null
  return {
    replacementAgentId: readStringValue(record.replacementAgentId),
    reason: readStringValue(record.reason)
  }
}

export function resolveTaskWorkspaceId(deps: TasksCrudDeps, task: TaskRecord, metadata: Record<string, unknown>): string | undefined {
  const fromMetadata = readStringValue(metadata.workspaceId)
  if (fromMetadata) return fromMetadata
  const prefix = `${deps.options.namespace}::workspace-`
  if (task.listId.startsWith(prefix)) {
    return readStringValue(task.listId.slice(prefix.length))
  }
  return undefined
}

export function assertAssignmentRecoveryActor(deps: TasksCrudDeps, actorAgentId: string | undefined, workspaceId: string | undefined): void {
  if (!actorAgentId) {
    throw new Error('assignmentRecovery requires an authenticated lead actor')
  }
  const actor = deps.getAgentInstanceById(actorAgentId)
  if (!actor || (workspaceId && actor.workspaceId !== workspaceId)) {
    throw new Error(`assignmentRecovery actor is not registered in workspace: ${actorAgentId}`)
  }
  if (!actor.isLead && !roleSatisfies('lead', actor.roles)) {
    throw new Error(`assignmentRecovery requires an authenticated lead actor: ${actorAgentId}`)
  }
}

export async function assertAssignmentRecoveryActorAsync(deps: TasksCrudDeps, actorAgentId: string | undefined, workspaceId: string | undefined): Promise<void> {
  if (!actorAgentId) {
    throw new Error('assignmentRecovery requires an authenticated lead actor')
  }
  const actor = await deps.getAgentInstanceByIdAsync(actorAgentId)
  if (!actor || (workspaceId && actor.workspaceId !== workspaceId)) {
    throw new Error(`assignmentRecovery actor is not registered in workspace: ${actorAgentId}`)
  }
  if (!actor.isLead && !roleSatisfies('lead', actor.roles)) {
    throw new Error(`assignmentRecovery requires an authenticated lead actor: ${actorAgentId}`)
  }
}

export function isAgentRecoverableFromAssignmentSync(
  deps: TasksCrudDeps,
  workspaceId: string,
  task: TaskRecord,
  agentId: string
): { recoverable: boolean; reason: string } {
  const agent = deps.getAgentInstanceById(agentId)
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  if (!agent) return { recoverable: true, reason: 'assigned_agent_missing' }
  if (!workspaceBriefs.agentRetainsQueuePin(agent, ttlMs)) {
    return { recoverable: true, reason: `assigned_agent_${agent.status || 'not_live'}` }
  }

  const workspace = deps.getWorkspaceById(workspaceId)
  if (!workspace) return { recoverable: true, reason: 'workspace_missing' }
  const bindings = deps.listTerminalBindingsSync(workspaceId)
  const binding = bindings.find((entry) => entry.agentId === agentId && entry.status === 'live')
  const activeAgents = deps.listActiveAgentInstances(workspaceId)
  const liveRuntimeSession = agent.sessionId ? deps.getRuntimeSessionById(agent.sessionId) || undefined : undefined
  const diagnostic = getAgentDispatchDiagnostics(
    agent,
    binding,
    workspace,
    deps.getActiveChannelStateFiles(),
    bindings,
    activeAgents,
    undefined,
    ttlMs,
    [task],
    liveRuntimeSession
  )
  if (diagnostic.reason) return { recoverable: true, reason: diagnostic.reason }
  return { recoverable: false, reason: 'assigned_agent_dispatchable' }
}

export async function isAgentRecoverableFromAssignmentAsync(
  deps: TasksCrudDeps,
  workspaceId: string,
  task: TaskRecord,
  agentId: string
): Promise<{ recoverable: boolean; reason: string }> {
  if (deps.getAdapter().engine === 'sqlite') {
    return isAgentRecoverableFromAssignmentSync(deps, workspaceId, task, agentId)
  }
  const agent = await deps.getAgentInstanceByIdAsync(agentId)
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  if (!agent) return { recoverable: true, reason: 'assigned_agent_missing' }
  if (!workspaceBriefs.agentRetainsQueuePin(agent, ttlMs)) {
    return { recoverable: true, reason: `assigned_agent_${agent.status || 'not_live'}` }
  }

  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  if (!workspace) return { recoverable: true, reason: 'workspace_missing' }
  const bindings = await deps.listTerminalBindings(workspaceId)
  const binding = bindings.find((entry) => entry.agentId === agentId && entry.status === 'live')
  const activeAgents = await deps.listActiveAgentInstancesAsync(workspaceId)
  const liveRuntimeSession = agent.sessionId ? await deps.getRuntimeSessionByIdAsync(agent.sessionId) || undefined : undefined
  const diagnostic = getAgentDispatchDiagnostics(
    agent,
    binding,
    workspace,
    deps.getActiveChannelStateFiles(),
    bindings,
    activeAgents,
    undefined,
    ttlMs,
    [task],
    liveRuntimeSession
  )
  if (diagnostic.reason) return { recoverable: true, reason: diagnostic.reason }
  return { recoverable: false, reason: 'assigned_agent_dispatchable' }
}

export function assertRecoveryReplacementAgent(
  replacement: AgentInstanceRecord | null,
  replacementAgentId: string,
  workspaceId: string | undefined,
  metadata: Record<string, unknown>
): asserts replacement is AgentInstanceRecord {
  if (!replacement || replacement.workspaceId !== workspaceId || replacement.status !== 'active') {
    throw new Error(`assignmentRecovery replacement is not an active agent in workspace: ${replacementAgentId}`)
  }
  if (replacement.metadata?.paused === true) throw new Error(`assignmentRecovery replacement is paused: ${replacementAgentId}`)
  const requiredRoles = normalizeAgentRoles(metadata.requiredRoles)
  if (requiredRoles.length > 0 && !agentSatisfiesRequiredRoles(replacement.roles, requiredRoles)) {
    throw new Error(`assignmentRecovery replacement does not satisfy requiredRoles: ${replacementAgentId}`)
  }
}

export function applyActiveAssignmentRecovery(deps: TasksCrudDeps, input: {
  current: TaskRecord
  actorAgentId?: string
  actorAgent?: string
  recovery: { replacementAgentId?: string; reason?: string }
}): TaskRecord {
  const { current, actorAgentId, actorAgent, recovery } = input
  if (!isRecoverableAssignmentStatus(current.status)) {
    throw new Error(`assignmentRecovery is not valid for this task status: ${current.status}. Recoverable statuses are the active ones plus blocked, qa_failed and changes_required; ready_* queue states carry no claim to recover.`)
  }
  const metadata = { ...(current.metadata || {}) }
  const workspaceId = resolveTaskWorkspaceId(deps, current, metadata)
  if (!workspaceId) throw new Error(`assignmentRecovery cannot resolve a workspace for task ${current.id} (listId ${current.listId})`)
  assertAssignmentRecoveryActor(deps, actorAgentId, workspaceId)

  const assignedAgentId = readStringValue(metadata.assignedAgentId)
  if (!assignedAgentId) throw new Error(`assignmentRecovery requires an active assignedAgentId: ${current.id}`)
  const recoverable = isAgentRecoverableFromAssignmentSync(deps, workspaceId, current, assignedAgentId)
  const replacementAgentId = recovery.replacementAgentId
  const wrongOwnerReassignment = !recoverable.recoverable && Boolean(replacementAgentId)
  if (!recoverable.recoverable && !wrongOwnerReassignment) {
    throw new Error(`assignmentRecovery refused: assigned agent is still dispatchable (${assignedAgentId})`)
  }
  if (wrongOwnerReassignment && !recovery.reason) {
    throw new Error('assignmentRecovery wrong-owner reassignment requires explicit reason')
  }

  const replacement = replacementAgentId ? deps.getAgentInstanceById(replacementAgentId) : null
  if (replacementAgentId) {
    assertRecoveryReplacementAgent(replacement, replacementAgentId, workspaceId, metadata)
  }

  const now = new Date().toISOString()
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? { ...(metadata.routing as Record<string, unknown>) }
    : {}
  const recoveryKind = wrongOwnerReassignment ? 'wrong_agent_claim_collision' : 'stale_assignment'
  routing.previousAssignedAgentId = assignedAgentId
  routing.assignmentRecoveryReason = recovery.reason || recoverable.reason
  routing.assignmentRecoveryKind = recoveryKind

  let nextStatus = current.status
  if (replacement) {
    metadata.assignedAgentId = replacement.id
    routing.assignedAgentId = replacement.id
    // The displayName must move with the id. Recovery wrote only the id, so the receipt named the
    // replacement's id beside the REPLACED agent's displayName (task 02850587). The stage resolver
    // cannot always repair it either: a status whose branch does not touch assignment — `blocked`
    // being the common one — leaves the stale snapshot in place.
    const replacementDisplayName = readStringValue(replacement.displayName)
    if (replacementDisplayName) {
      metadata.assignedDisplayName = replacementDisplayName
      routing.assignedDisplayName = replacementDisplayName
    } else {
      delete metadata.assignedDisplayName
      delete routing.assignedDisplayName
    }
    metadata.assignmentRecoveredTo = replacement.id
  } else {
    delete metadata.assignedAgentId
    delete routing.assignedAgentId
    delete metadata.assignedDisplayName
    delete routing.assignedDisplayName
    delete metadata.assignmentRecoveredTo
    nextStatus = remapStatusAfterAssignmentRecovery(current.status, false)
  }
  // blockedReason is a property of the work, not of who is assigned to it: assignment recovery
  // must not erase why a task is blocked (task 92962d60). It survives here regardless of
  // whether a replacement was found.
  metadata.assignmentRecoveredAt = now
  metadata.assignmentRecoveredFrom = assignedAgentId
  metadata.assignmentRecoveryReason = recovery.reason || recoverable.reason
  metadata.assignmentRecoveryKind = recoveryKind
  metadata.assignmentRecoveryMode = replacement ? 'reassigned_active' : 'unassigned_to_stage_queue'
  metadata.routing = routing

  const normalizedMetadata = normalizeStatusStageRoutingMetadata(
    metadata,
    current.status,
    nextStatus,
    replacement?.id,
    replacement ? { assignedAgentId: replacement.id } : { assignedAgentId: null },
    replacement?.displayName,
    (agentId) => {
      const agent = deps.getAgentInstanceById(agentId)
      return Boolean(agent && workspaceBriefs.agentRetainsQueuePin(agent, deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS))
    }
  ) || metadata

  deps.ensureTaskExecutabilityForStatus(normalizedMetadata, nextStatus, current.id)
  const namespaced = withNamespace(normalizedMetadata, deps.options.namespace)
  const recoveryWrite = deps.db.prepare(
    `
    UPDATE tasks
    SET status = ?, updated_at = ?, metadata_json = ?, last_mcp_session_id = ?
    WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = ?
    `
  ).run(
    nextStatus,
    now,
    JSON.stringify(namespaced),
    SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY,
    current.id,
    current.status,
    current.updatedAt,
    JSON.stringify(current.metadata || {})
  )
  if (recoveryWrite.changes !== 1) throw new TaskUpdateConflictError(current.id)

  deps.insertTaskEvent(
    current.listId,
    current.id,
    'task_updated',
    actorAgent || 'system',
    {
      status: { from: current.status, to: nextStatus },
      assignmentRecovery: {
        fromAgentId: assignedAgentId,
        toAgentId: replacement?.id || null,
        mode: replacement ? 'reassigned_active' : 'unassigned_to_stage_queue',
        reason: recovery.reason || recoverable.reason,
        kind: recoveryKind
      }
    },
    actorAgentId || 'system'
  )
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('task.updated', workspaceId, {
    taskId: current.id,
    title: current.title,
    status: nextStatus,
    changes: {
      status: { from: current.status, to: nextStatus },
      metadata: { updated: true }
    },
    actorAgentId: actorAgentId || null
  })
  const out = deps.getTaskById(current.id)
  if (!out) throw new Error(`Unable to load task after assignmentRecovery: ${current.id}`)
  return out
}

export async function applyActiveAssignmentRecoveryAsync(deps: TasksCrudDeps, input: {
  current: TaskRecord
  actorAgentId?: string
  actorAgent?: string
  recovery: { replacementAgentId?: string; reason?: string }
}): Promise<TaskRecord> {
  if (deps.getAdapter().engine === 'sqlite') {
    return applyActiveAssignmentRecovery(deps, input)
  }
  const { current, actorAgentId, actorAgent, recovery } = input
  if (!isRecoverableAssignmentStatus(current.status)) {
    throw new Error(`assignmentRecovery is not valid for this task status: ${current.status}. Recoverable statuses are the active ones plus blocked, qa_failed and changes_required; ready_* queue states carry no claim to recover.`)
  }
  const metadata = { ...(current.metadata || {}) }
  const workspaceId = resolveTaskWorkspaceId(deps, current, metadata)
  if (!workspaceId) throw new Error(`assignmentRecovery cannot resolve a workspace for task ${current.id} (listId ${current.listId})`)
  await assertAssignmentRecoveryActorAsync(deps, actorAgentId, workspaceId)

  const assignedAgentId = readStringValue(metadata.assignedAgentId)
  if (!assignedAgentId) throw new Error(`assignmentRecovery requires an active assignedAgentId: ${current.id}`)
  const recoverable = await isAgentRecoverableFromAssignmentAsync(deps, workspaceId, current, assignedAgentId)
  const replacementAgentId = recovery.replacementAgentId
  const wrongOwnerReassignment = !recoverable.recoverable && Boolean(replacementAgentId)
  if (!recoverable.recoverable && !wrongOwnerReassignment) {
    throw new Error(`assignmentRecovery refused: assigned agent is still dispatchable (${assignedAgentId})`)
  }
  if (wrongOwnerReassignment && !recovery.reason) {
    throw new Error('assignmentRecovery wrong-owner reassignment requires explicit reason')
  }

  const replacement = replacementAgentId ? await deps.getAgentInstanceByIdAsync(replacementAgentId) : null
  if (replacementAgentId) {
    assertRecoveryReplacementAgent(replacement, replacementAgentId, workspaceId, metadata)
  }

  const now = new Date().toISOString()
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? { ...(metadata.routing as Record<string, unknown>) }
    : {}
  const recoveryKind = wrongOwnerReassignment ? 'wrong_agent_claim_collision' : 'stale_assignment'
  routing.previousAssignedAgentId = assignedAgentId
  routing.assignmentRecoveryReason = recovery.reason || recoverable.reason
  routing.assignmentRecoveryKind = recoveryKind

  let nextStatus = current.status
  if (replacement) {
    metadata.assignedAgentId = replacement.id
    routing.assignedAgentId = replacement.id
    // The displayName must move with the id. Recovery wrote only the id, so the receipt named the
    // replacement's id beside the REPLACED agent's displayName (task 02850587). The stage resolver
    // cannot always repair it either: a status whose branch does not touch assignment — `blocked`
    // being the common one — leaves the stale snapshot in place.
    const replacementDisplayName = readStringValue(replacement.displayName)
    if (replacementDisplayName) {
      metadata.assignedDisplayName = replacementDisplayName
      routing.assignedDisplayName = replacementDisplayName
    } else {
      delete metadata.assignedDisplayName
      delete routing.assignedDisplayName
    }
    metadata.assignmentRecoveredTo = replacement.id
  } else {
    delete metadata.assignedAgentId
    delete routing.assignedAgentId
    delete metadata.assignedDisplayName
    delete routing.assignedDisplayName
    delete metadata.assignmentRecoveredTo
    nextStatus = remapStatusAfterAssignmentRecovery(current.status, false)
  }
  // blockedReason is a property of the work, not of who is assigned to it: assignment recovery
  // must not erase why a task is blocked (task 92962d60). It survives here regardless of
  // whether a replacement was found.
  metadata.assignmentRecoveredAt = now
  metadata.assignmentRecoveredFrom = assignedAgentId
  metadata.assignmentRecoveryReason = recovery.reason || recoverable.reason
  metadata.assignmentRecoveryKind = recoveryKind
  metadata.assignmentRecoveryMode = replacement ? 'reassigned_active' : 'unassigned_to_stage_queue'
  metadata.routing = routing

  const normalizedMetadata = normalizeStatusStageRoutingMetadata(
    metadata,
    current.status,
    nextStatus,
    replacement?.id,
    replacement ? { assignedAgentId: replacement.id } : { assignedAgentId: null },
    replacement?.displayName,
    (agentId) => Boolean(replacement && replacement.id === agentId)
  ) || metadata

  deps.ensureTaskExecutabilityForStatus(normalizedMetadata, nextStatus, current.id)
  const namespaced = withNamespace(normalizedMetadata, deps.options.namespace)
  const pool = deps.getAdapter().requirePostgres()
  const recoveryWrite = await pool.query(
    `
    UPDATE tasks
    SET status = $1, updated_at = $2, metadata_json = $3, last_mcp_session_id = $4
    WHERE id = $5 AND xmin = $6::xid
    `,
    [
      nextStatus,
      now,
      JSON.stringify(namespaced),
      SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY,
      current.id,
      tasksService.getPostgresTaskVersion(current)
    ]
  )
  if (recoveryWrite.rowCount !== 1) throw new TaskUpdateConflictError(current.id)

  await deps.insertTaskEventAsync(
    current.listId,
    current.id,
    'task_updated',
    actorAgent || 'system',
    {
      status: { from: current.status, to: nextStatus },
      assignmentRecovery: {
        fromAgentId: assignedAgentId,
        toAgentId: replacement?.id || null,
        mode: replacement ? 'reassigned_active' : 'unassigned_to_stage_queue',
        reason: recovery.reason || recoverable.reason,
        kind: recoveryKind
      }
    },
    actorAgentId || 'system'
  )
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('task.updated', workspaceId, {
    taskId: current.id,
    title: current.title,
    status: nextStatus,
    changes: {
      status: { from: current.status, to: nextStatus },
      metadata: { updated: true }
    },
    actorAgentId: actorAgentId || null
  })
  const out = await deps.getTaskByIdAsync(current.id)
  if (!out) throw new Error(`Unable to load task after assignmentRecovery: ${current.id}`)
  return out
}

export function shouldClearActorSessionWatchdogAfterTaskTransition(
  deps: TasksCrudDeps,
  current: TaskRecord,
  nextStatus: TaskStatus,
  nextMetadata: Record<string, unknown> | undefined,
  actorAgentId: string | undefined
): boolean {
  if (!actorAgentId) return false
  if (!isActiveTaskStatus(current.status as TaskStatus)) return false
  if (readStringValue(current.metadata?.assignedAgentId) !== actorAgentId) return false
  const nextAssignedAgentId = readStringValue(nextMetadata?.assignedAgentId)
  return !(isActiveTaskStatus(nextStatus) && nextAssignedAgentId === actorAgentId)
}

export function clearActorSessionWatchdogAfterTaskTransition(
  deps: TasksCrudDeps,
  current: TaskRecord,
  nextStatus: TaskStatus,
  nextMetadata: Record<string, unknown> | undefined,
  actorAgentId: string | undefined
): void {
  if (!shouldClearActorSessionWatchdogAfterTaskTransition(deps, current, nextStatus, nextMetadata, actorAgentId)) return
  const agent = deps.getAgentInstanceById(actorAgentId!)
  const sessionWatchdog = agent?.metadata?.sessionWatchdog
  if (!sessionWatchdog || typeof sessionWatchdog !== 'object' || Array.isArray(sessionWatchdog)) return
  if (readStringValue((sessionWatchdog as Record<string, unknown>).taskId) !== current.id) return
  deps.updateAgentInstance({
    agentId: actorAgentId,
    metadata: { sessionWatchdog: null }
  })
}

export async function clearActorSessionWatchdogAfterTaskTransitionAsync(
  deps: TasksCrudDeps,
  current: TaskRecord,
  nextStatus: TaskStatus,
  nextMetadata: Record<string, unknown> | undefined,
  actorAgentId: string | undefined
): Promise<void> {
  if (!shouldClearActorSessionWatchdogAfterTaskTransition(deps, current, nextStatus, nextMetadata, actorAgentId)) return
  const agent = await deps.getAgentInstanceByIdAsync(actorAgentId!)
  const sessionWatchdog = agent?.metadata?.sessionWatchdog
  if (!sessionWatchdog || typeof sessionWatchdog !== 'object' || Array.isArray(sessionWatchdog)) return
  if (readStringValue((sessionWatchdog as Record<string, unknown>).taskId) !== current.id) return
  await deps.updateAgentInstanceAsync({
    agentId: actorAgentId,
    metadata: { sessionWatchdog: null }
  })
}

export function readyBacklogCheckpointOutcomeNeedsGate(deps: TasksCrudDeps, metadata: Record<string, unknown> | null | undefined): boolean {
  if (!metadata || readStringValue(metadata.kind) !== 'ready_backlog_checkpoint') return false
  const checkpointAction = metadata.checkpointAction
  return Boolean(
    checkpointAction &&
    typeof checkpointAction === 'object' &&
    !Array.isArray(checkpointAction) &&
    (checkpointAction as Record<string, unknown>).outcome === 'ready_backlog_available'
  )
}

export function applyReadyBacklogCheckpointGate(deps: TasksCrudDeps, metadata: Record<string, unknown>, hasExecutableNonLeadWork: boolean): Record<string, unknown> {
  if (hasExecutableNonLeadWork) return metadata
  const checkpointAction = metadata.checkpointAction as Record<string, unknown>
  return {
    ...metadata,
    checkpointAction: {
      ...checkpointAction,
      outcome: 'ready_backlog_still_depleted',
      gatedFrom: 'ready_backlog_available',
      gatedReason: 'no executable non-lead ready work at decision time'
    }
  }
}

// A fresh QA acceptance routes new delivery work, so an available session alone does not
// authorize assigning it to a paused, workspace-disabled or role-incompatible source actor.
function eligibleTestedDeliveryOwner(
  agent: AgentInstanceRecord,
  workspace: WorkspaceRecord | null,
  metadata: Record<string, unknown> | undefined
): boolean {
  if (agent.workspaceId !== readStringValue(metadata?.workspaceId) ||
      agent.metadata?.paused === true || readWorkspaceFamilyPause(workspace, agent.family)) return false
  const routing = metadata?.routing as Record<string, unknown> | undefined
  const roles = normalizeAgentRoles(routing?.implementationRequiredRoles)
  return agent.roles.includes('lead') || agentSatisfiesRequiredRoles(agent.roles, roles.length ? roles : ['dev'])
}

function taskUpdateMetadata(input: {
  metadata?: Record<string, unknown>
  assignedAgentId?: string | null
  external_key?: string | null
}): Record<string, unknown> | undefined {
  if (input.metadata === undefined && input.assignedAgentId === undefined && input.external_key === undefined) {
    return undefined
  }
  return {
    ...(input.metadata || {}),
    ...(input.assignedAgentId !== undefined ? { assignedAgentId: input.assignedAgentId } : {}),
    ...(input.external_key !== undefined ? { external_key: input.external_key } : {})
  }
}

/**
 * The workspace lead's administrative governance decisions on an active task claimed by
 * another agent (e.g. completionPolicy, parentTaskId/summaryTaskId reparenting, workflow state):
 * these writes are administrative, so they neither take over the claim nor edit the work,
 * and every other field still obeys claim ownership.
 */
function isLeadGovernanceWrite(
  parsed: ReturnType<typeof TaskUpdateInputSchema.parse>,
  explicitMetadata: Record<string, unknown> | undefined,
  currentMetadata: Record<string, unknown> | undefined,
  actor: AgentInstanceRecord | null | undefined,
  workspaceLeadAgentId: string | null | undefined,
  taskWorkspaceId: string | undefined
): boolean {
  const otherFields = [parsed.title, parsed.description, parsed.priority, parsed.complexity, parsed.ownerAgent, parsed.tags, parsed.releaseExecution, parsed.releaseGateOverride, parsed.assignedAgentId, parsed.assignmentRecovery, parsed.external_key]
  if (!otherFields.every((value) => value === undefined)) return false
  if (!actor || actor.status !== 'active' || !actor.roles.includes('lead') || workspaceLeadAgentId !== actor.id ||
    !taskWorkspaceId || actor.workspaceId !== taskWorkspaceId) {
    return false
  }
  const keys = Object.keys(explicitMetadata || {})
  const allowedKeys = new Set([
    'completionPolicy',
    'parentTaskId',
    'summaryTaskId',
    'workflow',
    'phase',
    'planStatus',
    'reviewStatus',
    'analysisStatus',
    'executionReady',
    'starterSpec',
    'starterTitle',
    'starterRoster',
    'livingBrief',
    'approvedAt',
    'approvedBy',
    'releasedAt',
    'releasedBy',
    'summaryTask',
    'isSummaryTask'
  ])
  // Supported workflow commands carry the whole task metadata. Unchanged owner/evidence/
  // routing fields are not new governance authority; any actual operational change refuses.
  return keys.some(k => allowedKeys.has(k)) && keys.every(k =>
    allowedKeys.has(k) || isDeepStrictEqual(explicitMetadata?.[k], currentMetadata?.[k]))
}

// Task c37936c0. The current lead moving a task to another parent, with the stage unchanged and no
// other metadata changed, alters neither the work state nor the assignment, so the guards that
// revalidate that unchanged historical state (assignee liveness and roles, a legacy QA round's
// review snapshot) must not refuse it. Any other change keeps every guard.
function isLeadHierarchyOnlyWrite(
  parsed: ReturnType<typeof TaskUpdateInputSchema.parse>,
  explicitMetadata: Record<string, unknown> | undefined,
  currentMetadata: Record<string, unknown> | undefined,
  actor: AgentInstanceRecord | null | undefined,
  workspaceLeadAgentId: string | null | undefined,
  taskWorkspaceId: string | undefined,
  currentStatus: TaskStatus,
  nextStatus: TaskStatus
): boolean {
  if (currentStatus !== nextStatus || !explicitMetadata) return false
  if (!isLeadGovernanceWrite(parsed, explicitMetadata, currentMetadata, actor, workspaceLeadAgentId, taskWorkspaceId)) return false
  const changed = Object.keys(explicitMetadata).filter((k) => !isDeepStrictEqual(explicitMetadata[k], currentMetadata?.[k]))
  return changed.length > 0 && changed.every((k) => k === 'parentTaskId' || k === 'summaryTaskId')
}

// The assignment a hierarchy-only write keeps: a legacy routing-only assignee is promoted by
// canonicalizeTaskAssignmentMetadata on every write (task 0e0916d4), which is not a reassignment.
function assignmentUnchanged(currentMetadata: Record<string, unknown> | undefined, nextMetadata: Record<string, unknown> | undefined): boolean {
  const routing = currentMetadata?.routing && typeof currentMetadata.routing === 'object' ? currentMetadata.routing as Record<string, unknown> : undefined
  const before = readStringValue(currentMetadata?.assignedAgentId) || readStringValue(routing?.assignedAgentId)
  return before === readStringValue(nextMetadata?.assignedAgentId)
}

// Task e6d54449. A legacy row may lack metadata.workspaceId while its list still names exactly one
// workspace of this namespace. Lead governance then resolves the workspace from that list through
// resolveTaskWorkspaceId; recorded metadata always wins, and a list workspace that does not exist
// in this namespace grants nothing.
function governanceWorkspaceIdFor(deps: TasksCrudDeps, current: TaskRecord): string | undefined {
  return resolveTaskWorkspaceId(deps, current, current.metadata ?? {})
}

function listDerivedGovernanceWorkspace(
  deps: TasksCrudDeps,
  workspaceId: string | undefined,
  workspace: WorkspaceRecord | null | undefined
): WorkspaceRecord | null {
  return workspaceId && workspace && workspace.id === workspaceId && workspace.namespace === deps.options.namespace ? workspace : null
}

// Close-time worktree writeback merges its patch over the row's current metadata. The read, the
// optional `applies` check and the write form one atomic step on both engines, so a concurrent
// metadata write between them is never lost or overridden (finding 062f256b).
export async function patchClosedTaskMetadataAsync(
  deps: Pick<TasksCrudDeps, 'getAdapter'>,
  id: string,
  patch: Record<string, unknown>,
  applies?: (current: Record<string, unknown>) => boolean
): Promise<boolean> {
  // Unreadable metadata is never replaced by the patch alone.
  const parse = (json: string | null): Record<string, unknown> | null => {
    try { return record(JSON.parse(json ?? '{}')) } catch { return null }
  }
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    return db.transaction(() => {
      const row = db.prepare('SELECT metadata_json AS metadataJson FROM tasks WHERE id = ?').get(id) as { metadataJson: string | null } | undefined
      if (!row) return false
      const current = parse(row.metadataJson)
      if (!current || (applies && !applies(current))) return false
      db.prepare('UPDATE tasks SET metadata_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...current, ...patch }), new Date().toISOString(), id)
      return true
    }).immediate()
  }
  const pool = adapter.requirePostgres()
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await pool.query('SELECT metadata_json AS "metadataJson", xmin::text AS version FROM tasks WHERE id = $1', [id])
    const row = result.rows[0] as { metadataJson: string | null; version: string } | undefined
    if (!row) return false
    const current = parse(row.metadataJson)
    if (!current || (applies && !applies(current))) return false
    const update = await pool.query(
      'UPDATE tasks SET metadata_json = $1, updated_at = $2 WHERE id = $3 AND xmin = $4::xid',
      [JSON.stringify({ ...current, ...patch }), new Date().toISOString(), id, row.version]
    )
    if (update.rowCount === 1) return true
  }
  throw new TaskUpdateConflictError(id)
}

export function updateTask(deps: TasksCrudDeps, input: unknown): TaskRecord {
  const parsed = TaskUpdateInputSchema.parse(input)
  // Versioned SQLite writes cover the initial read, guards, row and audit side effects in one
  // IMMEDIATE transaction. Legacy callers keep their existing transaction behavior.
  return parsed.expectedVersion === undefined
    ? updateTaskWithinVersionBoundary(deps, input)
    : deps.db.transaction(() => updateTaskWithinVersionBoundary(deps, input)).immediate()
}

function assertExpectedTaskVersion(
  current: TaskRecord,
  parsed: ReturnType<typeof TaskUpdateInputSchema.parse>
): void {
  if (parsed.expectedVersion === undefined) return
  if (parsed.assignmentRecovery) {
    throw new Error('Versioned ordinary updates cannot perform assignment recovery; use the dedicated recovery path.')
  }
  if (current.updatedAt !== parsed.expectedVersion) throw new TaskUpdateConflictError(current.id)
}

function updateTaskWithinVersionBoundary(deps: TasksCrudDeps, input: unknown): TaskRecord {
  const parsed = TaskUpdateInputSchema.parse(input)
  // Consume the async preflight permission; retaining the input object cannot authorize a later write.
  const authorization = input && typeof input === 'object' ? capabilityFloorAuthorizedInputs.get(input) : undefined
  if (input && typeof input === 'object') capabilityFloorAuthorizedInputs.delete(input)
  const authorized = Boolean(authorization)
  if (!authorized) {
    assertCapabilityFloorOverrideNotSelfGranted(taskUpdateMetadata(parsed), 'a task update without a verified writer')
  }
  const current = deps.getTaskById(parsed.id)
  if (!current) {
    throw new Error(`Task not found: ${parsed.id}`)
  }
  // Capture before reading findings. A concurrent finding mutation advances this
  // token in its task transaction, making a later stale task write fail closed.
  const findingGenerationRow = deps.db.prepare('SELECT CAST(finding_generation AS TEXT) AS generation FROM tasks WHERE id = ?')
    .get(current.id) as { generation: string } | undefined
  if (!findingGenerationRow) throw new TaskUpdateConflictError(current.id)
  const observedMetadata = JSON.stringify(current.metadata || {})
  assertExpectedTaskVersion(current, parsed)
  if (!authorization?.floorAuthority && weakensProtectedCapabilityFloor(current, parsed)) {
    throw new Error(`Weakening the capability floor of task ${current.id} requires a verified workspace lead or operator; use the authorized async update path.`)
  }
  const assignmentRecovery = normalizeAssignmentRecoveryRequest(deps, parsed.assignmentRecovery)
  if (assignmentRecovery) {
    return applyActiveAssignmentRecovery(deps, {
      current,
      actorAgentId: parsed.actorAgentId,
      actorAgent: parsed.actorAgent,
      recovery: assignmentRecovery
    })
  }
  const taskId = current.id

  const nextTitle = parsed.title ?? current.title
  const nextDescription = parsed.description ?? current.description ?? null
  // A write that does not name a status is not a routing decision. Synthesising
  // `requestedStatus = current.status` used to make a metadata-only write on a `ready`
  // task indistinguishable from an operator explicitly resetting it to `ready`, so the
  // drift repair below re-routed it into review/QA as a side effect of an unrelated write
  // -- and the `isDriftRepaired` escape hatch then waved the illegal transition past the
  // validator. Stage re-routing is now reachable only from an explicit
  // status request; leftover markers are reported by detectStatusStageDrift instead.
  const statusExplicitlyRequested = parsed.status !== undefined
  const requestedStatus = parsed.status ?? current.status
  let nextStatus = statusExplicitlyRequested
    ? repairStatusStageDrift(current.status, requestedStatus, current.metadata)
    : current.status
  const findingWorkspaceId = readStringValue(current.metadata?.workspaceId) || workspaceIdFromTaskListId(current.listId)
  if (findingWorkspaceId && nextStatus !== current.status && ['ready_for_qa', 'qa_in_progress', 'tested', 'done'].includes(nextStatus)) {
    assertNoBlockingFindings(current, nextStatus, deps.listReviewFindings(findingWorkspaceId, { taskId: current.id, status: 'open', scope: 'raw' }))
  }
  const nextPriority = parsed.priority ?? current.priority
  const nextComplexity = parsed.complexity ?? current.complexity
  const nextOwnerAgent = parsed.ownerAgent ?? current.ownerAgent ?? null
  const nextTags = parsed.tags ? (parsed.tags.length ? parsed.tags.join(',') : null) : (current.tags ? current.tags.join(',') : null)
  const nextReleaseExecution = parsed.releaseExecution === undefined ? (current.releaseExecution ?? null) : parsed.releaseExecution
  const now = new Date().toISOString()
  const explicitMetadata = taskUpdateMetadata(parsed)
  if (!authorized && sodExceptionRequestedAgentId(explicitMetadata)) throw new Error('SoD exception grants require the async task_update path with assignment capability preflight.')
  let nextMetadata =
    explicitMetadata === undefined
      ? current.metadata
      : withNamespace(mergeMetadata(current.metadata, explicitMetadata), deps.options.namespace)
  // Actor updates are real activity even when they share a millisecond with a
  // scheduler CAS version. Never carry that writer's bookkeeping marker forward.
  if (nextMetadata?.schedulerActivity !== undefined) {
    nextMetadata = { ...nextMetadata }
    delete nextMetadata.schedulerActivity
  }
  nextMetadata = canonicalizeTaskAssignmentMetadata(nextMetadata, explicitMetadata)
  nextMetadata = preserveActiveQaClaimMetadata(current.metadata, nextMetadata, current.status, nextStatus)
  nextMetadata = withExecutionClaimAssignment(nextMetadata, current.status, nextStatus, parsed.actorAgentId, now)
  nextMetadata = withSourceTaskSodActorsSync(deps, nextMetadata, taskId, current.listId)
  if (nextMetadata) {
    const currentAssigned = readStringValue(current.metadata?.assignedAgentId)
    const nextAssigned = readStringValue(nextMetadata.assignedAgentId)
    if (nextStatus !== current.status || nextAssigned !== currentAssigned) {
      delete nextMetadata.wakeBackoff
    }
    nextMetadata = withFindingVerificationHandoff(current, nextMetadata, nextStatus, parsed.actorAgentId, now, findingGenerationRow.generation)
  }
  const actorInstance = parsed.actorAgentId ? deps.getAgentInstanceById(parsed.actorAgentId) : null
  const releaseGateOverrideUsed = assertReleaseEligibleForNewClaim(
    current,
    nextStatus,
    current.releaseId
      ? releases.readReleaseClaimPolicySync(deps.getAdapter().requireSqlite(), current.releaseId)
      : { state: null, executionMode: null },
    actorInstance,
    parsed.releaseGateOverride
  )
  const actorIsImplementationWorker = Boolean(actorInstance?.roles.some((role) =>
    role === 'dev' ||
    role === 'maintenance_dev' ||
    role === 'backend_dev' ||
    role === 'frontend_dev' ||
    role === 'docs_dev'
  ))
  const exceptionWriter = deps.options.verifiedActorAgentId ? deps.getAgentInstanceById(deps.options.verifiedActorAgentId) : null
  const exceptionWorkspaceId = readStringValue(current.metadata?.workspaceId)
  const exceptionWorkspace = exceptionWorkspaceId ? deps.getWorkspaceById(exceptionWorkspaceId) : null
  const governanceWorkspaceId = governanceWorkspaceIdFor(deps, current)
  const governanceWorkspace = governanceWorkspaceId === exceptionWorkspaceId ? exceptionWorkspace :
    listDerivedGovernanceWorkspace(deps, governanceWorkspaceId, governanceWorkspaceId ? deps.getWorkspaceById(governanceWorkspaceId) : null)
  const exceptionAuthority = deps.options.verifiedOperator === true ? 'operator:web' :
    exceptionWriter?.status === 'active' && exceptionWriter.workspaceId === exceptionWorkspaceId &&
    exceptionWriter.roles.includes('lead') && exceptionWorkspace?.leadAgentId === exceptionWriter.id ? exceptionWriter.id : undefined
  nextMetadata = applySodExceptionInput({ current: current.metadata, next: nextMetadata, explicit: explicitMetadata, taskId, authorityId: exceptionAuthority, now, status: current.status, nextStatus })
  nextMetadata = applySodSourceFallbackInput({ current: current.metadata, next: nextMetadata, explicit: explicitMetadata, actor: actorInstance, taskId })
  nextMetadata = deps.withSingleAgentSodRelaxationMetadata(nextMetadata, nextStatus, parsed.actorAgentId, actorInstance)
  const isAgentReachableForStageRouting = (agentId: string): boolean => {
    const agent = deps.getAgentInstanceById(agentId)
    if (!agent || (agent.status !== 'active' && agent.status !== 'idle')) return false
    if (nextStatus === 'tested' && !eligibleTestedDeliveryOwner(agent, exceptionWorkspace, nextMetadata)) return false
    const session = agent.sessionId ? deps.getSessionById(agent.sessionId) : null
    const isAlive = session && !isStaleTimestamp(session.updatedAt)
    return !!isAlive
  }
  nextMetadata = normalizeStatusStageRoutingMetadata(
    nextMetadata,
    current.status,
    nextStatus,
    parsed.actorAgentId,
    explicitMetadata,
    actorInstance?.displayName,
    isAgentReachableForStageRouting,
    actorIsImplementationWorker
  )
  nextMetadata = withQaFailureCorrectionMarker(nextMetadata, current.status, nextStatus, parsed.actorAgentId)
  if (
    parsed.actorAgentId &&
    current.status === nextStatus &&
    (nextStatus === 'in_progress' || nextStatus === 'review_in_progress' || nextStatus === 'qa_in_progress')
  ) {
    const currentOwnerId = readStringValue(current.metadata?.assignedAgentId)
    if (currentOwnerId && currentOwnerId !== parsed.actorAgentId && !isLeadGovernanceWrite(parsed, explicitMetadata, current.metadata, actorInstance, governanceWorkspace?.leadAgentId, governanceWorkspaceId)) {
      const owner = deps.getAgentInstanceById(currentOwnerId)
      throw new Error(formatTaskClaimConflictMessage(current, owner?.displayName))
    }
  }
  const activeClaimTransition = isActiveTaskClaimTransition(current.status, nextStatus)
  nextMetadata = withTaskExecutionProvenance(
    nextMetadata,
    {
      actorAgentId: parsed.actorAgentId,
      actorFamily: actorInstance?.family,
      actorModel: readStringValue(actorInstance?.metadata?.model),
      statusFrom: current.status,
      statusTo: nextStatus,
      tokenUsage: parseTokenUsage(explicitMetadata?.tokenUsage)
    },
    now
  )
  // Finishing the work and routing it on is the most conclusive evidence an
  // implementer can produce, so it counts as work evidence too. Without this a
  // single-turn implementation -- claim, implement, hand off, never ping --
  // left no durable per-agent evidence at all, and the
  // no_work_evidence_after_assignment guard read that as "took an assignment
  // and did nothing".
  if (
    current.status === 'in_progress' &&
    (nextStatus === 'in_progress' || nextStatus === 'ready_for_review' || nextStatus === 'ready_for_qa')
  ) {
    nextMetadata = withTaskExecutionEvidence(nextMetadata, 'task_update', now)
  }
  const currentNamespace = namespaceFromMetadata(
    current.metadata,
    deps.options.namespace
  )
  if (currentNamespace !== deps.options.namespace) {
    throw new Error(`Task namespace mismatch: ${taskId}`)
  }
  let deliveryLaneClaim = false
  let sharedRetention: SharedRetainedSourceWrite | undefined
  // Set only after the delivery guards proved a qa_failed -> blocked hold of an unchanged candidate.
  let isQaRecovery = false
  try {
    const deliveryActor = toDeliveryActor(actorInstance)
    assertDeliveryKeyWrites({ taskId, explicitMetadata, currentMetadata: current.metadata, actor: deliveryActor, actorlessIsOperator: deps.options.verifiedOperator === true && !parsed.actorAgentId, allowSourceIntegration: true, currentStatus: current.status, nextStatus })
    const cleanup = assertRetainedCleanupWrite({ taskId, sourceMetadata: current.metadata, nextMetadata, currentStatus: current.status, nextStatus,
      actor: actorInstance, workspace: governanceWorkspace, legacyBaseDir: deps.options.agentWorktree?.baseDir,
      coResidentSources: involvesRetainedCleanup(current.metadata, nextMetadata) ? loadCoResidentSourcesSqlite(deps.db, taskId) : undefined,
      verifiedActorAgentId: deps.options.verifiedActorAgentId })
    if (cleanup) sharedRetention = { taskId, cleanup, sourceMetadata: current.metadata, leadAgentId: actorInstance!.id,
      namespace: deps.options.namespace, legacyBaseDir: deps.options.agentWorktree?.baseDir }
    assertQaAddendumNotHeld(taskId, current.status, nextStatus, current.releaseExecution)
    const deliveryNeeds = deliveryFactNeeds(current.status, nextStatus, nextMetadata)
    const leadHierarchyOnly = isLeadHierarchyOnlyWrite(parsed, explicitMetadata, current.metadata, actorInstance, governanceWorkspace?.leadAgentId, governanceWorkspaceId, current.status, nextStatus)
    const deliveryWrite = applyDeliveryWrite({
      taskId, currentStatus: current.status, nextStatus, currentMetadata: current.metadata, explicitMetadata, nextMetadata, actor: deliveryActor, now, leadHierarchyOnly,
      facts: {
        roundQaResult: deliveryNeeds.roundQa ? roundQaResultSqlite(deps.db, taskId, deliveryNeeds.roundStart) : undefined,
        nonGitResult: deliveryNeeds.nonGitRef ? nonGitResultSqlite(deps.db, deliveryNeeds.nonGitRef) : undefined,
        blockedFromQaFailed: deliveryNeeds.blockedOrigin ? blockedFromQaFailedSqlite(deps.db, taskId) : undefined
      }
    })
    nextMetadata = deliveryWrite.metadata
    deliveryLaneClaim = deliveryWrite.laneClaim
    nextMetadata = applySourceIntegrationWrite({
      taskId, currentStatus: current.status, nextStatus, currentMetadata: current.metadata, explicitMetadata, nextMetadata, actor: deliveryActor, now,
      repoPath: requestsSourceIntegration(explicitMetadata)
        ? deliveryRepoPath(current.metadata, deps.getWorkspaceById(readStringValue(current.metadata?.workspaceId) || ''))
        : undefined
    })
    if (nextStatus === 'tested' && nextMetadata && integrationProgressKey(current.metadata) !== integrationProgressKey(nextMetadata)) {
      nextMetadata = { ...nextMetadata, deliveryProgress: { at: now } }
    }
    isQaRecovery = deliveryWrite.qaRecovery
    if (!(leadHierarchyOnly && assignmentUnchanged(current.metadata, nextMetadata))) deps.validateTaskAssignment(nextMetadata, nextStatus)
    const administrativeExceptionWrite = Boolean(exceptionAuthority && nextStatus === current.status && explicitMetadata?.routing && Object.prototype.hasOwnProperty.call(explicitMetadata.routing, 'sodException'))
    if (!(administrativeExceptionWrite && deps.options.verifiedOperator === true && !parsed.actorAgentId)) deps.validateTaskExecutionActor(nextMetadata, nextStatus, taskId, parsed.actorAgentId, current.status, current.metadata, administrativeExceptionWrite && exceptionAuthority === parsed.actorAgentId)
    nextMetadata = releaseDeliveryState(nextMetadata, current.status, nextStatus)
    validateExecutionHint(nextMetadata)
    if (nextMetadata) {
      nextMetadata = advanceSodSourceFallbackSelection({ metadata: nextMetadata, previousStatus: current.status, nextStatus, actorAgentId: parsed.actorAgentId })
      nextMetadata = retireWakeTracking(current.metadata, nextMetadata, current.status, nextStatus, now)
    }
  } catch (err) {
    const wsId = readStringValue(nextMetadata?.workspaceId)
    if (wsId && parsed.actorAgentId) {
      const actor = deps.getAgentInstanceById(parsed.actorAgentId)
      deps.alertWorkflowViolation({
        workspaceId: wsId,
        taskId,
        title: current.title,
        actorAgentId: parsed.actorAgentId,
        actorDisplayName: actor?.displayName || parsed.actorAgentId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
    throw err
  }
  const isDriftRepaired = statusExplicitlyRequested && requestedStatus === 'ready' && nextStatus !== 'ready'
  const isLeadRecoveryActor = !!(actorInstance && (actorInstance.isLead || roleSatisfies('lead', actorInstance.roles)))
  const isReviewRecovery = isReviewRecoveryTransition(current.status as TaskStatus, nextStatus as TaskStatus, {
    isLeadRecovery: isLeadRecoveryActor,
    hasImplementationHandoffEvidence: hasCompletedImplementationHandoffEvidence(nextMetadata)
  })
  const isSummaryClose = isSummaryCoordinationCloseTransition(current.status as TaskStatus, nextStatus as TaskStatus, {
    isLeadActor: isLeadRecoveryActor,
    isSummaryTask: isSummaryTaskMetadata(nextMetadata)
  })
  if (nextStatus !== current.status && !isDriftRepaired && !isReviewRecovery && !isSummaryClose && !isQaRecovery && !canTransitionTaskStatus(current.status, nextStatus)) {
    throw new Error(getInvalidTaskTransitionMessage(current.status as TaskStatus, nextStatus as TaskStatus))
  }
  deps.ensureTaskExecutabilityForStatus(nextMetadata, nextStatus, taskId)

  const workspaceId = readStringValue(nextMetadata?.workspaceId)
  if (workspaceId && nextStatus === 'in_progress' && current.status !== 'in_progress') {
    const workspace = deps.getWorkspaceById(workspaceId)
    assertWorkspaceAcceptsNewClaim(workspaceId, workspace, actorInstance?.family)
  }

  // Opt-in Jira In Progress synchronization: never gates or rolls back the transition. It only
  // attaches a structured, durable requirement to the metadata when the task carries a Jira
  // reference; the acting agent performs the Jira call with its own tooling.
  if (deps.options.jiraInProgressSyncEnabled && nextStatus === 'in_progress' && current.status !== 'in_progress') {
    nextMetadata = withJiraInProgressSyncRequirement(nextMetadata, {
      now,
      actorAgentId: parsed.actorAgentId
    })
  }

  // An agent reporting the Jira result writes metadata.jiraSync.outcome; normalize it so only the
  // four canonical statuses can be stored, whatever the agent sent. Runs regardless of the flag:
  // an outcome for a requirement written while the flag was on must still record after it is off.
  nextMetadata = withNormalizedJiraSyncOutcome(nextMetadata, { now, actorAgentId: parsed.actorAgentId })

  if (nextStatus === 'ready_for_review' && current.status !== 'ready_for_review' && actorIsImplementationWorker) {
    const gateWorkspace = workspaceId ? deps.getWorkspaceById(workspaceId) : null
    const handoffCheck = validateImplementationHandoffWorktree({
      actorAgentId: parsed.actorAgentId,
      metadata: nextMetadata,
      actorWorktreePath:
        readStringValue(actorInstance?.metadata?.worktreePath) ||
        (deps.options.agentWorktree?.baseDir && workspaceId && parsed.actorAgentId
          ? join(deps.options.agentWorktree.baseDir, workspaceId, parsed.actorAgentId)
          : null),
      sharedMainPath: gateWorkspace?.primaryPath || null,
      tags: nextTags ? nextTags.split(',') : []
    })
    if (!handoffCheck.ok) {
      nextMetadata = {
        ...(nextMetadata || {}),
        worktreeDisciplineWarning: {
          at: now,
          reasons: handoffCheck.reasons,
          message: handoffCheck.message
        }
      }
      if (workspaceId) {
        deps.alertWorkflowViolation({
          workspaceId,
          taskId,
          title: current.title,
          actorAgentId: parsed.actorAgentId || 'unknown',
          actorDisplayName: actorInstance?.displayName || parsed.actorAgentId || 'unknown',
          error: handoffCheck.message,
          headline: `Worktree discipline warning: agent "${actorInstance?.displayName || parsed.actorAgentId}" moved task "${current.title.slice(0, 20)}..." to ready_for_review with unclean worktree evidence`,
          kind: 'worktree_discipline_warning'
        })
      }
    }
  }

  if (deps.options.mcpSessionId && workspaceId) {
    const isStatusChange = nextStatus !== current.status
    const isLegacyTaskWithoutProvenance =
      !current.lastMcpSessionId &&
      current.createdAt === current.updatedAt
    if (isStatusChange && !current.lastMcpSessionId && !isLegacyTaskWithoutProvenance) {
      if (deps.options.channelSocketPath) {
      void deps.alertIntegrityViolation({
        workspaceId,
        taskId,
        title: current.title,
        reason: 'Out-of-band write detected',
        actorAgentId: parsed.actorAgentId,
        detail: `Task status was modified in DB without MCP provenance. Current DB state is missing lastMcpSessionId while performing transition to ${nextStatus}.`
      })
      }
    }
  }

  let nextListId = current.listId
  let listRepairedFrom: string | null = null
  if (workspaceId) {
    const expectedListId = `${deps.options.namespace}::workspace-${workspaceId}`
    if (current.listId !== expectedListId) {
      deps.db
        .prepare(
          `
          INSERT INTO task_lists (
            id, title, agent, project_path, created_at, updated_at, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at
          `
        )
        .run(
          expectedListId,
          expectedListId,
          nextOwnerAgent || null,
          null,
          now,
          now,
          JSON.stringify({ namespace: deps.options.namespace })
        )
      nextListId = expectedListId
      listRepairedFrom = current.listId
    }
  }

  const reparent = planReparentReleaseSync(deps, current, nextMetadata)
  if (nextStatus === 'ready' && (current.status !== 'ready' || releases.hierarchyKeysChanged(current.metadata, nextMetadata)) || explicitMetadata?.releaseIntent !== undefined) {
    nextMetadata = validateScopeSync(deps, taskId, nextMetadata, reparent ? reparent.releaseId : current.releaseId ?? null, undefined, nextStatus === 'ready')
  }
  const metadataPartition = partitionTaskMetadata(nextMetadata, now)
  nextMetadata = nextMetadata ? metadataPartition.state : nextMetadata

  // A transition into done records the lead completion in the same transaction as the row, so no
  // reader sees the done commit without it and a failed record rolls the transition back
  // (finding dac0c330).
  const recordsLeadCompletion = Boolean(workspaceId) && isLeadCompletionTransition(current.status, nextStatus)
  const dependencyGatedClaim = isDependencyGatedClaim(current.status, nextStatus)
  const changes: Record<string, unknown> = {}
  const exceptionUsed = sodExceptionFor(nextMetadata, current.status === 'review_in_progress' && ['ready_for_qa', 'changes_required'].includes(nextStatus) ? current.status : nextStatus, parsed.actorAgentId)
  if (nextStatus !== current.status && exceptionUsed) changes.sodExceptionUsed = exceptionUsed
  if (authorization?.floorAuthority) changes.capabilityFloorAuthorization = { authority: authorization.floorAuthority }
  if (parsed.releaseExecution !== undefined && nextReleaseExecution !== (current.releaseExecution ?? null)) {
    changes.releaseExecution = { from: current.releaseExecution ?? null, to: nextReleaseExecution }
  }
  if (nextTitle !== current.title) {
    changes.title = { from: current.title, to: nextTitle }
  }
  if (nextDescription !== (current.description ?? null)) {
    changes.description = { from: current.description ?? null, to: nextDescription }
  }
  if (nextStatus !== current.status) {
    changes.status = { from: current.status, to: nextStatus }
  }
  if (nextStatus === 'ready_for_review' && nextStatus !== current.status) {
    const evidence = readHandoffEvidence(nextMetadata)
    if (evidence) changes.evidence = evidence
  }
  if (nextPriority !== current.priority) {
    changes.priority = { from: current.priority, to: nextPriority }
  }
  if (nextComplexity !== current.complexity) {
    changes.complexity = { from: current.complexity, to: nextComplexity }
  }
  if (nextOwnerAgent !== (current.ownerAgent ?? null)) {
    changes.ownerAgent = { from: current.ownerAgent ?? null, to: nextOwnerAgent }
  }
  if (parsed.metadata !== undefined) {
    changes.metadata = { updated: true }
    const notes = readStringValue(parsed.metadata.implementationNotes)
    if (notes) {
      changes.implementationNotes = notes
    }
  }
  if (listRepairedFrom) {
    changes.listId = { from: listRepairedFrom, to: nextListId, reason: 'workspace_invariant_repair' }
    deps.options.runtimeLogger?.warn('memory-service', 'task-list-repaired', {
      taskId,
      fromListId: listRepairedFrom,
      toListId: nextListId,
      workspaceId
    })
  }

  const insertUpdateEvent = () => deps.insertTaskEvent(
    nextListId,
    taskId,
    'task_updated',
    actorInstance?.displayName || parsed.actorAgent,
    changes,
    parsed.actorAgentId
  )
  const recordsQaFailure = current.status !== 'qa_failed' && nextStatus === 'qa_failed'
  const addendumResultId = nextStatus === 'tested' && (current.status === 'qa_failed' || isQaRecovery)
    ? readStringValue(record(nextMetadata?.acceptedCandidate)?.qaResultId) : undefined
  const writeTaskRow = () => {
    if (sharedRetention) checkSharedRetentionSqlite(deps.db, sharedRetention)
    if (deliveryLaneClaim) {
      const holders = liveLaneHoldersSqlite(deps.db, nextListId, taskId)
      if (holders.length > 0) throw new Error(laneConflictMessage(taskId, holders))
    }
    if (dependencyGatedClaim) {
      const open = openDependencyIdsSqlite(deps.db, taskId)
      if (open.length > 0) throw dependencyClaimRefusal(taskId, open)
    }
    const result = deps.db
      .prepare(
        `
        UPDATE tasks
        SET
          list_id = ?,
          title = ?,
          description = ?,
          status = ?,
          priority = ?,
          complexity = ?,
          owner_agent = ?,
          tags = ?,
          updated_at = ?,
          metadata_json = ?,
          last_mcp_session_id = ?
        WHERE id = ?
          AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = ?
          AND CAST(finding_generation AS TEXT) = ?
          ${parsed.expectedVersion !== undefined ? 'AND updated_at = ?' : ''}
        `
      )
      .run(
        ...[
          nextListId,
          nextTitle,
          nextDescription,
          nextStatus,
          nextPriority,
          nextComplexity,
          nextOwnerAgent,
          nextTags,
          now,
          nextMetadata ? JSON.stringify(nextMetadata) : null,
          deps.options.mcpSessionId || current.lastMcpSessionId || null,
          taskId,
          current.status, current.updatedAt, observedMetadata, findingGenerationRow.generation,
          ...(parsed.expectedVersion !== undefined ? [parsed.expectedVersion] : [])
        ]
      )
    if (result.changes === 1 && recordsQaFailure) insertUpdateEvent()
    if (result.changes === 1 && addendumResultId &&
        roundQaResultSqlite(deps.db, taskId, 'qa_failed')?.id !== addendumResultId) {
      throw new TaskUpdateConflictError(taskId)
    }
    if (recordsLeadCompletion && result.changes === 1) {
      recordLeadCompletionInTransactionSync(deps.db, workspaceId as string, taskId, now)
    }
    return result
  }
  // A lane claim checks the other holders and writes in one IMMEDIATE transaction, so two
  // processes cannot both read an empty lane and both claim it (finding e55237ac).
  const updateResult = deliveryLaneClaim || dependencyGatedClaim || sharedRetention || recordsQaFailure || addendumResultId
    ? deps.db.transaction(writeTaskRow).immediate()
    : recordsLeadCompletion ? deps.db.transaction(writeTaskRow)() : writeTaskRow()
  if (parsed.expectedVersion !== undefined && updateResult.changes !== 1) throw new TaskUpdateConflictError(taskId)
  if (activeClaimTransition && updateResult.changes !== 1) {
    const latest = deps.getTaskById(taskId) || current
    const ownerId = readStringValue(latest.metadata?.assignedAgentId)
    const owner = ownerId ? deps.getAgentInstanceById(ownerId) : null
    throw new Error(formatTaskClaimConflictMessage(latest, owner?.displayName))
  }
  if (updateResult.changes !== 1) throw new TaskUpdateConflictError(taskId)
  if (reparent) {
    deps.db.prepare(`UPDATE tasks SET release_id = ? WHERE id IN (${reparent.subtreeIds.map(() => '?').join(', ')})`).run(reparent.releaseId, ...reparent.subtreeIds)
  }
  if (parsed.releaseExecution !== undefined) {
    deps.db.prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run(nextReleaseExecution, taskId)
  }

  deps.syncSummaryWorkflowStateFromTask(taskId, nextMetadata)

  if (!recordsQaFailure) insertUpdateEvent()
  if (releaseGateOverrideUsed) {
    deps.insertTaskEvent(
      nextListId,
      taskId,
      'task_release_gate_override',
      actorInstance?.displayName || parsed.actorAgent,
      { at: now, statusFrom: current.status, statusTo: nextStatus, releaseId: current.releaseId },
      parsed.actorAgentId
    )
  }

  if (metadataPartition.archivedKeys.length > 0) {
    deps.insertTaskEvent(
      nextListId,
      taskId,
      TASK_METADATA_HISTORY_EVENT,
      actorInstance?.displayName || parsed.actorAgent,
      { at: now, statusFrom: current.status, statusTo: nextStatus, fields: metadataPartition.history },
      parsed.actorAgentId
    )
  }

  refreshDependentIntegrationSourceActorsSync(
    deps,
    taskId,
    nextListId,
    now,
    parsed.actorAgentId
  )

  warnRoutingAssignmentMisuse(taskId, nextMetadata)
  const prevAssignedId = readStringValue(current.metadata?.assignedAgentId)
  const nextAssignedId = readStringValue(nextMetadata?.assignedAgentId)
  if (nextAssignedId && nextAssignedId !== prevAssignedId) {
    deps.maybeEmitTaskAssignmentInstruction({
      workspaceId: current.metadata?.workspaceId as string || 'default',
      taskId,
      title: nextTitle,
      assignedAgentId: nextAssignedId,
      actorAgent: parsed.actorAgent || 'human',
      requiredRoles: (nextMetadata?.requiredRoles as string[]) || []
    })
  }

  const out = deps.getTaskById(taskId)
  if (!out) {
    throw new Error(`Unable to load task: ${taskId}`)
  }
  deps.writeTaskFileMirrorsForTask(out)
  if (nextAssignedId && nextAssignedId !== prevAssignedId) {
    void deps.maybeWakeAssignedAgentForTaskAsync(out, 'task_updated')
  }
  void deps.maybeWakeRoleReadyAgentForTaskAsync(out, 'task_updated')
  // A newly verified sourceIntegration opens source_integrated edges without a status change.
  if (hasVerifiedSourceIntegration(out.metadata) && !hasVerifiedSourceIntegration(current.metadata)) {
    void deps.maybePromoteUnblockedTasksAsync(out, parsed.actorAgentId)
  }
  if (nextStatus !== current.status && workspaceId) {
    // A QA pass is a delivery milestone the lead must integrate, whether or not other work is still
    // moving, so it always queues one lead wake. The milestone key keeps it pending until a wake is
    // actually delivered and then lets the fingerprint suppress repeats (task 05ac7ef0).
    const qaCompletion = (nextStatus === 'done' || nextStatus === 'tested') && current.status === 'qa_in_progress'
    const activeWorkerRunEnded = isActiveTaskStatus(current.status) && !isActiveTaskStatus(nextStatus)
    const qaStageEntryAt = qaCompletion ? readTaskStageEntryAt(out.metadata, nextStatus) : undefined
    if (nextStatus === 'changes_required' || nextStatus === 'qa_failed' || nextStatus === 'blocked' || qaCompletion ||
        (nextStatus === 'done' && (out.metadata?.workflow as Record<string, unknown>)?.summaryTaskId)) {
      deps.maybeWakeLeadForEventAsync(
        workspaceId,
        qaCompletion
          ? (nextStatus === 'tested'
            ? `Task "${out.title}" passed QA and is tested: integrate it`
            : `Task "${out.title}" passed QA and is done (non-Git completion)`)
          : `Task "${out.title}" transitioned to ${nextStatus}`,
        out.id,
        qaCompletion ? `${out.id}:${nextStatus}${qaStageEntryAt ? `:${qaStageEntryAt}` : ''}` : undefined
      )
    }
    if (nextStatus === 'done') {
      void deps.maybePromoteUnblockedTasksAsync(out, parsed.actorAgentId)
    }
    if (nextStatus === 'done' || nextStatus === 'cancelled') {
      void retireWorktreesOnTaskClose({
        getWorkspaceByIdAsync: (wsId) => deps.getWorkspaceByIdAsync(wsId),
        getTaskByIdAsync: (id) => deps.getTaskByIdAsync(id),
        getTaskGraphAsync: (id) => deps.getTaskGraphAsync(id),
        patchTaskMetadataAsync: (id, patch, applies) => patchClosedTaskMetadataAsync(deps, id, patch, applies)
      }, {
        task: out,
        nextStatus,
        workspaceId,
        actorAgentId: parsed.actorAgentId,
        namespace: deps.options.namespace,
        legacyBaseDir: deps.options.agentWorktree?.baseDir
      }).catch(() => undefined)
    }
    if (qaCompletion || nextStatus === 'qa_failed' || nextStatus === 'changes_required' || activeWorkerRunEnded) {
      void deps.maybeWakeLeadOnEmptyExecutableBacklogAsync(workspaceId, out, qaCompletion ? undefined : nextStatus)
    }
    if (nextStatus === 'ready_for_review' || nextStatus === 'ready_for_qa' || nextStatus === 'changes_required' || nextStatus === 'qa_failed' || nextStatus === 'tested' || nextStatus === 'done') {
      void deps.maybeWakeStageBacklogAfterTransitionAsync(workspaceId, out.listId, out.id)
    }
    if (parsed.actorAgentId) {
      void deps.maybeAutoContinueActorAsync({
        workspaceId,
        actorAgentId: parsed.actorAgentId,
        fromStatus: current.status,
        toStatus: nextStatus,
        taskId: out.id,
        title: out.title
      })
    }
  }
  clearActorSessionWatchdogAfterTaskTransition(deps, current, nextStatus, nextMetadata, parsed.actorAgentId)
  if (workspaceId) {
    deps.invalidateCaches(workspaceId)
  }
  deps.publishLiveEvent('task.updated', workspaceId, {
    taskId: out.id,
    title: out.title,
    status: out.status,
    changes,
    actorAgentId: parsed.actorAgentId || null
  })
  if (nextStatus !== current.status) {
    deps.publishLiveEvent('task.transition', workspaceId, {
      taskId: out.id,
      title: out.title,
      from: current.status,
      to: nextStatus,
      actorAgentId: parsed.actorAgentId || null
    })
  }
  deps.logEvent({
    action: 'write',
    entity: 'task',
    entityId: parsed.id,
    actorAgent: parsed.actorAgent || parsed.ownerAgent,
    metadata: { listId: current.listId, changes }
  })
  return out
}

export async function updateTaskAsync(deps: TasksCrudDeps, input: unknown): Promise<TaskRecord> {
  deps = coreTaskDependencies(deps)
  input = coreTaskActorInput(input)
  let parsed = TaskUpdateInputSchema.parse(input)
  const current = await deps.getTaskByIdAsync(parsed.id)
  if (!current) {
    throw new Error(`Task not found: ${parsed.id}`)
  }
  assertExpectedTaskVersion(current, parsed)
  const assignmentRecovery = normalizeAssignmentRecoveryRequest(deps, parsed.assignmentRecovery)
  if (assignmentRecovery) {
    const workspaceId = resolveTaskWorkspaceId(deps, current, current.metadata || {})
    await assertAssignmentRecoveryActorAsync(deps, parsed.actorAgentId, workspaceId)
    if (assignmentRecovery.replacementAgentId) {
      const replacementId = assignmentRecovery.replacementAgentId
      assertRecoveryReplacementAgent(await deps.getAgentInstanceByIdAsync(replacementId), replacementId, workspaceId, current.metadata || {})
      await deps.assertTaskCapabilityFloorAsync({
        workspaceId, nextWorkspaceId: workspaceId, taskId: current.id, taskTitle: current.title,
        taskComplexity: current.complexity, currentStatus: current.status, nextStatus: current.status,
        actorAgentId: parsed.actorAgentId, actorAgent: parsed.actorAgent,
        currentAssignedAgentId: readStringValue(current.metadata?.assignedAgentId), nextAssignedAgentId: replacementId,
        revalidateAssignedAgent: true,
        nextMetadata: current.metadata, protectedFloorWeakened: false, overrideWritten: false
      })
      if (workspaceId) await deps.assertRecoveryReplacementDispatchableAsync(current, workspaceId, replacementId)
    }
    return applyActiveAssignmentRecoveryAsync(deps, {
      current,
      actorAgentId: parsed.actorAgentId,
      actorAgent: parsed.actorAgent,
      recovery: assignmentRecovery
    })
  }
  const taskId = current.id
  const explicitMetadata = taskUpdateMetadata(parsed)
  const preflightRequestedStatus = parsed.status ?? current.status
  const preflightNextStatus = parsed.status === undefined
    ? current.status
    : repairStatusStageDrift(current.status, preflightRequestedStatus, current.metadata)
  const preflightMetadata =
    explicitMetadata === undefined
      ? current.metadata
      : withNamespace(mergeMetadata(current.metadata, explicitMetadata), deps.options.namespace)
  await deps.assertActiveStageClaimActorDispatchableAsync({
    workspaceId: readStringValue(preflightMetadata?.workspaceId),
    taskId,
    taskTitle: current.title,
    currentStatus: current.status,
    nextStatus: preflightNextStatus,
    actorAgentId: parsed.actorAgentId,
    assignedAgentId: readStringValue(preflightMetadata?.assignedAgentId)
  })
  // Scope comes from the stored task, never from the caller's merged metadata (finding dc10e9fa); a
  // legacy row without metadata.workspaceId is scoped by its workspace list id, as the scheduler does
  // (QA 9ee8acfd). Only an explicit workspaceId in this call can change the next scope.
  const storedWorkspaceId = readStringValue(current.metadata?.workspaceId) || workspaceIdFromTaskListId(current.listId)
  const nextWorkspaceId = explicitMetadata !== undefined && Object.prototype.hasOwnProperty.call(explicitMetadata, 'workspaceId')
    ? readStringValue(explicitMetadata.workspaceId)
    : storedWorkspaceId
  const floorAuthority = await deps.assertTaskCapabilityFloorAsync({
    workspaceId: storedWorkspaceId,
    nextWorkspaceId,
    taskId,
    taskTitle: current.title,
    taskComplexity: capabilityFloorComplexity(current.complexity, parsed.complexity),
    currentStatus: current.status,
    nextStatus: preflightNextStatus,
    actorAgentId: parsed.actorAgentId,
    actorAgent: parsed.actorAgent,
    currentAssignedAgentId: readStringValue(current.metadata?.assignedAgentId),
    nextAssignedAgentId: sodExceptionRequestedAgentId(explicitMetadata) || readStringValue(preflightMetadata?.assignedAgentId),
    nextMetadata: preflightMetadata,
    protectedFloorWeakened: weakensProtectedCapabilityFloor(current, parsed),
    overrideWritten: explicitMetadata !== undefined && Object.prototype.hasOwnProperty.call(explicitMetadata, 'capabilityFloorOverride'),
    // Either side counts, so the same update cannot drop P0 or the security tag to dodge the sign-off.
    signoffRequiresQualifiedAgent:
      requiresQualifiedFinalSignoff(current) || requiresQualifiedFinalSignoff({ priority: parsed.priority, tags: parsed.tags })
  })

  // AC1: a ready-backlog checkpoint cannot be recorded as ready_backlog_available
  // while no executable non-lead ready work exists. Rewrite the input so both the
  // sqlite delegation and the postgres path persist the gated outcome.
  if (readyBacklogCheckpointOutcomeNeedsGate(deps, preflightMetadata) && input && typeof input === 'object') {
    const hasExecutableNonLeadWork = (await deps.getTaskGraphAsync(current.listId)).tasks.some(
      (task) => isNonLeadExecutableSchedulerWakeTask(task)
    )
    if (!hasExecutableNonLeadWork) {
      const rawMeta = (input as Record<string, unknown>).metadata
      const gatedCheckpointAction = applyReadyBacklogCheckpointGate(deps, preflightMetadata as Record<string, unknown>, false).checkpointAction
      input = {
        ...(input as Record<string, unknown>),
        metadata: {
          ...((rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta) ? rawMeta : {}) as Record<string, unknown>),
          checkpointAction: gatedCheckpointAction
        }
      }
      parsed = TaskUpdateInputSchema.parse(input)
    }
  }

  if (deps.getAdapter().engine === 'sqlite') {
    if (input && typeof input === 'object') capabilityFloorAuthorizedInputs.set(input, { floorAuthority })
    const out = updateTask(deps, input)
    await deps.maybePromoteWorkflowGateHeldChildrenFromTaskTransitionAsync(current, out, parsed.actorAgentId)
    return out
  }

  const generationResult = await deps.getAdapter().requirePostgres().query<{ generation: string }>(
    'SELECT finding_generation::text AS generation FROM tasks WHERE id = $1', [current.id]
  )
  const findingGeneration = generationResult.rows[0]?.generation
  if (findingGeneration === undefined) throw new TaskUpdateConflictError(current.id)

  const nextTitle = parsed.title ?? current.title
  const nextDescription = parsed.description ?? current.description ?? null
  // A write that does not name a status is not a routing decision. Synthesising
  // `requestedStatus = current.status` used to make a metadata-only write on a `ready`
  // task indistinguishable from an operator explicitly resetting it to `ready`, so the
  // drift repair below re-routed it into review/QA as a side effect of an unrelated write
  // -- and the `isDriftRepaired` escape hatch then waved the illegal transition past the
  // validator. Stage re-routing is now reachable only from an explicit
  // status request; leftover markers are reported by detectStatusStageDrift instead.
  const statusExplicitlyRequested = parsed.status !== undefined
  const requestedStatus = parsed.status ?? current.status
  let nextStatus = statusExplicitlyRequested
    ? repairStatusStageDrift(current.status, requestedStatus, current.metadata)
    : current.status
  const findingWorkspaceId = readStringValue(current.metadata?.workspaceId) || workspaceIdFromTaskListId(current.listId)
  if (findingWorkspaceId && nextStatus !== current.status && ['ready_for_qa', 'qa_in_progress', 'tested', 'done'].includes(nextStatus)) {
    assertNoBlockingFindings(current, nextStatus, await deps.listReviewFindingsAsync(findingWorkspaceId, { taskId: current.id, status: 'open', scope: 'raw' }))
  }
  const nextPriority = parsed.priority ?? current.priority
  const nextComplexity = parsed.complexity ?? current.complexity
  const nextOwnerAgent = parsed.ownerAgent ?? current.ownerAgent ?? null
  const nextTags = parsed.tags ? (parsed.tags.length ? parsed.tags.join(',') : null) : (current.tags ? current.tags.join(',') : null)
  const nextReleaseExecution = parsed.releaseExecution === undefined ? (current.releaseExecution ?? null) : parsed.releaseExecution
  const now = new Date().toISOString()
  let nextMetadata =
    explicitMetadata === undefined
      ? current.metadata
      : withNamespace(mergeMetadata(current.metadata, explicitMetadata), deps.options.namespace)
  // Actor updates are real activity even when they share a millisecond with a
  // scheduler CAS version. Never carry that writer's bookkeeping marker forward.
  if (nextMetadata?.schedulerActivity !== undefined) {
    nextMetadata = { ...nextMetadata }
    delete nextMetadata.schedulerActivity
  }
  nextMetadata = canonicalizeTaskAssignmentMetadata(nextMetadata, explicitMetadata)
  nextMetadata = preserveActiveQaClaimMetadata(current.metadata, nextMetadata, current.status, nextStatus)
  nextMetadata = withExecutionClaimAssignment(nextMetadata, current.status, nextStatus, parsed.actorAgentId, now)
  nextMetadata = await withSourceTaskSodActorsAsync(deps, nextMetadata, taskId, current.listId)
  if (nextMetadata) {
    const currentAssigned = readStringValue(current.metadata?.assignedAgentId)
    const nextAssigned = readStringValue(nextMetadata.assignedAgentId)
    if (nextStatus !== current.status || nextAssigned !== currentAssigned) {
      delete nextMetadata.wakeBackoff
    }
    nextMetadata = withFindingVerificationHandoff(current, nextMetadata, nextStatus, parsed.actorAgentId, now, findingGeneration)
  }
  const actorInstance = parsed.actorAgentId ? await deps.getAgentInstanceByIdAsync(parsed.actorAgentId) : null
  const actorIsImplementationWorker = Boolean(actorInstance?.roles.some((role) =>
    role === 'dev' ||
    role === 'maintenance_dev' ||
    role === 'backend_dev' ||
    role === 'frontend_dev' ||
    role === 'docs_dev'
  ))
  const exceptionWriter = deps.options.verifiedActorAgentId ? await deps.getAgentInstanceByIdAsync(deps.options.verifiedActorAgentId) : null
  const exceptionWorkspaceId = readStringValue(current.metadata?.workspaceId)
  const exceptionWorkspace = exceptionWorkspaceId ? await deps.getWorkspaceByIdAsync(exceptionWorkspaceId) : null
  const governanceWorkspaceId = governanceWorkspaceIdFor(deps, current)
  const governanceWorkspace = governanceWorkspaceId === exceptionWorkspaceId ? exceptionWorkspace :
    listDerivedGovernanceWorkspace(deps, governanceWorkspaceId, governanceWorkspaceId ? await deps.getWorkspaceByIdAsync(governanceWorkspaceId) : null)
  const exceptionAuthority = deps.options.verifiedOperator === true ? 'operator:web' :
    exceptionWriter?.status === 'active' && exceptionWriter.workspaceId === exceptionWorkspaceId &&
    exceptionWriter.roles.includes('lead') && exceptionWorkspace?.leadAgentId === exceptionWriter.id ? exceptionWriter.id : undefined
  nextMetadata = applySodExceptionInput({ current: current.metadata, next: nextMetadata, explicit: explicitMetadata, taskId, authorityId: exceptionAuthority, now, status: current.status, nextStatus })
  nextMetadata = applySodSourceFallbackInput({ current: current.metadata, next: nextMetadata, explicit: explicitMetadata, actor: actorInstance, taskId })
  nextMetadata = await deps.withSingleAgentSodRelaxationMetadataAsync(nextMetadata, nextStatus, parsed.actorAgentId, actorInstance)
  const stageRoutingAgentIds = collectStatusStageRoutingAgentIds(nextMetadata, explicitMetadata)
  const reachableStageRoutingAgentIds = new Set<string>()
  for (const agentId of stageRoutingAgentIds) {
    const agent = await deps.getAgentInstanceByIdAsync(agentId)
    if (agent && (agent.status === 'active' || agent.status === 'idle')) {
      if (nextStatus === 'tested' && !eligibleTestedDeliveryOwner(agent, exceptionWorkspace, nextMetadata)) continue
      const session = agent.sessionId ? await deps.getSessionByIdAsync(agent.sessionId) : null
      const isAlive = session && !isStaleTimestamp(session.updatedAt)
      if (isAlive) {
        reachableStageRoutingAgentIds.add(agentId)
      }
    }
  }
  const isAgentReachableForStageRouting = (agentId: string): boolean => reachableStageRoutingAgentIds.has(agentId)
  nextMetadata = normalizeStatusStageRoutingMetadata(
    nextMetadata,
    current.status,
    nextStatus,
    parsed.actorAgentId,
    explicitMetadata,
    actorInstance?.displayName,
    isAgentReachableForStageRouting,
    actorIsImplementationWorker
  )
  nextMetadata = withQaFailureCorrectionMarker(nextMetadata, current.status, nextStatus, parsed.actorAgentId)
  if (
    parsed.actorAgentId &&
    current.status === nextStatus &&
    (nextStatus === 'in_progress' || nextStatus === 'review_in_progress' || nextStatus === 'qa_in_progress')
  ) {
    const currentOwnerId = readStringValue(current.metadata?.assignedAgentId)
    if (currentOwnerId && currentOwnerId !== parsed.actorAgentId && !isLeadGovernanceWrite(parsed, explicitMetadata, current.metadata, actorInstance, governanceWorkspace?.leadAgentId, governanceWorkspaceId)) {
      const owner = await deps.getAgentInstanceByIdAsync(currentOwnerId)
      throw new Error(formatTaskClaimConflictMessage(current, owner?.displayName))
    }
  }
  const activeClaimTransition = isActiveTaskClaimTransition(current.status, nextStatus)
  nextMetadata = withTaskExecutionProvenance(
    nextMetadata,
    {
      actorAgentId: parsed.actorAgentId,
      actorFamily: actorInstance?.family,
      actorModel: readStringValue(actorInstance?.metadata?.model),
      statusFrom: current.status,
      statusTo: nextStatus,
      tokenUsage: parseTokenUsage(explicitMetadata?.tokenUsage)
    },
    now
  )
  // Finishing the work and routing it on is the most conclusive evidence an
  // implementer can produce, so it counts as work evidence too. Without this a
  // single-turn implementation -- claim, implement, hand off, never ping --
  // left no durable per-agent evidence at all, and the
  // no_work_evidence_after_assignment guard read that as "took an assignment
  // and did nothing".
  if (
    current.status === 'in_progress' &&
    (nextStatus === 'in_progress' || nextStatus === 'ready_for_review' || nextStatus === 'ready_for_qa')
  ) {
    nextMetadata = withTaskExecutionEvidence(nextMetadata, 'task_update', now)
  }
  const currentNamespace = namespaceFromMetadata(current.metadata, deps.options.namespace)
  if (currentNamespace !== deps.options.namespace) {
    throw new Error(`Task namespace mismatch: ${taskId}`)
  }
  let deliveryLaneClaim = false
  let sharedRetention: SharedRetainedSourceWrite | undefined
  // Set only after the delivery guards proved a qa_failed -> blocked hold of an unchanged candidate.
  let isQaRecovery = false
  try {
    const deliveryActor = toDeliveryActor(actorInstance)
    assertDeliveryKeyWrites({ taskId, explicitMetadata, currentMetadata: current.metadata, actor: deliveryActor, actorlessIsOperator: deps.options.verifiedOperator === true && !parsed.actorAgentId, allowSourceIntegration: true, currentStatus: current.status, nextStatus })
    const cleanup = assertRetainedCleanupWrite({ taskId, sourceMetadata: current.metadata, nextMetadata, currentStatus: current.status, nextStatus,
      actor: actorInstance, workspace: governanceWorkspace, legacyBaseDir: deps.options.agentWorktree?.baseDir,
      coResidentSources: involvesRetainedCleanup(current.metadata, nextMetadata) ? await loadCoResidentSourcesPostgres(deps.getAdapter().requirePostgres(), taskId) : undefined,
      verifiedActorAgentId: deps.options.verifiedActorAgentId })
    if (cleanup) sharedRetention = { taskId, cleanup, sourceMetadata: current.metadata, leadAgentId: actorInstance!.id,
      namespace: deps.options.namespace, legacyBaseDir: deps.options.agentWorktree?.baseDir }
    assertQaAddendumNotHeld(taskId, current.status, nextStatus, current.releaseExecution)
    const deliveryNeeds = deliveryFactNeeds(current.status, nextStatus, nextMetadata)
    const deliveryPool = deliveryNeeds.roundQa || deliveryNeeds.nonGitRef || deliveryNeeds.blockedOrigin ? deps.getAdapter().requirePostgres() : null
    const leadHierarchyOnly = isLeadHierarchyOnlyWrite(parsed, explicitMetadata, current.metadata, actorInstance, governanceWorkspace?.leadAgentId, governanceWorkspaceId, current.status, nextStatus)
    const deliveryWrite = applyDeliveryWrite({
      taskId, currentStatus: current.status, nextStatus, currentMetadata: current.metadata, explicitMetadata, nextMetadata, actor: deliveryActor, now, leadHierarchyOnly,
      facts: {
        roundQaResult: deliveryPool && deliveryNeeds.roundQa ? await roundQaResultPostgres(deliveryPool, taskId, deliveryNeeds.roundStart) : undefined,
        nonGitResult: deliveryPool && deliveryNeeds.nonGitRef ? await nonGitResultPostgres(deliveryPool, deliveryNeeds.nonGitRef) : undefined,
        blockedFromQaFailed: deliveryPool && deliveryNeeds.blockedOrigin ? await blockedFromQaFailedPostgres(deliveryPool, taskId) : undefined
      }
    })
    nextMetadata = deliveryWrite.metadata
    deliveryLaneClaim = deliveryWrite.laneClaim
    nextMetadata = applySourceIntegrationWrite({
      taskId, currentStatus: current.status, nextStatus, currentMetadata: current.metadata, explicitMetadata, nextMetadata, actor: deliveryActor, now,
      repoPath: requestsSourceIntegration(explicitMetadata)
        ? deliveryRepoPath(current.metadata, await deps.getWorkspaceByIdAsync(readStringValue(current.metadata?.workspaceId) || ''))
        : undefined
    })
    if (nextStatus === 'tested' && nextMetadata && integrationProgressKey(current.metadata) !== integrationProgressKey(nextMetadata)) {
      nextMetadata = { ...nextMetadata, deliveryProgress: { at: now } }
    }
    isQaRecovery = deliveryWrite.qaRecovery
    if (!(leadHierarchyOnly && assignmentUnchanged(current.metadata, nextMetadata))) await deps.validateTaskAssignmentAsync(nextMetadata, nextStatus)
    const administrativeExceptionWrite = Boolean(exceptionAuthority && nextStatus === current.status && explicitMetadata?.routing && Object.prototype.hasOwnProperty.call(explicitMetadata.routing, 'sodException'))
    if (!(administrativeExceptionWrite && deps.options.verifiedOperator === true && !parsed.actorAgentId)) await deps.validateTaskExecutionActorAsync(nextMetadata, nextStatus, taskId, parsed.actorAgentId, current.status, current.metadata, administrativeExceptionWrite && exceptionAuthority === parsed.actorAgentId)
    nextMetadata = releaseDeliveryState(nextMetadata, current.status, nextStatus)
    validateExecutionHint(nextMetadata)
    if (nextMetadata) {
      nextMetadata = advanceSodSourceFallbackSelection({ metadata: nextMetadata, previousStatus: current.status, nextStatus, actorAgentId: parsed.actorAgentId })
      nextMetadata = retireWakeTracking(current.metadata, nextMetadata, current.status, nextStatus, now)
    }
  } catch (err) {
    const wsId = readStringValue(nextMetadata?.workspaceId)
    if (wsId && parsed.actorAgentId) {
      const actor = await deps.getAgentInstanceByIdAsync(parsed.actorAgentId)
      await deps.alertWorkflowViolationAsync({
        workspaceId: wsId,
        taskId,
        title: current.title,
        actorAgentId: parsed.actorAgentId,
        actorDisplayName: actor?.displayName || parsed.actorAgentId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
    throw err
  }
  const isDriftRepaired = statusExplicitlyRequested && requestedStatus === 'ready' && nextStatus !== 'ready'
  const isLeadRecoveryActor = !!(actorInstance && (actorInstance.isLead || roleSatisfies('lead', actorInstance.roles)))
  const isReviewRecovery = isReviewRecoveryTransition(current.status as TaskStatus, nextStatus as TaskStatus, {
    isLeadRecovery: isLeadRecoveryActor,
    hasImplementationHandoffEvidence: hasCompletedImplementationHandoffEvidence(nextMetadata)
  })
  const isSummaryClose = isSummaryCoordinationCloseTransition(current.status as TaskStatus, nextStatus as TaskStatus, {
    isLeadActor: isLeadRecoveryActor,
    isSummaryTask: isSummaryTaskMetadata(nextMetadata)
  })
  if (nextStatus !== current.status && !isDriftRepaired && !isReviewRecovery && !isSummaryClose && !isQaRecovery && !canTransitionTaskStatus(current.status, nextStatus)) {
    throw new Error(getInvalidTaskTransitionMessage(current.status as TaskStatus, nextStatus as TaskStatus))
  }
  deps.ensureTaskExecutabilityForStatus(nextMetadata, nextStatus, taskId)

  const workspaceId = readStringValue(nextMetadata?.workspaceId)
  if (workspaceId && nextStatus === 'in_progress' && current.status !== 'in_progress') {
    const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
    assertWorkspaceAcceptsNewClaim(workspaceId, workspace, actorInstance?.family)
  }

  // Opt-in Jira In Progress synchronization: never gates or rolls back the transition. It only
  // attaches a structured, durable requirement to the metadata when the task carries a Jira
  // reference; the acting agent performs the Jira call with its own tooling.
  if (deps.options.jiraInProgressSyncEnabled && nextStatus === 'in_progress' && current.status !== 'in_progress') {
    nextMetadata = withJiraInProgressSyncRequirement(nextMetadata, {
      now,
      actorAgentId: parsed.actorAgentId
    })
  }

  // An agent reporting the Jira result writes metadata.jiraSync.outcome; normalize it so only the
  // four canonical statuses can be stored, whatever the agent sent. Runs regardless of the flag:
  // an outcome for a requirement written while the flag was on must still record after it is off.
  nextMetadata = withNormalizedJiraSyncOutcome(nextMetadata, { now, actorAgentId: parsed.actorAgentId })

  if (nextStatus === 'ready_for_review' && current.status !== 'ready_for_review' && actorIsImplementationWorker) {
    const gateWorkspace = workspaceId ? await deps.getWorkspaceByIdAsync(workspaceId) : null
    const handoffCheck = validateImplementationHandoffWorktree({
      actorAgentId: parsed.actorAgentId,
      metadata: nextMetadata,
      actorWorktreePath:
        readStringValue(actorInstance?.metadata?.worktreePath) ||
        (deps.options.agentWorktree?.baseDir && workspaceId && parsed.actorAgentId
          ? join(deps.options.agentWorktree.baseDir, workspaceId, parsed.actorAgentId)
          : null),
      sharedMainPath: gateWorkspace?.primaryPath || null,
      tags: nextTags ? nextTags.split(',') : []
    })
    if (!handoffCheck.ok) {
      nextMetadata = {
        ...(nextMetadata || {}),
        worktreeDisciplineWarning: {
          at: now,
          reasons: handoffCheck.reasons,
          message: handoffCheck.message
        }
      }
      if (workspaceId) {
        await deps.alertWorkflowViolationAsync({
          workspaceId,
          taskId,
          title: current.title,
          actorAgentId: parsed.actorAgentId || 'unknown',
          actorDisplayName: actorInstance?.displayName || parsed.actorAgentId || 'unknown',
          error: handoffCheck.message,
          headline: `Worktree discipline warning: agent "${actorInstance?.displayName || parsed.actorAgentId}" moved task "${current.title.slice(0, 20)}..." to ready_for_review with unclean worktree evidence`,
          kind: 'worktree_discipline_warning'
        })
      }
    }
  }

  if (deps.options.mcpSessionId && workspaceId) {
    const isStatusChange = nextStatus !== current.status
    const isLegacyTaskWithoutProvenance =
      !current.lastMcpSessionId &&
      current.createdAt === current.updatedAt
    if (isStatusChange && !current.lastMcpSessionId && !isLegacyTaskWithoutProvenance) {
      await deps.alertIntegrityViolation({
        workspaceId,
        taskId,
        title: current.title,
        reason: 'Out-of-band write detected',
        actorAgentId: parsed.actorAgentId,
        detail: `Task status was modified in DB without MCP provenance. Current DB state is missing lastMcpSessionId while performing transition to ${nextStatus}.`
      })
    }
  }

  let nextListId = current.listId
  let listRepairedFrom: string | null = null
  const pool = deps.getAdapter().requirePostgres()
  const releaseGateOverrideUsed = assertReleaseEligibleForNewClaim(
    current,
    nextStatus,
    current.releaseId
      ? await releases.readReleaseClaimPolicyAsync(pool, current.releaseId)
      : { state: null, executionMode: null },
    actorInstance,
    parsed.releaseGateOverride
  )
  if (workspaceId) {
    const expectedListId = `${deps.options.namespace}::workspace-${workspaceId}`
    if (current.listId !== expectedListId) {
      nextListId = expectedListId
      listRepairedFrom = current.listId
    }
  }

  const reparent = await planReparentReleaseAsync(deps, pool, current, nextMetadata)
  if (nextStatus === 'ready' && (current.status !== 'ready' || releases.hierarchyKeysChanged(current.metadata, nextMetadata)) || explicitMetadata?.releaseIntent !== undefined) {
    nextMetadata = await validateScopeAsync(deps, pool, taskId, nextMetadata, reparent ? reparent.releaseId : current.releaseId ?? null, undefined, nextStatus === 'ready')
  }
  const metadataPartition = partitionTaskMetadata(nextMetadata, now)
  nextMetadata = nextMetadata ? metadataPartition.state : nextMetadata

  const changes: Record<string, unknown> = {}
  const exceptionUsed = sodExceptionFor(nextMetadata, current.status === 'review_in_progress' && ['ready_for_qa', 'changes_required'].includes(nextStatus) ? current.status : nextStatus, parsed.actorAgentId)
  if (nextStatus !== current.status && exceptionUsed) changes.sodExceptionUsed = exceptionUsed
  if (floorAuthority) changes.capabilityFloorAuthorization = { authority: floorAuthority }
  if (parsed.releaseExecution !== undefined && nextReleaseExecution !== (current.releaseExecution ?? null)) {
    changes.releaseExecution = { from: current.releaseExecution ?? null, to: nextReleaseExecution }
  }
  if (nextTitle !== current.title) {
    changes.title = { from: current.title, to: nextTitle }
  }
  if (nextDescription !== (current.description ?? null)) {
    changes.description = { from: current.description ?? null, to: nextDescription }
  }
  if (nextStatus !== current.status) {
    changes.status = { from: current.status, to: nextStatus }
  }
  if (nextStatus === 'ready_for_review' && nextStatus !== current.status) {
    const evidence = readHandoffEvidence(nextMetadata)
    if (evidence) changes.evidence = evidence
  }
  if (nextPriority !== current.priority) {
    changes.priority = { from: current.priority, to: nextPriority }
  }
  if (nextComplexity !== current.complexity) {
    changes.complexity = { from: current.complexity, to: nextComplexity }
  }
  if (nextOwnerAgent !== (current.ownerAgent ?? null)) {
    changes.ownerAgent = { from: current.ownerAgent ?? null, to: nextOwnerAgent }
  }
  if (parsed.metadata !== undefined) {
    changes.metadata = { updated: true }
    const notes = readStringValue(parsed.metadata.implementationNotes)
    if (notes) {
      changes.implementationNotes = notes
    }
  }
  if (listRepairedFrom) {
    changes.listId = { from: listRepairedFrom, to: nextListId, reason: 'workspace_invariant_repair' }
    deps.options.runtimeLogger?.warn('memory-service', 'task-list-repaired', {
      taskId,
      fromListId: listRepairedFrom,
      toListId: nextListId,
      workspaceId
    })
  }

  const version = tasksService.getPostgresTaskVersion(current)
  const client = await pool.connect()
  let discardClient = false
  try {
    await client.query('BEGIN')
    if (sharedRetention) await checkSharedRetentionPostgres(client, sharedRetention)
    if (deliveryLaneClaim) {
      const holders = await liveLaneHoldersPostgres(client, nextListId, taskId)
      if (holders.length > 0) throw new Error(laneConflictMessage(taskId, holders))
    }
    if (isDependencyGatedClaim(current.status, nextStatus)) {
      const open = await openDependencyIdsPostgres(client, taskId)
      if (open.length > 0) throw dependencyClaimRefusal(taskId, open)
    }
    if (listRepairedFrom) {
      await client.query(`
        INSERT INTO task_lists (id, title, agent, project_path, created_at, updated_at, metadata_json)
        VALUES ($1, $1, $2, NULL, $3, $3, $4)
        ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at
      `, [nextListId, nextOwnerAgent, now, JSON.stringify({ namespace: deps.options.namespace })])
    }
    const updateResult = await client.query(`
      UPDATE tasks
      SET list_id = $1, title = $2, description = $3, status = $4,
          priority = $5, complexity = $6, owner_agent = $7, tags = $8,
          updated_at = $9, metadata_json = $10, last_mcp_session_id = $11
      WHERE id = $12 AND xmin = $13::xid
        ${activeClaimTransition ? 'AND status = $14 AND updated_at = $15' : ''}
        ${parsed.expectedVersion !== undefined ? `AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') = $${activeClaimTransition ? 16 : 14}` : ''}
    `, [
      nextListId, nextTitle, nextDescription, nextStatus, nextPriority, nextComplexity,
      nextOwnerAgent, nextTags, now, nextMetadata ? JSON.stringify(nextMetadata) : null,
      deps.options.mcpSessionId || current.lastMcpSessionId || null, taskId, version,
      ...(activeClaimTransition ? [current.status, current.updatedAt] : []),
      ...(parsed.expectedVersion !== undefined ? [parsed.expectedVersion] : [])
    ])
    if (updateResult.rowCount !== 1) throw new TaskUpdateConflictError(taskId)
    const addendumResultId = nextStatus === 'tested' && (current.status === 'qa_failed' || isQaRecovery)
      ? readStringValue(record(nextMetadata?.acceptedCandidate)?.qaResultId) : undefined
    if (addendumResultId && (await roundQaResultPostgres(client, taskId, 'qa_failed'))?.id !== addendumResultId) {
      throw new TaskUpdateConflictError(taskId)
    }
    if (reparent) {
      await client.query('UPDATE tasks SET release_id = $1 WHERE id = ANY($2)', [reparent.releaseId, reparent.subtreeIds])
    }
    if (parsed.releaseExecution !== undefined) {
      await client.query('UPDATE tasks SET release_execution = $1 WHERE id = $2', [nextReleaseExecution, taskId])
    }

    await deps.insertTaskEventAsync(
      nextListId, taskId, 'task_updated', actorInstance?.displayName || parsed.actorAgent,
      changes, parsed.actorAgentId, client
    )
    if (releaseGateOverrideUsed) {
      await deps.insertTaskEventAsync(
        nextListId, taskId, 'task_release_gate_override', actorInstance?.displayName || parsed.actorAgent,
        { at: now, statusFrom: current.status, statusTo: nextStatus, releaseId: current.releaseId }, parsed.actorAgentId, client
      )
    }
    if (metadataPartition.archivedKeys.length > 0) {
      await deps.insertTaskEventAsync(
        nextListId, taskId, TASK_METADATA_HISTORY_EVENT, actorInstance?.displayName || parsed.actorAgent,
        { at: now, statusFrom: current.status, statusTo: nextStatus, fields: metadataPartition.history },
        parsed.actorAgentId, client
      )
    }
    if (workspaceId && isLeadCompletionTransition(current.status, nextStatus)) {
      // Same transaction as the done write, keyed by that write's own ledger event (finding dac0c330).
      await recordLeadCompletionInTransactionAsync(client, workspaceId, taskId, now)
    }
    await client.query('COMMIT')
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // Do not return a broken/possibly transactional connection to the pool, or mask the cause.
      discardClient = true
    }
    throw error
  } finally {
    client.release(discardClient)
  }

  // Derived workflow state, mirrors and notifications run only after the row and audit commit.
  await refreshDependentIntegrationSourceActorsAsync(
    deps,
    taskId,
    nextListId,
    now,
    parsed.actorAgentId
  )
  await deps.touchActorLivenessAsync(parsed.actorAgentId)
  await deps.syncSummaryWorkflowStateFromTaskAsync(taskId, nextMetadata)

  warnRoutingAssignmentMisuse(taskId, nextMetadata)
  const prevAssignedId = readStringValue(current.metadata?.assignedAgentId)
  const nextAssignedId = readStringValue(nextMetadata?.assignedAgentId)
  if (nextAssignedId && nextAssignedId !== prevAssignedId) {
    await deps.maybeEmitTaskAssignmentInstructionAsync({
      workspaceId: current.metadata?.workspaceId as string || 'default',
      taskId,
      title: nextTitle,
      assignedAgentId: nextAssignedId,
      actorAgent: parsed.actorAgent || 'human',
      requiredRoles: (nextMetadata?.requiredRoles as string[]) || []
    })
  }

  const out = await deps.getTaskByIdAsync(taskId)
  if (!out) {
    throw new Error(`Unable to load task: ${taskId}`)
  }
  await deps.writeTaskFileMirrorsForTaskAsync(out)
  if (nextAssignedId && nextAssignedId !== prevAssignedId) {
    await deps.maybeWakeAssignedAgentForTaskAsync(out, 'task_updated')
  }
  await deps.maybeWakeRoleReadyAgentForTaskAsync(out, 'task_updated')
  // A newly verified sourceIntegration opens source_integrated edges without a status change.
  if (hasVerifiedSourceIntegration(out.metadata) && !hasVerifiedSourceIntegration(current.metadata)) {
    if (currentCorePrincipal()) await deps.maybePromoteUnblockedTasksAsync(out, parsed.actorAgentId)
    else void deps.maybePromoteUnblockedTasksAsync(out, parsed.actorAgentId)
  }
  if (nextStatus !== current.status && workspaceId) {
    // A QA pass is a delivery milestone the lead must integrate, whether or not other work is still
    // moving, so it always queues one lead wake. The milestone key keeps it pending until a wake is
    // actually delivered and then lets the fingerprint suppress repeats (task 05ac7ef0).
    const qaCompletion = (nextStatus === 'done' || nextStatus === 'tested') && current.status === 'qa_in_progress'
    const activeWorkerRunEnded = isActiveTaskStatus(current.status) && !isActiveTaskStatus(nextStatus)
    const qaStageEntryAt = qaCompletion ? readTaskStageEntryAt(out.metadata, nextStatus) : undefined
    if (nextStatus === 'changes_required' || nextStatus === 'qa_failed' || nextStatus === 'blocked' || qaCompletion ||
        (nextStatus === 'done' && (out.metadata?.workflow as Record<string, unknown>)?.summaryTaskId)) {
      deps.maybeWakeLeadForEventAsync(
        workspaceId,
        qaCompletion
          ? (nextStatus === 'tested'
            ? `Task "${out.title}" passed QA and is tested: integrate it`
            : `Task "${out.title}" passed QA and is done (non-Git completion)`)
          : `Task "${out.title}" transitioned to ${nextStatus}`,
        out.id,
        qaCompletion ? `${out.id}:${nextStatus}${qaStageEntryAt ? `:${qaStageEntryAt}` : ''}` : undefined
      )
    }
    if (nextStatus === 'done') {
      if (currentCorePrincipal()) await deps.maybePromoteUnblockedTasksAsync(out, parsed.actorAgentId)
      else void deps.maybePromoteUnblockedTasksAsync(out, parsed.actorAgentId)
    }
    if (nextStatus === 'done' || nextStatus === 'cancelled') {
      try {
        await retireWorktreesOnTaskClose({
          getWorkspaceByIdAsync: (wsId) => deps.getWorkspaceByIdAsync(wsId),
          getTaskByIdAsync: (id) => deps.getTaskByIdAsync(id),
          getTaskGraphAsync: (id) => deps.getTaskGraphAsync(id),
          patchTaskMetadataAsync: (id, patch, applies) => patchClosedTaskMetadataAsync(deps, id, patch, applies)
        }, {
          task: out,
          nextStatus,
          workspaceId,
          actorAgentId: parsed.actorAgentId,
          namespace: deps.options.namespace,
          legacyBaseDir: deps.options.agentWorktree?.baseDir
        })
      } catch {
        // Best-effort retirement must not abort an already-committed task closure.
      }
    }
    if (qaCompletion || nextStatus === 'qa_failed' || nextStatus === 'changes_required' || activeWorkerRunEnded) {
      void deps.maybeWakeLeadOnEmptyExecutableBacklogAsync(workspaceId, out, qaCompletion ? undefined : nextStatus)
    }
    if (nextStatus === 'ready_for_review' || nextStatus === 'ready_for_qa' || nextStatus === 'changes_required' || nextStatus === 'qa_failed' || nextStatus === 'tested' || nextStatus === 'done') {
      await deps.maybeWakeStageBacklogAfterTransitionAsync(workspaceId, out.listId, out.id)
    }
    if (parsed.actorAgentId) {
      void deps.maybeAutoContinueActorAsync({
        workspaceId,
        actorAgentId: parsed.actorAgentId,
        fromStatus: current.status,
        toStatus: nextStatus,
        taskId: out.id,
        title: out.title
      })
    }
  }
  await clearActorSessionWatchdogAfterTaskTransitionAsync(deps, current, nextStatus, nextMetadata, parsed.actorAgentId)
  if (workspaceId) {
    deps.invalidateCaches(workspaceId)
  }
  deps.publishLiveEvent('task.updated', workspaceId, {
    taskId: out.id,
    title: out.title,
    status: out.status,
    changes,
    actorAgentId: parsed.actorAgentId || null
  })
  if (nextStatus !== current.status) {
    deps.publishLiveEvent('task.transition', workspaceId, {
      taskId: out.id,
      title: out.title,
      from: current.status,
      to: nextStatus,
      actorAgentId: parsed.actorAgentId || null
    })
  }
  deps.logEvent({
    action: 'write',
    entity: 'task',
    entityId: taskId,
    actorAgent: parsed.actorAgent || parsed.ownerAgent,
    metadata: { listId: current.listId, changes }
  })
  await deps.maybePromoteWorkflowGateHeldChildrenFromTaskTransitionAsync(current, out, parsed.actorAgentId)
  return out
}

export function addTaskDependency(deps: TasksCrudDeps, input: unknown): TaskDependencyRecord {
  const dependency = taskGraphRecords.addTaskDependency(deps.taskGraphDeps(), input)
  const task = deps.getTaskById(dependency.taskId)
  if (task) deps.writeTaskFileMirrorsForTask(task)
  return dependency
}

export async function addTaskDependencyAsync(deps: TasksCrudDeps, input: unknown): Promise<TaskDependencyRecord> {
  const dependency = await taskGraphRecords.addTaskDependencyAsync(deps.taskGraphDeps(), input)
  const task = await deps.getTaskByIdAsync(dependency.taskId)
  if (task) await deps.writeTaskFileMirrorsForTaskAsync(task)
  return dependency
}

export function removeTaskDependency(deps: TasksCrudDeps, input: unknown): boolean {
  const removed = taskGraphRecords.removeTaskDependency(deps.taskGraphDeps(), input)
  if (!removed) return false
  const parsed = taskGraphRecords.TaskDependencyInputSchema.parse(input)
  const task = deps.getTaskById(parsed.taskId)
  if (task) deps.writeTaskFileMirrorsForTask(task)
  return true
}

export async function removeTaskDependencyAsync(deps: TasksCrudDeps, input: unknown): Promise<boolean> {
  const removed = await taskGraphRecords.removeTaskDependencyAsync(deps.taskGraphDeps(), input)
  if (!removed) return false
  const parsed = taskGraphRecords.TaskDependencyInputSchema.parse(input)
  const task = await deps.getTaskByIdAsync(parsed.taskId)
  if (task) await deps.writeTaskFileMirrorsForTaskAsync(task)
  return true
}

export function listReadyTasks(deps: TasksCrudDeps, listId: string, limit = 20): TaskRecord[] {
  return taskGraphRecords.listReadyTasks(deps.taskGraphDeps(), listId, limit)
}

export async function listReadyTasksAsync(deps: TasksCrudDeps, listId: string, limit = 20): Promise<TaskRecord[]> {
  return taskGraphRecords.listReadyTasksAsync(deps.taskGraphDeps(), listId, limit)
}

export async function listTasksByStatusAsync(
  deps: TasksCrudDeps,
  listId: string,
  status: TaskStatus,
  opts: { limit?: number; assignedAgentId?: string } = {}
): Promise<{ items: Array<{ id: string; title: string; status: string; priority: number; complexity: number; updatedAt: string; kind?: string; assignedAgentId?: string; ownerAgent?: string }>; truncated: boolean }> {
  return tasksService.listTasksByStatus(deps.tasksServiceDeps(), listId, status, opts)
}

export function getTaskGraph(deps: TasksCrudDeps, listId: string): TaskGraph {
  return taskGraphRecords.getTaskGraph(deps.taskGraphDeps(), listId)
}

export function getTaskDetail(deps: TasksCrudDeps, taskId: string): TaskGraphNode | null {
  return taskGraphRecords.getTaskDetail(deps.taskGraphDeps(), taskId)
}

export async function getTaskDetailAsync(deps: TasksCrudDeps, taskId: string): Promise<TaskGraphNode | null> {
  return taskGraphRecords.getTaskDetailAsync(deps.taskGraphDeps(), taskId)
}

export function resolveTaskIdCandidates(deps: TasksCrudDeps, idOrPrefix: string): taskGraphRecords.TaskIdLookupCandidate[] {
  return taskGraphRecords.resolveTaskIdCandidates(deps.taskGraphDeps(), idOrPrefix)
}

export async function resolveTaskIdCandidatesAsync(
  deps: TasksCrudDeps,
  idOrPrefix: string
): Promise<taskGraphRecords.TaskIdLookupCandidate[]> {
  return taskGraphRecords.resolveTaskIdCandidatesAsync(deps.taskGraphDeps(), idOrPrefix)
}

export async function getTaskGraphPortfolioSummaryAsync(
  deps: TasksCrudDeps,
  listId: string,
  options: { workspaceId?: string; rowLimit?: number; sampleLimit?: number } = {}
): Promise<TaskGraphPortfolioSummary> {
  const graph = await deps.getTaskGraphAsync(listId)
  const workspaceId = options.workspaceId || workspaceIdFromTaskListId(listId)
  const agents = workspaceId
    ? await deps.listActiveAgentInstancesAsync(workspaceId, { includeHistoricalRoster: true })
    : []
  return buildTaskGraphPortfolioSummary(graph, {
    listId,
    workspaceId,
    agents,
    rowLimit: options.rowLimit,
    sampleLimit: options.sampleLimit
  })
}

export function listTaskEvents(deps: TasksCrudDeps, listId: string, limit = 100): TaskEventRecord[] {
  return taskGraphRecords.listTaskEvents(deps.taskGraphDeps(), listId, limit)
}

export async function listTaskEventsAsync(deps: TasksCrudDeps, listId: string, limit = 100): Promise<TaskEventRecord[]> {
  return taskGraphRecords.listTaskEventsAsync(deps.taskGraphDeps(), listId, limit)
}

export async function listTaskEventsForTaskAsync(deps: TasksCrudDeps, taskId: string, limit = 500): Promise<TaskEventRecord[]> {
  return taskGraphRecords.listTaskEventsForTaskAsync(deps.taskGraphDeps(), taskId, limit)
}

export async function listTaskMetadataHistoryAsync(
  deps: TasksCrudDeps,
  taskId: string,
  limit = 20
): Promise<taskGraphRecords.TaskMetadataHistoryEntry[]> {
  return taskGraphRecords.listTaskMetadataHistoryAsync(deps.taskGraphDeps(), taskId, limit)
}

function readHandoffEvidence(metadata: Record<string, unknown> | undefined): { branch?: string; commit?: string } | undefined {
  const evidence = metadata?.evidence
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return undefined
  const branch = readStringValue((evidence as Record<string, unknown>).branch)
  const commit = readStringValue((evidence as Record<string, unknown>).commit)
  if (!branch && !commit) return undefined
  return { ...(branch ? { branch } : {}), ...(commit ? { commit } : {}) }
}

// ---------------------------------------------------------------------------------------------
// Release membership inheritance (contract RELEASE_PLANNING_V1 §4.2): a new or re-parented task
// carries its membership root's release. Roots keep an explicitly requested release (validated) or Backlog.
// ---------------------------------------------------------------------------------------------

function scopeIntentMetadata(metadata: Record<string, unknown> | undefined, requestedReleaseId: string | null | undefined) {
  return requestedReleaseId === undefined || metadata?.releaseIntent !== undefined ? metadata : {
    ...metadata, releaseIntent: { releaseId: requestedReleaseId, reason: 'Explicit task_create releaseId declaration.' }
  }
}

function validateScopeSync(deps: TasksCrudDeps, taskId: string, metadata: Record<string, unknown> | undefined,
  releaseId: string | null, requestedReleaseId: string | null | undefined, requireIntent: boolean) {
  const workspaceId = readStringValue(metadata?.workspaceId)
  const inherited = releases.resolveInheritedReleaseSync(taskId, metadata, id => {
    const parent = deps.getTaskById(id)
    if (!parent || workspaceId && parent.listId !== `${deps.options.namespace}::workspace-${workspaceId}`) {
      throw new releases.ReleaseError('scope_mismatch', `Membership parent of ${taskId} is missing or outside its workspace.`)
    }
    return parent
  })
  if (inherited && 'unresolvable' in inherited) releases.assertInheritedReleaseWritable(taskId, inherited, null)
  const sqlite = deps.getAdapter().requireSqlite()
  const active = workspaceId ? sqlite.prepare("SELECT id FROM releases WHERE workspace_id = ? AND state = 'active' ORDER BY id").all(workspaceId) as Array<{ id: string }> : []
  if (releaseId && workspaceId) {
    const release = sqlite.prepare('SELECT workspace_id AS workspaceId FROM releases WHERE id = ?').get(releaseId) as { workspaceId: string } | undefined
    if (!release || release.workspaceId !== workspaceId) throw new releases.ReleaseError('scope_mismatch', `Release ${releaseId} is outside task workspace ${workspaceId}.`)
  }
  const resolved = inherited && 'releaseId' in inherited ? inherited.releaseId : releaseId
  const next = scopeIntentMetadata(metadata, requestedReleaseId)
  assertDeclaredReleaseScope({ taskId, rootTaskId: inherited && 'rootTaskId' in inherited ? inherited.rootTaskId : taskId,
    releaseId: resolved, requestedReleaseId: releaseId === resolved ? requestedReleaseId : releaseId,
    intent: next?.releaseIntent, activeReleaseIds: active.map(r => r.id), requireIntent })
  return next
}

async function validateScopeAsync(deps: TasksCrudDeps, pool: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> },
  taskId: string, metadata: Record<string, unknown> | undefined, releaseId: string | null,
  requestedReleaseId: string | null | undefined, requireIntent: boolean) {
  const workspaceId = readStringValue(metadata?.workspaceId)
  const inherited = await releases.resolveInheritedReleaseAsync(taskId, metadata, async id => {
    const parent = await deps.getTaskByIdAsync(id)
    if (!parent || workspaceId && parent.listId !== `${deps.options.namespace}::workspace-${workspaceId}`) {
      throw new releases.ReleaseError('scope_mismatch', `Membership parent of ${taskId} is missing or outside its workspace.`)
    }
    return parent
  })
  if (inherited && 'unresolvable' in inherited) releases.assertInheritedReleaseWritable(taskId, inherited, null)
  const active = workspaceId ? (await pool.query("SELECT id FROM releases WHERE workspace_id = $1 AND state = 'active' ORDER BY id", [workspaceId])).rows : []
  if (releaseId && workspaceId) {
    const release = (await pool.query('SELECT workspace_id AS "workspaceId" FROM releases WHERE id = $1', [releaseId])).rows[0]
    if (!release || release.workspaceId !== workspaceId) throw new releases.ReleaseError('scope_mismatch', `Release ${releaseId} is outside task workspace ${workspaceId}.`)
  }
  const resolved = inherited && 'releaseId' in inherited ? inherited.releaseId : releaseId
  const next = scopeIntentMetadata(metadata, requestedReleaseId)
  assertDeclaredReleaseScope({ taskId, rootTaskId: inherited && 'rootTaskId' in inherited ? inherited.rootTaskId : taskId,
    releaseId: resolved, requestedReleaseId: releaseId === resolved ? requestedReleaseId : releaseId,
    intent: next?.releaseIntent, activeReleaseIds: active.map(r => String(r.id)), requireIntent })
  return next
}

function resolveCreateReleaseIdSync(
  deps: TasksCrudDeps,
  taskId: string,
  metadata: Record<string, unknown> | undefined,
  requestedReleaseId: string | null | undefined
): string | null {
  const sqlite = deps.getAdapter().requireSqlite()
  const inherited = releases.resolveInheritedReleaseSync(taskId, metadata, (id) => deps.getTaskById(id))
  if (inherited) {
    const state = 'releaseId' in inherited && inherited.releaseId ? releases.readReleaseStateSync(sqlite, inherited.releaseId) : null
    releases.assertInheritedReleaseWritable(taskId, inherited, state)
    if ('releaseId' in inherited) assertDeclaredReleaseScope({ taskId, rootTaskId: inherited.rootTaskId, releaseId: inherited.releaseId, requestedReleaseId, activeReleaseIds: [], requireIntent: false })
    return 'releaseId' in inherited ? inherited.releaseId : null
  }
  if (!requestedReleaseId) return null
  const state = releases.readReleaseStateSync(sqlite, requestedReleaseId)
  if (!state) throw new releases.ReleaseError('RELEASE_NOT_FOUND', `Release not found: ${requestedReleaseId}`)
  if (state === 'released') throw new releases.ReleaseError('RELEASE_SCOPE_LOCKED', `Release ${requestedReleaseId} is released; its scope is frozen.`, { releaseId: requestedReleaseId })
  return requestedReleaseId
}

async function resolveCreateReleaseIdAsync(
  deps: TasksCrudDeps,
  pool: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> },
  taskId: string,
  metadata: Record<string, unknown> | undefined,
  requestedReleaseId: string | null | undefined
): Promise<string | null> {
  const inherited = await releases.resolveInheritedReleaseAsync(taskId, metadata, (id) => deps.getTaskByIdAsync(id))
  if (inherited) {
    const state = 'releaseId' in inherited && inherited.releaseId ? await releases.readReleaseStateAsync(pool, inherited.releaseId) : null
    releases.assertInheritedReleaseWritable(taskId, inherited, state)
    if ('releaseId' in inherited) assertDeclaredReleaseScope({ taskId, rootTaskId: inherited.rootTaskId, releaseId: inherited.releaseId, requestedReleaseId, activeReleaseIds: [], requireIntent: false })
    return 'releaseId' in inherited ? inherited.releaseId : null
  }
  if (!requestedReleaseId) return null
  const state = await releases.readReleaseStateAsync(pool, requestedReleaseId)
  if (!state) throw new releases.ReleaseError('RELEASE_NOT_FOUND', `Release not found: ${requestedReleaseId}`)
  if (state === 'released') throw new releases.ReleaseError('RELEASE_SCOPE_LOCKED', `Release ${requestedReleaseId} is released; its scope is frozen.`, { releaseId: requestedReleaseId })
  return requestedReleaseId
}

interface ReparentReleasePlan {
  releaseId: string | null
  subtreeIds: string[]
}

function planReparentReleaseSync(
  deps: TasksCrudDeps,
  current: TaskRecord,
  nextMetadata: Record<string, unknown> | undefined
): ReparentReleasePlan | null {
  if (!releases.hierarchyKeysChanged(current.metadata, nextMetadata)) return null
  const inherited = releases.resolveInheritedReleaseSync(current.id, nextMetadata, (id) => deps.getTaskById(id))
  if (!inherited) return null
  const sqlite = deps.getAdapter().requireSqlite()
  const state = 'releaseId' in inherited && inherited.releaseId ? releases.readReleaseStateSync(sqlite, inherited.releaseId) : null
  releases.assertInheritedReleaseWritable(current.id, inherited, state)
  const releaseId = 'releaseId' in inherited ? inherited.releaseId : null
  if ((current.releaseId ?? null) === releaseId) return null
  const subtreeIds = releases.subtreeIdsFromRows(current.id, releases.loadListMembershipRowsSync(sqlite, current.listId))
  return { releaseId, subtreeIds: subtreeIds.length > 0 ? subtreeIds : [current.id] }
}

async function planReparentReleaseAsync(
  deps: TasksCrudDeps,
  pool: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> },
  current: TaskRecord,
  nextMetadata: Record<string, unknown> | undefined
): Promise<ReparentReleasePlan | null> {
  if (!releases.hierarchyKeysChanged(current.metadata, nextMetadata)) return null
  const inherited = await releases.resolveInheritedReleaseAsync(current.id, nextMetadata, (id) => deps.getTaskByIdAsync(id))
  if (!inherited) return null
  const state = 'releaseId' in inherited && inherited.releaseId ? await releases.readReleaseStateAsync(pool, inherited.releaseId) : null
  releases.assertInheritedReleaseWritable(current.id, inherited, state)
  const releaseId = 'releaseId' in inherited ? inherited.releaseId : null
  if ((current.releaseId ?? null) === releaseId) return null
  const subtreeIds = releases.subtreeIdsFromRows(current.id, await releases.loadListMembershipRowsAsync(pool, current.listId))
  return { releaseId, subtreeIds: subtreeIds.length > 0 ? subtreeIds : [current.id] }
}

export async function listTaskMetricEventsAsync(deps: TasksCrudDeps, listId: string, asOf: string) {
  return taskGraphRecords.listTaskMetricEventsAsync(deps.taskGraphDeps(), listId, asOf)
}

function requestsSourceIntegration(explicitMetadata: Record<string, unknown> | undefined): boolean {
  return Boolean(explicitMetadata && Object.prototype.hasOwnProperty.call(explicitMetadata, 'sourceIntegration'))
}

function assertWorkspaceAcceptsNewClaim(
  workspaceId: string,
  workspace: Pick<WorkspaceRecord, 'status' | 'operatorHolds'> | null,
  actorFamily: string | undefined
): void {
  const hold = resolveWorkspaceHold(workspace, actorFamily)
  if (!hold) return
  if (hold.workspaceStatus && hold.holds.length === 0) {
    throw new Error(`Workspace ${workspaceId} is in maintenance mode (${hold.workspaceStatus}). New task claims are blocked.`)
  }
  throw new Error(`Workspace ${workspaceId} is held for new work (${describeWorkspaceHold(hold)}). New task claims are blocked until the hold is resumed.`)
}
