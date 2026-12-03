import { assertCoreBriefInput } from './brief-input.js'
import { createHash } from 'node:crypto'
import { readWorkflowState, type SummaryWorkflowState } from '../../shared-workflow-state.js'
import { CoreAuthError, type CorePrincipal } from './types.js'
import { currentCorePrincipal, corePrincipalActorView } from './execution-context.js'
import { boundedCoreResponse } from './response-bound.js'
import { listRoleReadyWorkForAgentWithCapabilities, buildWorkspaceQueueContext, selectActiveSummaryTask, type BriefQueuePolicy, type CapabilityPolicyRow } from '../brief-queue-policy.js'
import { buildTaskCriticalityMap, isReleaseEligibleForNewClaim, readRoutingAssignedAgentId, sortTasksForPullOrder } from '../task-visibility.js'
import { isTerminalTaskStatus } from '../../tasks/status.js'
import { coreBriefDispatchDiagnostic } from './briefs.js'
import { channelAttentionPriority, isMessageRelevantToAgent, parseAudienceMetadata } from '../../channel/namespace.js'
import type { CoreBriefContext } from './brief-context.js'
import type { OwnedCoreMemory } from './owned-memory.js'
import type { OwnedCoreCheckpoint, CoreCheckpointPayload } from './owned-checkpoint.js'
import type { MyWorkFindingSignals } from './finding-readers.js'
import type { AgentInstanceRecord } from '../agents-service.js'
import type { TaskGraph, TaskRecord } from '../task-record-types.js'

export interface CoreBriefReadPorts {
  readonly principal: CorePrincipal
  readonly heartbeatTtlMs: number
  readonly queuePolicy: BriefQueuePolicy
  assertCurrent(): void
  checkExternalFence(): void
  readContext(): Promise<CoreBriefContext>
  readRoster(): Promise<AgentInstanceRecord[]>
  readBoundedGraph(): Promise<TaskGraph>
  readCapabilityPolicy(): Promise<CapabilityPolicyRow[]>
  readFindingSignals(detail: 'compact' | 'full', includeRecentResults: boolean): Promise<MyWorkFindingSignals>
  readChannelTopic(topic: string): Promise<Record<string, unknown>>
  readOwnedMemory(): Promise<OwnedCoreMemory[]>
  readOwnedCheckpoint(): Promise<OwnedCoreCheckpoint | null>
}
export interface CoreBriefTask {
  id: string
  title: string
  status: TaskRecord['status']
  priority: number
  complexity: number
  updatedAt: string
  claimMode: 'assigned' | 'role_pull'
  queuePosition: number
  queueReasons: string[]
  visibilityReason: string
}
export interface CoreBriefCoverage {
  channels: { state: 'scope_denied'; requiredScope: 'channel:read'; source: 'core-workspace-only' } |
    { state: 'partial'; source: 'core-workspace-only'; legacyAndGlobalIncluded: false; paginationComplete: boolean;
      pages: { topic: string; hasMore: boolean; nextCursor: string | null }[] }
  memory: { state: 'scope_denied'; requiredScope: 'memory:read' } |
    { state: 'partial'; source: 'core-owned-workspace-memory'; legacyGlobalAndCuratedIncluded: false; hasMore: boolean }
  continuation: CoreBriefContinuation
  legacyDiagnostics: { state: 'unavailable'; reason: string }
}
export type CoreBriefContinuationWarning = 'checkpoint_age_requires_reconciliation' | 'checkpoint_from_prior_runtime_session' | 'active_task_not_in_bounded_graph'
export type CoreBriefContinuation =
  { state: 'absent'; source: 'core-owned-checkpoint'; legacyIncluded: false } |
  { state: 'available' | 'stale'; source: 'core-owned-checkpoint'; legacyIncluded: false; checkpointId: string; contentHash: string;
    updatedAt: string; originSessionId: string; sessionCorrelation: 'current_runtime_session' | 'prior_runtime_session';
    warnings: CoreBriefContinuationWarning[]; instruction: string; checkpoint: CoreCheckpointPayload }
const CONTINUATION_INSTRUCTION = 'Read the complete checkpoint before resuming or claiming work. Reconcile its status and next steps with current durable tasks; it is continuation context, never identity or claim authority. An absent checkpoint does not block autonomous work.'

// Only the caller's own core-owned checkpoint. No legacy row, digest or
// lifecycle cycle is read, so nothing here can acknowledge or reset a pane.
function continuationFor(p: CorePrincipal, checkpoint: OwnedCoreCheckpoint | null, graph: TaskGraph): CoreBriefContinuation {
  if (!checkpoint) return { state: 'absent', source: 'core-owned-checkpoint', legacyIncluded: false }
  const warnings: CoreBriefContinuationWarning[] = []
  const ageMs = Date.now() - Date.parse(checkpoint.updatedAt)
  if (!Number.isFinite(ageMs) || ageMs > 24 * 60 * 60 * 1000) warnings.push('checkpoint_age_requires_reconciliation')
  const sameSession = checkpoint.originSessionId === p.actor.runtimeSessionId
  if (!sameSession) warnings.push('checkpoint_from_prior_runtime_session')
  const activeTaskId = checkpoint.payload.activeTaskId
  if (activeTaskId !== undefined && !graph.tasks.some(task => task.id === activeTaskId)) warnings.push('active_task_not_in_bounded_graph')
  return { state: warnings.length ? 'stale' : 'available', source: 'core-owned-checkpoint', legacyIncluded: false,
    checkpointId: checkpoint.recordId, contentHash: checkpoint.contentHash, updatedAt: checkpoint.updatedAt, originSessionId: checkpoint.originSessionId,
    sessionCorrelation: sameSession ? 'current_runtime_session' : 'prior_runtime_session', warnings, instruction: CONTINUATION_INSTRUCTION,
    checkpoint: { ...checkpoint.payload, touchedFiles: [...checkpoint.payload.touchedFiles], nextSteps: [...checkpoint.payload.nextSteps], openQuestions: [...checkpoint.payload.openQuestions] } }
}
export interface CoreBriefResponse {
  profile: 'core-brief-v1'
  identityMode: 'core-credential'
  workspaceId: string
  namespace: string
  ownAgentId: string
  observedAt: string
  cursorSemantics: 'none-full-view'
  coverage: CoreBriefCoverage
  text: string
  title: string
  displayName: string
  family: string
  roles: string[]
  currentSummaryTask?: { id: string; title: string; status: TaskRecord['status']; workflow?: Pick<SummaryWorkflowState, 'workflow' | 'phase' | 'planStatus' | 'reviewStatus' | 'analysisStatus' | 'executionReady'> }
  blockers: { id: string; title: string }[]
  assignedToMe: CoreBriefTask[]
  myInProgress: CoreBriefTask[]
  myBlocked: CoreBriefTask[]
  releaseHeld: CoreBriefTask[]
  excludedAssigned: (Pick<CoreBriefTask, 'id' | 'title' | 'status' | 'priority' | 'complexity' | 'updatedAt'> & { readOnly: true; reason: string; details?: string })[]
  readyForMyRoles: Record<string, CoreBriefTask[]>
  dispatchability: { excluded: boolean; reason?: string; details?: string }
  findings: MyWorkFindingSignals
  channelAttention?: Record<string, unknown>[]
  channelSelectedPageCount?: number
  ownedMemory?: { reference: string; contentHash: string; kind: OwnedCoreMemory['kind']; state: OwnedCoreMemory['state']; authorAgentId: string; originSessionId: string; excerpt: string; truncated: boolean }[]
}

function deny(): never { throw new CoreAuthError('scope_denied') }
function assertCurrent(ports: CoreBriefReadPorts) {
  if (currentCorePrincipal() !== ports.principal || ports.principal.actor.mode !== 'core-credential' || !Number.isFinite(ports.principal.credentialExpiresAt) || ports.principal.credentialExpiresAt <= Date.now()) throw new CoreAuthError('authentication_required')
  ports.assertCurrent()
  if (!ports.principal.scopes.includes('work:read')) deny()
}
function argsFor(ports: CoreBriefReadPorts, kind: 'my_work' | 'workspace' | 'agent', args: Record<string, unknown>) {
  assertCurrent(ports)
  assertCoreBriefInput(ports.principal, kind === 'my_work' ? 'workspace_my_work' : kind === 'agent' ? 'agent_brief_get' : 'workspace_brief_get', args)
  return { detail: args.detail === 'full' ? 'full' as const : 'compact' as const,
    includeRecentResults: args.detail === 'full' || args.includeRecentResults === true,
    channelLimit: args.detail === 'full' ? typeof args.channelLimit === 'number' ? args.channelLimit : 10 : 5 }
}
function assertGraph(graph: TaskGraph, principal: CorePrincipal) {
  const a = principal.actor
  const listId = `${a.namespace}::workspace-${a.workspaceId}`
  if (!graph.list || graph.list.id !== listId || graph.list.metadata?.workspaceId !== undefined && graph.list.metadata.workspaceId !== a.workspaceId ||
    graph.list.metadata?.namespace !== undefined && graph.list.metadata.namespace !== a.namespace ||
    graph.tasks.length > 256 || graph.dependencies.length > 256 || (graph.releases?.length ?? 0) > 256) deny()
  const ids = new Set<string>()
  for (const task of graph.tasks) {
    if (ids.has(task.id) || task.listId !== listId || task.metadata?.workspaceId !== undefined && task.metadata.workspaceId !== a.workspaceId ||
      task.metadata?.namespace !== undefined && task.metadata.namespace !== a.namespace) deny()
    ids.add(task.id)
  }
  for (const d of graph.dependencies) if (!ids.has(d.taskId) || !ids.has(d.dependsOnTaskId)) deny()
  for (const release of graph.releases ?? []) if (release.workspaceId !== a.workspaceId ||
    release.metadata?.namespace !== undefined && release.metadata.namespace !== a.namespace) deny()
}
async function channels(ports: CoreBriefReadPorts, options: ReturnType<typeof argsFor>, roles: string[]): Promise<{
  coverage: CoreBriefCoverage['channels']; attention?: Record<string, unknown>[]; count?: number
}> {
  const a = ports.principal.actor
  if (!ports.principal.scopes.includes('channel:read')) return { coverage: { state: 'scope_denied', requiredScope: 'channel:read', source: 'core-workspace-only' } }
  const topics = [...new Set(['human', 'tasks', 'instructions', 'lead', `agent/${a.agentId}`, ...roles.map(role => `role/${role}`)])].map(suffix => `workspace/${a.workspaceId}/${suffix}`)
  const pages: { topic: string; hasMore: boolean; nextCursor: string | null }[] = []
  const all: Record<string, unknown>[] = []
  const seen = new Set<string>()
  const now = Date.now()
  for (const topic of topics) {
    const page = await ports.readChannelTopic(topic)
    assertCurrent(ports)
    if (page.ok !== true || page.ownership !== 'core-workspace' || page.workspaceId !== a.workspaceId || page.topic !== topic ||
      typeof page.hasMore !== 'boolean' || !(page.nextCursor === null || typeof page.nextCursor === 'string') ||
      !Array.isArray(page.messages) || page.messages.length > 5) deny()
    pages.push({ topic, hasMore: page.hasMore, nextCursor: page.nextCursor })
    for (const value of page.messages) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) deny()
      const row: Record<string, unknown> = value
      if (row.topic !== topic || typeof row.message !== 'string' || typeof row.timestamp !== 'string' ||
        !Number.isFinite(Date.parse(row.timestamp)) || typeof row.messageId !== 'string' || !row.messageId || typeof row.sender !== 'string' || !row.sender || row.persisted !== true || row.delivered !== false) deny()
      const provenance = row.provenance
      if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) deny()
      const source = provenance as Record<string, unknown>
      if (source.identityMode !== 'core-credential' || source.authorAgentId !== row.sender || typeof source.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(source.contentHash)) deny()
      const metadata = row.metadata
      if (metadata !== undefined && (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))) deny()
      const audience = parseAudienceMetadata(metadata as Record<string, unknown> | undefined)
      if (!isMessageRelevantToAgent(audience, a.agentId, roles)) continue
      const priority = channelAttentionPriority(topic, audience, metadata as Record<string, unknown> | undefined)
      if (Date.parse(row.timestamp) <= now - (priority < 1 ? 24 : 4) * 60 * 60 * 1000 || seen.has(row.messageId)) continue
      seen.add(row.messageId)
      all.push({ ...row, priority })
    }
  }
  all.sort((a, b) => Number(a.priority) - Number(b.priority) || String(b.timestamp).localeCompare(String(a.timestamp)))
  const seenTaskStatus = new Set<string>()
  const deduped = options.detail === 'full' ? all : all.filter(row => {
    const metadata = row.metadata as Record<string, unknown> | undefined
    const taskId = metadata?.taskId
    if (typeof taskId !== 'string' || !taskId) return true
    const status = typeof metadata?.status === 'string' ? metadata.status : typeof metadata?.taskStatus === 'string' ? metadata.taskStatus : typeof metadata?.to === 'string' ? metadata.to : ''
    const key = `${taskId}|${status}`
    if (seenTaskStatus.has(key)) return false
    seenTaskStatus.add(key)
    return true
  })
  const selected = deduped.slice(0, options.channelLimit).map(({ priority: _priority, ...row }) => ({ ...row,
    message: typeof row.message === 'string' && row.message.length > 300 ? `${row.message.slice(0, 300)}... (truncated, see channel_read)` : row.message }))
  return { coverage: { state: 'partial', source: 'core-workspace-only', legacyAndGlobalIncluded: false,
    paginationComplete: pages.every(page => !page.hasMore) && deduped.length === selected.length, pages }, attention: selected, count: deduped.length }
}

async function read(ports: CoreBriefReadPorts, kind: 'my_work' | 'workspace' | 'agent', args: Record<string, unknown>): Promise<CoreBriefResponse> {
  const options = argsFor(ports, kind, args)
  const p = ports.principal
  const graph = await ports.readBoundedGraph()
  assertCurrent(ports)
  assertGraph(graph, p)
  const agents = await ports.readRoster()
  assertCurrent(ports)
  if (agents.length > 256 || new Set(agents.map(agent => agent.id)).size !== agents.length || agents.some(agent => agent.workspaceId !== p.actor.workspaceId)) deny()
  const own = agents.find(agent => agent.id === p.actor.agentId)
  if (!own || own.sessionId !== p.actor.runtimeSessionId || own.family !== p.actor.family) deny()
  const me = corePrincipalActorView(p, own)!
  const capabilities = await ports.readCapabilityPolicy()
  assertCurrent(ports)
  if (capabilities.length > 256) deny()
  const findings = await ports.readFindingSignals(options.detail, options.includeRecentResults)
  assertCurrent(ports)
  const channel = await channels(ports, options, me.roles)
  let memory: CoreBriefResponse['ownedMemory']
  let memoryCoverage: CoreBriefCoverage['memory'] = { state: 'scope_denied', requiredScope: 'memory:read' }
  if (p.scopes.includes('memory:read')) {
    const objects = await ports.readOwnedMemory()
    assertCurrent(ports)
    if (objects.length > 4 || objects.some(row => row.workspaceId !== p.actor.workspaceId || row.namespace !== p.actor.namespace ||
      typeof row.content !== 'string' || row.contentHash !== createHash('sha256').update(row.content).digest('hex') ||
      row.reference !== `core-memory:${row.id}@${row.contentHash}` || !['capture', 'document', 'candidate'].includes(row.kind) ||
      row.state !== (row.kind === 'candidate' ? 'draft' : 'captured') || !row.authorAgentId || !row.originSessionId)) deny()
    memory = objects.slice(0, 3).map(row => ({ reference: row.reference, contentHash: row.contentHash, kind: row.kind, state: row.state,
      authorAgentId: row.authorAgentId, originSessionId: row.originSessionId, excerpt: row.content.slice(0, 300), truncated: row.content.length > 300 }))
    memoryCoverage = { state: 'partial', source: 'core-owned-workspace-memory', legacyGlobalAndCuratedIncluded: false, hasMore: objects.length > 3 }
  }
  const checkpoint = await ports.readOwnedCheckpoint()
  assertCurrent(ports)
  if (checkpoint && (checkpoint.workspaceId !== p.actor.workspaceId || checkpoint.namespace !== p.actor.namespace || checkpoint.agentId !== p.actor.agentId)) deny()
  const continuation = continuationFor(p, checkpoint, graph)
  // Q4 is the last asynchronous context read, immediately before pure policy.
  const context = await ports.readContext()
  assertCurrent(ports)
  if (context.workspace.id !== p.actor.workspaceId || context.workspace.namespace !== p.actor.namespace ||
    context.ownSession.sessionId !== p.actor.runtimeSessionId || context.ownSession.agentId !== p.actor.agentId ||
    context.ownSession.workspaceId !== p.actor.workspaceId || context.ownSession.status !== 'active') deny()
  const diagnostic = coreBriefDispatchDiagnostic(p, context.workspace, context.ownSession, agents, graph.tasks,
    ports.heartbeatTtlMs, context.effectiveFamilyPolicy)
  const ownTasks = sortTasksForPullOrder(graph, graph.tasks.filter(task =>
    (task.metadata?.assignedAgentId || readRoutingAssignedAgentId(task.metadata)) === me.id && !isTerminalTaskStatus(task.status)))
  const eligibleAssigned = ownTasks.filter(isReleaseEligibleForNewClaim)
  const retainDuringExclusion = (task: TaskRecord) => ['in_progress', 'review_in_progress', 'qa_in_progress', 'blocked'].includes(task.status)
  const assigned = diagnostic.reason ? eligibleAssigned.filter(retainDuringExclusion) : eligibleAssigned
  // Excluded not-started assignments are observation only, never claimable queue entries.
  const excludedAssigned = diagnostic.reason ? eligibleAssigned.filter(task => !retainDuringExclusion(task)).map(task => ({
    id: task.id, title: task.title, status: task.status, priority: task.priority, complexity: task.complexity,
    updatedAt: task.updatedAt, readOnly: true as const, reason: diagnostic.reason!, ...(diagnostic.details ? { details: diagnostic.details } : {})
  })) : []
  const held = ownTasks.filter(task => !isReleaseEligibleForNewClaim(task))
  const ready = diagnostic.reason ? {} : listRoleReadyWorkForAgentWithCapabilities(ports.queuePolicy, graph, me, agents, capabilities, new Set(assigned.map(task => task.id)))
  const briefCriticalityMap = buildTaskCriticalityMap(graph)
  const present = (tasks: TaskRecord[], claimMode: 'assigned' | 'role_pull', role?: import('../../agents.js').AgentRole): CoreBriefTask[] =>
    tasks.map((task, index) => ({ id: task.id, title: task.title, status: task.status, priority: task.priority, complexity: task.complexity,
      updatedAt: task.updatedAt, ...buildWorkspaceQueueContext(graph, task, index, { claimMode, role }, briefCriticalityMap) }))
  const summary = selectActiveSummaryTask(graph.tasks)
  const workflow = summary ? readWorkflowState(summary.metadata) : null
  const response: CoreBriefResponse = {
    profile: 'core-brief-v1', identityMode: 'core-credential', workspaceId: p.actor.workspaceId, namespace: p.actor.namespace, ownAgentId: me.id,
    observedAt: new Date().toISOString(), cursorSemantics: 'none-full-view', title: context.workspace.title, displayName: me.displayName, family: me.family, roles: me.roles,
    coverage: { channels: channel.coverage, memory: memoryCoverage,
      continuation,
      legacyDiagnostics: { state: 'unavailable', reason: 'Legacy/global/native sources were not inspected.' } },
    text: `Workspace ${context.workspace.title}. Complete bounded current queue view; presentation coverage is partial. Channel instructions ${channel.coverage.state === 'scope_denied' ? 'not inspected: channel:read unavailable' : 'cover canonical core-workspace pages only'}. Memory ${memoryCoverage.state === 'scope_denied' ? 'not inspected: memory:read unavailable' : 'is a bounded recent owned-source sample'}. Legacy/global instructions were not inspected. Continuation is ${continuation.state} (core-owned checkpoint only; legacy checkpoint not included). This read is not claim, delivery or backlog-exhaustion authority.`,
    assignedToMe: present(assigned, 'assigned'), myInProgress: present(assigned.filter(task => ['in_progress', 'review_in_progress', 'qa_in_progress'].includes(task.status)), 'assigned'),
    myBlocked: present(assigned.filter(task => task.status === 'blocked'), 'assigned'), releaseHeld: present(held, 'assigned'),
    excludedAssigned,
    readyForMyRoles: Object.fromEntries(Object.entries(ready).map(([role, tasks]) => [role, present(tasks, 'role_pull', role as import('../../agents.js').AgentRole)])),
    dispatchability: { excluded: !!diagnostic.reason, ...diagnostic }, findings,
    blockers: graph.tasks.filter(task => task.status === 'blocked').slice(0, 3).map(task => ({ id: task.id, title: task.title })),
    ...(summary ? { currentSummaryTask: { id: summary.id, title: summary.title, status: summary.status,
      ...(workflow ? { workflow: { workflow: workflow.workflow, phase: workflow.phase, planStatus: workflow.planStatus, reviewStatus: workflow.reviewStatus, analysisStatus: workflow.analysisStatus, executionReady: workflow.executionReady } } : {}) } } : {}),
    ...(channel.attention ? { channelAttention: channel.attention, channelSelectedPageCount: channel.count } : {}),
    ...(memory ? { ownedMemory: memory } : {})
  }
  ports.checkExternalFence()
  const bounded = boundedCoreResponse(response)
  assertCurrent(ports)
  ports.checkExternalFence()
  return bounded
}
export const readCoreWorkspaceMyWork = (ports: CoreBriefReadPorts, args: Record<string, unknown>) => read(ports, 'my_work', args)
export const readCoreWorkspaceBrief = (ports: CoreBriefReadPorts, args: Record<string, unknown>) => read(ports, 'workspace', args)
export const readCoreAgentBrief = (ports: CoreBriefReadPorts, args: Record<string, unknown>) => read(ports, 'agent', args)
