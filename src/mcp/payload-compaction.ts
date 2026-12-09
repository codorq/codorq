function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function compactWorkspaceIdentity(workspace: any): Record<string, unknown> | undefined {
  if (!workspace) return undefined
  return {
    id: workspace.id,
    title: workspace.title,
    namespace: workspace.namespace,
    primaryPath: workspace.primaryPath,
    leadAgentId: workspace.leadAgentId
  }
}

export function compactAgentIdentity(agent: any): Record<string, unknown> | undefined {
  if (!agent) return undefined
  return {
    id: agent.id,
    displayName: agent.displayName,
    family: agent.family,
    roles: agent.roles,
    isLead: agent.isLead,
    isLive: agent.isLive,
    status: agent.status,
    sessionId: agent.sessionId,
    model: agent.model || readText(agent.metadata?.model)
  }
}

export function compactBootstrapTask(task: any): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    complexity: task.complexity,
    updatedAt: task.updatedAt,
    assignedAgentId: readText(task.metadata?.assignedAgentId),
    summaryTaskId: readText(task.metadata?.parentSummaryTaskId) || readText(task.metadata?.parentTaskId)
  }
}

export function stripEmptyMcpFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .map((item) => stripEmptyMcpFields(item))
      .filter((item) => item !== undefined) as T
  }
  if (!value || typeof value !== 'object') return value

  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const next = stripEmptyMcpFields(raw)
    if (next === undefined || next === null) continue
    if (typeof next === 'number' && next === 0 && key.endsWith('Total')) continue
    if (Array.isArray(next) && next.length === 0) continue
    if (typeof next === 'object' && Object.keys(next as Record<string, unknown>).length === 0) continue
    out[key] = next
  }
  return out as T
}

export const TASK_UPDATE_RECEIPT_CHANGED_FIELD_CAP = 40

const TASK_UPDATE_RECEIPT_DIFFED_FIELDS = [
  'title', 'description', 'status', 'priority', 'complexity', 'ownerAgent', 'tags'
] as const

function sameJsonValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

function readMetadataRecord(task: any): Record<string, unknown> {
  return task?.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata)
    ? task.metadata as Record<string, unknown>
    : {}
}

export function diffTaskUpdateFields(prior: any, next: any): {
  changed: string[]
  changedTotal: number
  changedTruncated?: true
} {
  const changed: string[] = []
  for (const field of TASK_UPDATE_RECEIPT_DIFFED_FIELDS) {
    if (!sameJsonValue(prior?.[field], next?.[field])) changed.push(field)
  }
  const priorMetadata = readMetadataRecord(prior)
  const nextMetadata = readMetadataRecord(next)
  const metadataKeys = [...new Set([...Object.keys(priorMetadata), ...Object.keys(nextMetadata)])].sort()
  for (const key of metadataKeys) {
    if (!sameJsonValue(priorMetadata[key], nextMetadata[key])) changed.push(`metadata.${key}`)
  }
  const changedTotal = changed.length
  if (changedTotal <= TASK_UPDATE_RECEIPT_CHANGED_FIELD_CAP) return { changed, changedTotal }
  return {
    changed: changed.slice(0, TASK_UPDATE_RECEIPT_CHANGED_FIELD_CAP),
    changedTotal,
    changedTruncated: true
  }
}

function readJiraSyncRequirement(task: any): Record<string, unknown> | null {
  const jiraSync = readMetadataRecord(task).jiraSync
  if (!jiraSync || typeof jiraSync !== 'object' || Array.isArray(jiraSync)) return null
  return jiraSync as Record<string, unknown>
}

/**
 * Surfaces a Jira synchronization requirement on the receipt of the update that created it, and
 * only then: a later update that merely carries the same requirement forward must not keep
 * re-asking, and neither must one that already has an outcome recorded.
 */
function buildJiraSyncActionRequired(prior: any, next: any): Record<string, unknown> | undefined {
  const nextRequirement = readJiraSyncRequirement(next)
  if (!nextRequirement || nextRequirement.required !== true) return undefined
  if (nextRequirement.outcome) return undefined

  const priorRequirement = readJiraSyncRequirement(prior)
  const isNew = !priorRequirement || priorRequirement.requestedAt !== nextRequirement.requestedAt
  if (!isNew) return undefined

  return {
    kind: 'jira_in_progress_sync',
    ticket: nextRequirement.ticket,
    instruction: nextRequirement.instruction,
    reportVia: 'task_update metadata.jiraSync.outcome',
    outcomeStatuses: ['success', 'already_active', 'unavailable', 'failed']
  }
}

export function buildTaskUpdateReceiptForMcp(
  prior: any,
  next: any,
  warnings?: string[],
  scope?: Record<string, unknown>
): Record<string, unknown> {
  const diff = diffTaskUpdateFields(prior, next)
  const metadata = readMetadataRecord(next)
  const receipt = stripEmptyMcpFields({
    taskId: next?.id,
    title: next?.title,
    status: next?.status,
    previousStatus: prior && prior.status !== next?.status ? prior.status : undefined,
    priority: next?.priority,
    complexity: next?.complexity,
    ownerAgent: next?.ownerAgent,
    assignedAgentId: metadata.assignedAgentId,
    assignedDisplayName: metadata.assignedDisplayName,
    blockedReason: metadata.blockedReason,
    updatedAt: next?.updatedAt,
    changedTotal: diff.changedTruncated ? diff.changedTotal : undefined,
    changedTruncated: diff.changedTruncated,
    warnings,
    // A newly written Jira synchronization requirement is an action the caller must take, so it
    // rides on the receipt of the very transition that created it. Without this an agent claiming
    // work the ordinary way never sees it: the receipt omits metadata and nothing in the worker
    // contract mandates a second read (finding 738fba8f).
    actionRequired: buildJiraSyncActionRequired(prior, next),
    scope,
    refs: {
      full: 'task_update detail:"full"',
      task: 'task_get'
    }
  }) as Record<string, unknown>
  // `changed` is the receipt's payload: an empty list must stay visible so callers can
  // tell a no-op update apart from a field the projection happened to omit.
  receipt.changed = diff.changed
  return receipt
}

// capture_checkpoint is called immediately before a compact, so echoing the persisted digest
// back put the whole continuation narrative into the very context window we were trying to
// shrink. The receipt reports what was written and how much of it, never the content itself.
export function buildCheckpointReceiptForMcp(
  input: {
    workspaceId: string
    trigger: string
    activeTaskId?: string
    status?: string
    recentChanges?: string[]
    openBlockers?: string[]
    handoffs?: string[]
    nextSteps?: string[]
    touchedFiles?: string[]
    openQuestions?: string[]
    staleRecoveryNote?: string
  },
  digest: { updatedAt: string },
  perAgentCheckpoint: string,
  actorAgentId?: string
): Record<string, unknown> {
  // zero counts are dropped so persistedCounts reads as "what was written", not a fixed grid
  const count = (list: string[] | undefined) => {
    const n = Array.isArray(list) ? list.filter((entry) => typeof entry === 'string' && entry.trim()).length : 0
    return n > 0 ? n : undefined
  }
  return stripEmptyMcpFields({
    workspaceId: input.workspaceId,
    trigger: input.trigger,
    actorAgentId,
    perAgentCheckpoint,
    activeTaskId: input.activeTaskId,
    status: input.status,
    digestWritten: true,
    updatedAt: digest.updatedAt,
    persistedCounts: {
      recentChanges: count(input.recentChanges),
      openBlockers: count(input.openBlockers),
      handoffs: count(input.handoffs),
      nextSteps: count(input.nextSteps),
      touchedFiles: count(input.touchedFiles),
      openQuestions: count(input.openQuestions),
      staleRecoveryNote: input.staleRecoveryNote ? 1 : undefined
    },
    refs: {
      full: 'capture_checkpoint detail:"full"',
      digest: 'workspace_brief_get',
      agentCheckpoint: 'agent-checkpoint-get --workspace <workspaceId> --agent-id <agentId>'
    }
  }) as Record<string, unknown>
}

export function compactWorkspaceBootstrapForMcp(bootstrap: any, execution: unknown): Record<string, unknown> {
  const assignedToMe = Array.isArray(bootstrap.tasks?.assignedToMe)
    ? bootstrap.tasks.assignedToMe.map(compactBootstrapTask)
    : []
  const myInProgress = assignedToMe.filter((task: any) =>
    task.status === 'in_progress' || task.status === 'review_in_progress' || task.status === 'qa_in_progress'
  )
  const myBlocked = assignedToMe.filter((task: any) => task.status === 'blocked')
  const readyForMyRoles = Object.fromEntries(
    Object.entries(bootstrap.tasks?.readyForMyRoles ?? {}).map(([role, tasks]) => [
      role,
      Array.isArray(tasks) ? tasks.map(compactBootstrapTask) : []
    ])
  )
  const compact: Record<string, unknown> = {
    lite: bootstrap.lite === true,
    workspace: compactWorkspaceIdentity(bootstrap.workspace),
    me: compactAgentIdentity(bootstrap.me),
    lead: compactAgentIdentity(bootstrap.lead),
    tasks: {
      assignedToMe,
      myInProgress,
      myBlocked,
      readyForMyRoles,
      assignedToMeCount: assignedToMe.length,
      myInProgressCount: myInProgress.length,
      myBlockedCount: myBlocked.length,
      readyForMyRolesCount: Object.values(readyForMyRoles)
        .reduce((sum, tasks) => sum + (Array.isArray(tasks) ? tasks.length : 0), 0)
    },
    refs: {
      full: 'workspace_bootstrap detail:"full"',
      work: 'workspace_my_work'
    }
  }
  if (execution) compact.execution = execution
  return stripEmptyMcpFields(compact)
}

export function summarizeWorkspaceBootstrapForMcp(bootstrap: any): Record<string, unknown> {
  const tasks = bootstrap?.tasks ?? {}
  const readyForMyRoles = tasks.readyForMyRoles && typeof tasks.readyForMyRoles === 'object'
    ? tasks.readyForMyRoles
    : {}
  return stripEmptyMcpFields({
    workspaceId: bootstrap?.workspace?.id,
    title: bootstrap?.workspace?.title,
    leadAgentId: bootstrap?.workspace?.leadAgentId ?? bootstrap?.lead?.id,
    meAgentId: bootstrap?.me?.id,
    assignedToMeCount: Array.isArray(tasks.assignedToMe) ? tasks.assignedToMe.length : 0,
    myInProgressCount: Array.isArray(tasks.myInProgress) ? tasks.myInProgress.length : 0,
    myBlockedCount: Array.isArray(tasks.myBlocked) ? tasks.myBlocked.length : 0,
    readyForMyRoles: Object.keys(readyForMyRoles),
    activeAgentCount: bootstrap?.brief?.activeAgentCount,
    liveAgentCount: bootstrap?.brief?.liveAgentCount,
    currentSummaryTask: bootstrap?.brief?.currentSummaryTask,
    blockerCount: bootstrap?.brief?.blockers?.length ?? 0,
    refs: bootstrap?.refs
  })
}

export function summarizeWorkspaceMyWorkForMcp(work: any): Record<string, unknown> {
  return stripEmptyMcpFields({
    operatorLabel: work.operatorLabel,
    displayName: work.displayName,
    operatorOutputReminder: work.operatorOutputReminder,
    assignedToMe: Array.isArray(work.assignedToMe) ? work.assignedToMe.map(compactMyWorkSummaryTask) : undefined,
    myInProgress: Array.isArray(work.myInProgress) ? work.myInProgress.map(compactMyWorkSummaryTask) : undefined,
    myBlocked: Array.isArray(work.myBlocked) ? work.myBlocked.map(compactMyWorkSummaryTask) : undefined,
    readyForMyRoles: Object.keys(work.readyForMyRoles ?? {}),
    openFindingsCount: work.openFindingsTotal,
    recentResultsCount: work.recentResultsTotal,
    channelAttentionCount: work.channelAttentionTotal,
    inboxPendingCount: work.inbox?.pendingCount,
    inboxHasMore: work.inbox?.hasMore === true ? true : undefined,
    refs: {
      full: 'workspace_my_work detail:"full"',
      findings: 'review_finding_list',
      qa: 'qa_result_list'
    }
  })
}

export const TASK_DETAIL_SEMANTIC_METADATA_KEYS = [
  'workspaceId', 'namespace', 'requiredRoles', 'assignedAgentId', 'assignedDisplayName',
  'parentTaskId', 'summaryTaskId', 'isSummaryTask', 'summaryType',
  'acceptanceCriteria', 'testPlan', 'executionHint', 'docRef', 'blockedReason',
  'reportedBy', 'kind', 'taskKind', 'relatedTasks',
  'implementerAgentId', 'reviewBranch', 'reviewCommits', 'handoff', 'reviewInstructions',
  // A family allowlist is a hard routing constraint, so it has to survive the compact read that
  // every agent actually uses. Without it an agent sees requiredRoles, concludes it is eligible,
  // and only the scheduler knows otherwise (task cf8c0779).
  'eligibility', 'releaseIntent', 'openFindingRestorationPending'
]

export function compactTaskDetailForMcp(task: any): Record<string, unknown> {
  if (!task || typeof task !== 'object') return task
  const metadata = task.metadata && typeof task.metadata === 'object' ? task.metadata : {}
  const slimMetadata: Record<string, unknown> = {}
  for (const key of TASK_DETAIL_SEMANTIC_METADATA_KEYS) {
    if (metadata[key] !== undefined) slimMetadata[key] = metadata[key]
  }
  const alert = metadata.openFindingTerminalAlert
  const deliveries = alert && typeof alert === 'object' && !Array.isArray(alert) ? alert.deliveries : undefined
  if (deliveries && typeof deliveries === 'object' && !Array.isArray(deliveries)) {
    const pending = Object.entries(deliveries).filter(([, value]) => value && typeof value === 'object' && (value as any).state === 'pending')
    if (pending.length) slimMetadata.openFindingTerminalAlert = {
      pendingDeliveries: pending.slice(0, 10).map(([findingId, value]) => ({ findingId, attempts: (value as any).attempts, generation: (value as any).generation })),
      pendingTotal: pending.length
    }
  }
  return stripEmptyMcpFields({
    id: task.id,
    listId: task.listId,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    complexity: task.complexity,
    ownerAgent: task.ownerAgent,
    tags: task.tags,
    releaseId: task.releaseId,
    releaseExecution: task.releaseExecution,
    dependsOn: task.dependsOn,
    blockedBy: task.blockedBy,
    isReady: task.isReady,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    metadata: slimMetadata,
    workflow: task.workflow
  })
}

export function compactTaskListItem(item: any): Record<string, unknown> {
  return stripEmptyMcpFields({
    id: item.id,
    title: item.title,
    status: item.status,
    priority: item.priority,
    complexity: item.complexity,
    updatedAt: item.updatedAt,
    kind: item.kind,
    assignedAgentId: item.assignedAgentId,
    ownerAgent: item.ownerAgent
  })
}

export const TASK_DETAIL_ARRAY_SAMPLE_CAP = 10

const TASK_DETAIL_CAPPED_METADATA_ARRAY_KEYS = ['candidateTaskIds', 'preparableTaskIds']

export function capTaskDetailArraysForMcp(task: any): any {
  if (!task || typeof task !== 'object') return task
  const metadata = task.metadata && typeof task.metadata === 'object' ? task.metadata : undefined
  if (!metadata) return task

  let changed = false
  const nextMetadata: Record<string, unknown> = { ...metadata }
  for (const key of TASK_DETAIL_CAPPED_METADATA_ARRAY_KEYS) {
    const value = metadata[key]
    if (Array.isArray(value) && value.length > TASK_DETAIL_ARRAY_SAMPLE_CAP) {
      nextMetadata[key] = value.slice(0, TASK_DETAIL_ARRAY_SAMPLE_CAP)
      nextMetadata[`${key}Total`] = value.length
      nextMetadata[`${key}Truncated`] = true
      changed = true
    }
  }
  if (!changed) return task
  return { ...task, metadata: nextMetadata }
}

// Compact rows exist to be read at a glance and acted on, so they carry the fields an agent
// routes by (id, title, status, priority) and clip the prose. A clipped value ends in the
// marker so the reader can tell it was clipped and reach for task_get / review_finding_list
// rather than assuming they have the whole string.
export const MY_WORK_CLIP_MARKER = '…'
export const MY_WORK_TITLE_CLIP = 110
export const MY_WORK_SUMMARY_TITLE_CLIP = 70
export const MY_WORK_FINDING_TITLE_CLIP = 110
export const MY_WORK_CHANNEL_MESSAGE_CLIP = 140
export const MY_WORK_QA_NOTES_CLIP = 300

// Row caps for the compact check-in. Every capped list keeps its untruncated total alongside it
// (openFindingsTotal, channelAttentionTotal, readyForMyRolesCount) so a capped list can never be
// mistaken for a short one, and assignedToMe / myInProgress are never capped: an agent must always
// see all of its own directly assigned and in-flight work.
export const MY_WORK_ROLE_QUEUE_CAP = 4
export const MY_WORK_FINDINGS_CAP = 3
export const MY_WORK_QA_CAP = 3
export const MY_WORK_CHANNEL_CAP = 5

export function clipMcpText(value: unknown, max: number): unknown {
  if (typeof value !== 'string') return value
  if (value.length <= max) return value
  return `${value.slice(0, max)}${MY_WORK_CLIP_MARKER}`
}

function clipMcpTextList(value: unknown, max: number): unknown {
  if (!Array.isArray(value)) return value
  return value.map((entry) => clipMcpText(entry, max))
}

export function compactMyWorkSummaryTask(task: any): Record<string, unknown> {
  return stripEmptyMcpFields({
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    displayRef: task.displayRef,
    summaryTaskId: task.summaryTaskId,
    summaryTitle: task.summaryTitle,
    blockerTaskIds: task.blockerTaskIds,
    blockerTitles: task.blockerTitles,
    blockerStatuses: task.blockerStatuses
  })
}

// An execution block costs ~275 characters and 7 lines on a row whose routing fields (id, title,
// status, priority) cost ~115, and `recommendedAction` is a long constant sentence repeated
// verbatim on every stalled row. assignedToMe and myInProgress are never capped, so when the
// budget is tight the only way to make own work cheaper is to shed this repeated advisory prose
// rather than the row carrying it. The signals an agent routes by — that a row is stalled, needs
// first evidence, and its classification — survive at every level; the prose is one task_get away.
export type MyWorkExecutionDetail = 'full' | 'compact' | 'flags'

export function compactTaskExecution(
  execution: any,
  detail: MyWorkExecutionDetail = 'full'
): Record<string, unknown> | undefined {
  if (!execution) return undefined
  if (detail === 'flags') {
    return stripEmptyMcpFields({
      needsFirstEvidence: execution.needsFirstEvidence === true ? true : undefined,
      staleInProgress: execution.staleInProgress === true ? true : undefined,
      classification: execution.classification
    })
  }
  return stripEmptyMcpFields({
    inProgressSince: execution.inProgressSince,
    firstWorkEvidenceAt: execution.firstWorkEvidenceAt,
    lastActivityAt: execution.lastActivityAt,
    lastActivityPhase: detail === 'full' ? execution.lastActivityPhase : undefined,
    needsFirstEvidence: execution.needsFirstEvidence === true ? true : undefined,
    staleInProgress: execution.staleInProgress === true ? true : undefined,
    classification: execution.classification,
    recommendedAction: detail === 'full' ? execution.recommendedAction : undefined
  })
}

// displayRef is deliberately absent: it is `<summaryTitle> > <title> (<id>)`, so on a compact
// row it repeats the title, the id and the whole summary title a second time, and it was the
// single largest redundancy in the check-in payload. Callers that need the operator-facing
// reference compose it from title + id (+ summaryTitle), which are all still here. `full` keeps
// displayRef for consumers that read it directly.
export function compactMyWorkTask(
  task: any,
  titleClip: number = MY_WORK_TITLE_CLIP,
  executionDetail: MyWorkExecutionDetail = 'full',
  includeSummaryTitle: boolean = true
): Record<string, unknown> {
  return stripEmptyMcpFields({
    id: task.id,
    title: clipMcpText(task.title, titleClip),
    status: task.status,
    priority: task.priority,
    summaryTaskId: task.summaryTaskId,
    // Every row under one parent repeats the same summary title verbatim, so on the tightest rungs
    // it is the same redundancy displayRef was: summaryTaskId still identifies the parent, and
    // task_get names it. Dropped only when the budget cannot otherwise be met.
    summaryTitle: includeSummaryTitle ? clipMcpText(task.summaryTitle, MY_WORK_SUMMARY_TITLE_CLIP) : undefined,
    blockerTaskIds: task.blockerTaskIds,
    blockerTitles: clipMcpTextList(task.blockerTitles, MY_WORK_SUMMARY_TITLE_CLIP),
    blockerStatuses: task.blockerStatuses,
    execution: compactTaskExecution(task.execution, executionDetail)
  })
}

export function compactMyWorkFinding(finding: any, titleClip: number = MY_WORK_FINDING_TITLE_CLIP): Record<string, unknown> {
  return stripEmptyMcpFields({
    id: finding.id,
    taskId: finding.taskId,
    taskTitle: clipMcpText(finding.taskTitle, MY_WORK_SUMMARY_TITLE_CLIP),
    severity: finding.severity,
    category: finding.category,
    status: finding.status,
    title: clipMcpText(finding.title, titleClip)
  })
}

export function compactMyWorkQa(result: any): Record<string, unknown> {
  return stripEmptyMcpFields({
    id: result.id,
    taskId: result.taskId,
    taskTitle: clipMcpText(result.taskTitle, MY_WORK_SUMMARY_TITLE_CLIP),
    outcome: result.outcome,
    executedChecksCount: result.executedChecksCount,
    failingChecksCount: result.failingChecksCount
  })
}

// Inbox rows are never dropped by a compaction rung: the page is already bounded by the service,
// and dropping a row here would let the cursor acknowledge a body the agent never saw. Only the
// text is clipped, and a clip is announced so the agent knows to read the complete message.
export function compactInboxForMcp(inbox: any, messageClip: number = MY_WORK_CHANNEL_MESSAGE_CLIP): Record<string, unknown> | undefined {
  if (!inbox || typeof inbox !== 'object') return undefined
  const items = Array.isArray(inbox.items) ? inbox.items : []
  return stripEmptyMcpFields({
    items: items.map((row: any) => {
      const message = clipMcpText(row.message, messageClip)
      return stripEmptyMcpFields({
        id: row.id,
        topic: row.topic,
        sender: row.sender,
        timestamp: row.timestamp,
        message,
        truncated: row.truncated === true || message !== row.message ? true : undefined,
        eventType: row.eventType,
        eventTaskId: row.eventTaskId,
        eventStatus: row.eventStatus
      })
    }),
    pendingCount: inbox.pendingCount,
    hasMore: inbox.hasMore === true ? true : undefined,
    scanTruncated: inbox.scanTruncated === true ? true : undefined
  })
}

export function compactChannelAttention(row: any, messageClip: number = MY_WORK_CHANNEL_MESSAGE_CLIP): Record<string, unknown> {
  return stripEmptyMcpFields({
    type: row.type,
    topic: row.topic,
    sender: row.sender,
    message: clipMcpText(row.message, messageClip),
    eventType: row.eventType,
    eventTaskId: row.eventTaskId,
    eventStatus: row.eventStatus,
    pendingCompletion: row.pendingCompletion,
    completionEventId: row.completionEventId
  })
}

interface MyWorkCompactProfile {
  roleQueueCap: number
  findingsCap: number
  qaCap: number
  channelCap: number
  titleClip: number
  messageClip: number
  executionDetail: MyWorkExecutionDetail
  includeSummaryTitle: boolean
}

const MY_WORK_CHANGES_CAP = 25

function compactLeadDeliveryForMcp(work: any): Record<string, unknown> | undefined {
  const lead = work?.leadView
  if (typeof lead?.deliveryInvariant !== 'string') return undefined
  const queue = lead.integrationQueue
  const next = queue?.rows?.find((row: any) => row.taskId === queue.nextWaitingTaskId)
  const progress = lead.releaseProgress
  return stripEmptyMcpFields({
    // First on purpose: a lead acts on the active release before its own (often empty) queue.
    releaseFirst: Array.isArray(progress?.releases) && progress.releases.length
      ? progress.releases.slice(0, 2).map((release: any) => stripEmptyMcpFields({
          release: clipMcpText(release.name, 30),
          releaseId: release.releaseId,
          done: `${release.leafDone}/${release.leafTotal}`,
          stalled: release.stalled,
          counts: release.counts,
          next: stripEmptyMcpFields({
            kind: release.next?.kind,
            taskId: release.next?.taskId,
            owner: release.next?.owner,
            reason: clipMcpText(release.next?.reason, 120)
          })
        }))
      : undefined,
    idleAgents: progress ? progress.idleAgentTotal : undefined,
    idleByRole: progress && Object.keys(progress.idleByRole ?? {}).length ? progress.idleByRole : undefined,
    invariant: clipMcpText(lead.deliveryInvariant, 220),
    acceptedTotal: queue?.total,
    activeTotal: queue?.activeTotal,
    nextWaitingTaskId: queue?.nextWaitingTaskId,
    nextAcceptedCommit: next?.acceptedCommit,
    queueTruncated: queue?.truncated,
    activeReleases: lead.releaseRunway?.activeReleases?.slice(0, 3).map((release: any) => clipMcpText(release.name, 30)),
    backlogOpen: lead.releaseRunway?.scopes?.find((scope: any) => scope.releaseId === null)?.open,
    detailRef: 'workspace_my_work detail:"full"'
  })
}

function shapeWorkspaceMyWorkForMcp(work: any, profile: MyWorkCompactProfile): Record<string, unknown> {
  const row = (task: any) => compactMyWorkTask(task, profile.titleClip, profile.executionDetail, profile.includeSummaryTitle)
  const readyForMyRoles = Object.fromEntries(
    Object.entries(work.readyForMyRoles ?? {}).map(([role, tasks]) => [
      role,
      Array.isArray(tasks) ? tasks.slice(0, profile.roleQueueCap).map(row) : []
    ])
  )
  // On a delta the lists hold only changed rows; the ids of the unchanged rows still count.
  const readyForMyRolesCount = Object.values(work.readyForMyRoles ?? {})
    .reduce((sum: number, tasks) => sum + (Array.isArray(tasks) ? tasks.length : 0), 0)
    + Object.values(work.readyForMyRolesUnchangedIds ?? {})
      .reduce((sum: number, ids) => sum + (Array.isArray(ids) ? ids.length : 0), 0)
  return stripEmptyMcpFields({
    ok: work.ok,
    operatorLabel: work.operatorLabel,
    displayName: work.displayName,
    operatorOutputReminder: work.operatorOutputReminder,
    // A dispatch exclusion must survive every compaction rung: for a guard-blocked
    // agent it is the one field distinguishing "excluded from routing" from "empty
    // queue" (task 857d99a3 AC4), and it only exists while the exclusion holds.
    dispatchability: work.dispatchability,
    leadDelivery: compactLeadDeliveryForMcp(work),
    assignedToMe: Array.isArray(work.assignedToMe) ? work.assignedToMe.map(row) : [],
    assignedToMeUnchangedIds: work.assignedToMeUnchangedIds?.length ? work.assignedToMeUnchangedIds : undefined,
    myInProgress: Array.isArray(work.myInProgress) ? work.myInProgress.map(row) : [],
    myInProgressUnchangedIds: work.myInProgressUnchangedIds?.length ? work.myInProgressUnchangedIds : undefined,
    myBlocked: Array.isArray(work.myBlocked) ? work.myBlocked.map(row) : [],
    myBlockedUnchangedIds: work.myBlockedUnchangedIds?.length ? work.myBlockedUnchangedIds : undefined,
    readyForMyRoles,
    readyForMyRolesUnchangedIds: work.readyForMyRolesUnchangedIds && Object.keys(work.readyForMyRolesUnchangedIds).length ? work.readyForMyRolesUnchangedIds : undefined,
    assignedToMeCount: Array.isArray(work.assignedToMe) ? work.assignedToMe.length : 0,
    myInProgressCount: Array.isArray(work.myInProgress) ? work.myInProgress.length : 0,
    readyForMyRolesCount,
    openFindings: Array.isArray(work.openFindings) ? work.openFindings.slice(0, profile.findingsCap).map((entry: any) => compactMyWorkFinding(entry, profile.titleClip)) : [],
    openFindingsUnchangedIds: work.openFindingsUnchangedIds?.length ? work.openFindingsUnchangedIds : undefined,
    recentResults: Array.isArray(work.recentResults) ? work.recentResults.slice(0, profile.qaCap).map(compactMyWorkQa) : [],
    recentResultsUnchangedIds: work.recentResultsUnchangedIds?.length ? work.recentResultsUnchangedIds : undefined,
    channelAttention: Array.isArray(work.channelAttention) ? work.channelAttention.slice(0, profile.channelCap).map((entry: any) => compactChannelAttention(entry, profile.messageClip)) : [],
    openFindingsTotal: work.openFindingsTotal,
    recentResultsTotal: work.recentResultsTotal,
    channelAttentionTotal: work.channelAttentionTotal,
    inbox: compactInboxForMcp(work.inbox, profile.messageClip),
    nextCursor: work.nextCursor,
    cursorExpired: work.cursorExpired,
    fullResyncRequired: work.fullResyncRequired,
    // Both are answers, not flags: noChange:false is the authoritative "something moved"
    // and is the only thing separating a real delta from an unknown one once the lists
    // have been compacted. Keeping only the true case erased that answer here, before the
    // receipt describer downstream ever saw it (finding 668e5fe5).
    noChange: typeof work.noChange === 'boolean' ? work.noChange : undefined,
    moreChanges: typeof work.moreChanges === 'boolean' ? work.moreChanges : undefined,
    // Already bounded to 100 by the service. Keep every event: both the returned cursor and
    // the lead's remembered cursor cover this entire page. Oversized pages use the existing
    // file-ref delivery path; dropping rows here would silently consume undelivered events.
    changesSinceLastCheck: Array.isArray(work.changesSinceLastCheck) && work.changesSinceLastCheck.length
      ? work.changesSinceLastCheck.map((entry: any) => stripEmptyMcpFields({
          sequence: entry.sequence,
          type: entry.type,
          taskId: entry.taskId,
          agentId: entry.agentId,
          status: entry.payload?.status,
          createdAt: entry.createdAt
        }))
      : undefined,
    refs: {
      full: 'workspace_my_work detail:"full"',
      task: 'task_get',
      findings: 'review_finding_list',
      qa: 'qa_result_list'
    }
  })
}

// A fixed set of caps cannot hold one byte ceiling: an agent registered for three roles carries
// three role lanes and lands ~50% heavier than a single-role agent on the same board. So the caps
// are a starting profile and the payload is re-shaped with progressively tighter ones until it
// fits the routine check-in budget. The first profile is what a normal board produces; the tighter
// ones only engage for agents whose queues genuinely are that busy.
// The last rung bounds the queue projection: an agent with a genuinely huge queue must
// still get a payload that fits, so it clamps titles as well as row counts. Every rung keeps the
// untruncated totals, so even the tightest one cannot make a long queue look short.
const MY_WORK_COMPACT_PROFILES: MyWorkCompactProfile[] = [
  { roleQueueCap: MY_WORK_ROLE_QUEUE_CAP, findingsCap: MY_WORK_FINDINGS_CAP, qaCap: MY_WORK_QA_CAP, channelCap: MY_WORK_CHANNEL_CAP, titleClip: MY_WORK_TITLE_CLIP, messageClip: MY_WORK_CHANNEL_MESSAGE_CLIP, executionDetail: 'full', includeSummaryTitle: true },
  { roleQueueCap: 3, findingsCap: 3, qaCap: 2, channelCap: 4, titleClip: MY_WORK_TITLE_CLIP, messageClip: MY_WORK_CHANNEL_MESSAGE_CLIP, executionDetail: 'full', includeSummaryTitle: true },
  { roleQueueCap: 3, findingsCap: 2, qaCap: 2, channelCap: 3, titleClip: 90, messageClip: 110, executionDetail: 'compact', includeSummaryTitle: true },
  { roleQueueCap: 2, findingsCap: 2, qaCap: 1, channelCap: 2, titleClip: 70, messageClip: 80, executionDetail: 'compact', includeSummaryTitle: true },
  // Floor. One row per lane and one attention row is still a usable check-in - the totals say how
  // much is behind them and refs say which tool pages the rest - and it keeps the ceiling reachable
  // for a board that no amount of clipping would otherwise fit. Own work is still never dropped, so
  // this rung makes own rows cheaper instead: execution blocks fall back to their flags and the
// per-row summary title goes. A complete bounded event page is never shortened to meet this
// target: the existing file-ref delivery path handles its overflow. On a board whose own queue alone exceeds the budget, that repeated
  // prose is the only thing left that can go without hiding a row an agent has to act on.
  { roleQueueCap: 1, findingsCap: 1, qaCap: 1, channelCap: 1, titleClip: 60, messageClip: 60, executionDetail: 'flags', includeSummaryTitle: false }
]

// What the check-in budget actually constrains is the response text the agent reads, and the
// handler produces that by wrapping the payload in {kind:'inline',data:...} and pretty-printing
// the result. That wrapper does not merely prepend a constant: it re-indents every line of the
// payload by two more spaces, so its cost is 2 chars per payload LINE plus ~35, which scales with
// how many rows and fields the payload has rather than with how many characters. A fixed
// percentage allowance cannot express that - a board of many short rows (execution blocks, blocker
// arrays, several findings and channel rows) pays far more envelope than a board of the same byte
// size made of fewer, longer lines. Measuring the payload and hoping the envelope fits is what put
// 5,092 and 5,185 character responses on the live board against a 4,750 payload target. So measure
// exactly what the handler will emit, and keep real headroom under the ceiling instead of a guess.
export const MY_WORK_COMPACT_RESPONSE_CEILING = 5000
export const MY_WORK_COMPACT_RESPONSE_BUDGET = 4800

export function myWorkResponseChars(payload: unknown): number {
  return JSON.stringify({ kind: 'inline', data: payload }, null, 2).length
}

export function compactWorkspaceMyWorkForMcp(work: any): Record<string, unknown> {
  let shaped = shapeWorkspaceMyWorkForMcp(work, MY_WORK_COMPACT_PROFILES[0])
  for (let index = 1; index < MY_WORK_COMPACT_PROFILES.length; index += 1) {
    if (myWorkResponseChars(shaped) <= MY_WORK_COMPACT_RESPONSE_BUDGET) return shaped
    shaped = shapeWorkspaceMyWorkForMcp(work, MY_WORK_COMPACT_PROFILES[index])
  }
  return shaped
}

// `full` stays structurally complete - every row, every id, every status survives, because a
// caller asking for full detail is usually a lead deciding what to route and must not be handed a
// silently shortened list. What it does not need is the same string three times: finding and QA
// rows carry taskTitle AND taskDisplayRef (which is taskTitle + taskId again), and finding prose
// is unbounded. Clipping those is lossless for routing and measurably cheaper.
export const MY_WORK_FULL_TITLE_CLIP = 300
export const MY_WORK_FULL_PROSE_CLIP = 600

function boundFullRow(row: any): any {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  const next: Record<string, unknown> = { ...row }
  delete next.taskDisplayRef
  if (typeof next.title === 'string') next.title = clipMcpText(next.title, MY_WORK_FULL_TITLE_CLIP)
  if (typeof next.taskTitle === 'string') next.taskTitle = clipMcpText(next.taskTitle, MY_WORK_FULL_TITLE_CLIP)
  if (typeof next.detail === 'string') next.detail = clipMcpText(next.detail, MY_WORK_FULL_PROSE_CLIP)
  if (typeof next.proposedFix === 'string') next.proposedFix = clipMcpText(next.proposedFix, MY_WORK_FULL_PROSE_CLIP)
  if (typeof next.notes === 'string') next.notes = clipMcpText(next.notes, MY_WORK_QA_NOTES_CLIP)
  return next
}

export function boundWorkspaceMyWorkFullForMcp(work: any): any {
  if (!work || typeof work !== 'object' || work.ok !== true) return work
  const next: Record<string, unknown> = { ...work }
  if (Array.isArray(work.openFindings)) next.openFindings = work.openFindings.map(boundFullRow)
  if (Array.isArray(work.recentResults)) next.recentResults = work.recentResults.map(boundFullRow)
  if (Array.isArray(work.channelAttention)) {
    next.channelAttention = work.channelAttention.map((row: any) => {
      if (!row || typeof row !== 'object') return row
      return { ...row, message: clipMcpText(row.message, MY_WORK_FULL_PROSE_CLIP) }
    })
  }
  // Inbox bodies stay complete in full detail: this is the authoritative copy of a runtime notice
  // that exists only in the messages table, which channel_read cannot serve. The file-ref
  // envelope bounds an oversized page; clipping happens only in compact detail, flagged there.
  return next
}

/**
 * Semantic description of a my-work read, for the quiet receipt path.
 *
 * Built from the same authoritative read the inline path uses, so this is a second
 * projection of one result rather than a second work-state source. The headline states
 * the counts an agent actually decides on: whether anything is assigned, whether it is
 * already working, whether its roles have pullable work, and whether anyone is asking
 * for its attention. Zero is stated rather than omitted, because "0 assigned" and
 * "assignment unknown" are different answers.
 */
export function describeWorkspaceMyWorkReceipt(work: any): {
  headline: string
  operatorLabel?: string
  displayName?: string
  operatorOutputReminder?: string
  changed?: boolean
  noChange?: boolean
  moreChanges?: boolean
  cursorExpired?: boolean
  fullResyncRequired?: boolean
  outstanding: Record<string, unknown>
  refs: Record<string, unknown>
} {
  const assigned = Array.isArray(work?.assignedToMe) ? work.assignedToMe : []
  const inProgress = Array.isArray(work?.myInProgress) ? work.myInProgress : []
  const blocked = Array.isArray(work?.myBlocked) ? work.myBlocked : []
  const roleReady = work?.readyForMyRoles && typeof work.readyForMyRoles === 'object'
    ? Object.values(work.readyForMyRoles as Record<string, unknown[]>)
        .reduce((sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0), 0)
    : 0
  const attention = Number(work?.channelAttentionTotal ?? work?.channelAttention?.length ?? 0)
  const openFindings = Number(work?.openFindingsTotal ?? 0)
  const inboxPending = Number(work?.inbox?.pendingCount ?? 0)
  const losses = work?.leadView?.unexpectedAgentLoss
  const lossCount = Number(losses?.unresolvedCount ?? 0)

  const parts = [
    `${assigned.length} assigned`,
    `${inProgress.length} in progress`,
    `${roleReady} role-ready`,
    `${attention} attention`,
    // The receipt carries no inbox bodies, and its cursor is withheld below for the same reason:
    // a caller must read the page inline before it can acknowledge it.
    `${inboxPending} unread inbox`
  ]
  if (blocked.length > 0) parts.push(`${blocked.length} blocked`)
  if (openFindings > 0) parts.push(`${openFindings} open findings`)
  if (lossCount > 0) parts.push(`${lossCount} unresolved agent loss incident(s)`)
  // A lead's empty personal queue must never read as "nothing to do" while a release is stalled.
  for (const release of Array.isArray(work?.leadView?.releaseProgress?.releases) ? work.leadView.releaseProgress.releases.slice(0, 2) : []) {
    if (!release.stalled) continue
    parts.push(`release ${String(release.name).slice(0, 30)} stalled at ${release.leafDone}/${release.leafTotal}: next ${release.next?.kind}${release.next?.taskId ? ` ${release.next.taskId}` : ''} (owner ${release.next?.owner})`)
  }

  // Bounded top rows: enough to act without a second call in the common case, capped
  // so a large board cannot reinflate the receipt it exists to keep small.
  const topRows = [...inProgress, ...assigned].slice(0, MY_WORK_RECEIPT_ROW_CAP).map(compactMyWorkSummaryTask)

  // The authoritative contract answers "did anything move" with noChange, not with a
  // `changed` field; deriving it from a field that does not exist reported every
  // check-in as unchanged-unknown. moreChanges must travel too, because a caller that
  // cannot see it stops after one page of a longer delta.
  const noChange = typeof work?.noChange === 'boolean' ? work.noChange : undefined
  return {
    headline: parts.join('; '),
    ...(typeof work?.operatorLabel === 'string' ? { operatorLabel: work.operatorLabel } : {}),
    ...(typeof work?.displayName === 'string' ? { displayName: work.displayName } : {}),
    ...(typeof work?.operatorOutputReminder === 'string' ? { operatorOutputReminder: work.operatorOutputReminder } : {}),
    ...(noChange === undefined ? {} : { noChange, changed: !noChange }),
    ...(work?.moreChanges === true ? { moreChanges: true } : {}),
    ...(work?.cursorExpired === true ? { cursorExpired: true } : {}),
    ...(work?.fullResyncRequired === true ? { fullResyncRequired: true } : {}),
    outstanding: stripEmptyMcpFields({
      leadDelivery: compactLeadDeliveryForMcp(work),
      assignedCount: assigned.length,
      inProgressCount: inProgress.length,
      blockedCount: blocked.length,
      roleReadyCount: roleReady,
      attentionCount: attention,
      inboxPendingCount: inboxPending,
      inboxHasMore: work?.inbox?.hasMore === true ? true : undefined,
      openFindingsCount: openFindings,
      ...(lossCount > 0 ? {
        unexpectedAgentLossCount: lossCount,
        unexpectedAgentLoss: (Array.isArray(losses?.incidents) ? losses.incidents : []).slice(0, 3).map((row: any) => ({
          id: row.id, agentId: row.agentId, displayName: row.displayName,
          ...(row.metadataUnreadable === true ? { metadataUnreadable: true } : {}),
          reason: String(row.reason).slice(0, 160), recovery: row.recovery,
          ownerLeadAgentId: row.ownerLeadAgentId, nextAction: row.nextAction, deadlineAt: row.deadlineAt
        }))
      } : {}),
      topRows,
      topRowsComplete: topRows.length >= assigned.length + inProgress.length,
      nextCursor: inboxPending > 0 ? undefined : work?.nextCursor
    }),
    refs: {
      full: { tool: 'workspace_my_work', args: { detail: 'full' } },
      inbox: { tool: 'workspace_my_work', args: { responseMode: 'inline' } },
      task: { tool: 'task_get' },
      findings: { tool: 'review_finding_list' },
      qa: { tool: 'qa_result_list' }
    }
  }
}

export const MY_WORK_RECEIPT_ROW_CAP = 5
