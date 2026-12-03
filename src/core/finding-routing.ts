import {
  agentSatisfiesRequiredRoles,
  type AgentRole
} from '../agents.js'
import { createHash } from 'node:crypto'
import type { RuntimeLogger } from '../runtime/logger.js'
import {
  getImpliedRoleForReadyStatus,
  isTerminalTaskStatus,
  type TaskStatus
} from '../tasks/status.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { ReviewFindingRecord } from './findings.js'
import { normalizeAgentRoles, readStringValue } from './metadata-utils.js'
import { resolveWorkspaceHold } from './operator-holds.js'
import type { TaskRecord } from './task-record-types.js'
import type { WorkspaceRecord } from './workspaces.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { LiveEventType } from './event-bus.js'
import { withNamespace } from './task-metadata-merge.js'
import { withFindingStatePostgres, withFindingStateSqlite } from './finding-state-transaction.js'
import * as releases from './releases.js'

export interface FindingRoutingDeps {
  schedulerDisabled: boolean
  namespace: string
  getAdapter(): StorageAdapter
  getTaskById(taskId: string): TaskRecord | null
  listReviewFindings(workspaceId: string, options: { taskId?: string; status?: ReviewFindingRecord['status']; scope?: 'raw' | 'actionable' }): ReviewFindingRecord[]
  insertTaskEventAsync(listId: string, taskId: string, eventType: string, actorAgent?: string, payload?: Record<string, unknown>): Promise<void>
  invalidateCaches(workspaceId: string): void
  publishLiveEvent(type: LiveEventType, workspaceId: string | undefined, payload: Record<string, unknown>): void
  getWorkspaceById(workspaceId: string): WorkspaceRecord | null
  runtimeLogger?: RuntimeLogger
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  listReviewFindingsAsync(
    workspaceId: string,
    options: { taskId?: string; status?: ReviewFindingRecord['status']; scope?: 'raw' | 'actionable' }
  ): Promise<ReviewFindingRecord[]>
  getDispatchableAgentsAsync(workspaceId: string): Promise<{ dispatchable: AgentInstanceRecord[] }>
  filterFixAgentsForTaskAsync(task: TaskRecord, agents: AgentInstanceRecord[]): Promise<AgentInstanceRecord[]>
  getTaskByIdAsync(taskId: string): Promise<TaskRecord | null>
  isTaskReleaseEligibleForNewClaimAsync(taskId: string): Promise<boolean>
  writeSchedulerTaskStateAsync(
    workspaceId: string,
    task: TaskRecord,
    input: {
      status?: TaskStatus
      metadata: Record<string, unknown>
      eventReason: string
      requireReleaseEligibility?: boolean
    }
  ): Promise<boolean>
  upsertSessionAsync(input: unknown): Promise<void>
  addMessageAsync(input: unknown): Promise<void>
  maybeWakeLeadForEventAsync(workspaceId: string, eventDetails: string, taskId?: string): void
  recordSchedulerWakeAsync(input: {
    workspaceId: string
    kind: 'sent' | 'deduped' | 'retried' | 'escalated' | 'skipped' | 'heartbeat' | 'held' | 'attention'
    title: string
    agent: AgentInstanceRecord
    target?: string
    reason: string
    taskId?: string
  }): Promise<void>
  maybeEmitTaskAssignmentInstructionAsync(input: {
    workspaceId: string
    taskId: string
    title: string
    assignedAgentId: string
    actorAgent: string
    requiredRoles: string[]
  }): Promise<void>
  maybeWakeAssignedAgentForTaskAsync(
    task: Pick<TaskRecord, 'id' | 'title' | 'status' | 'metadata'>,
    reason: 'task_created' | 'task_updated'
  ): Promise<void>
}

export type OpenFindingFixAgentInput = {
  workspaceId: string
  requiredRoles: AgentRole[]
  responsibleAgentId?: string
  currentAssignedAgentId?: string
  findingAuthorAgentIds?: string[]
  workspaceLeadAgentId?: string | null
  dispatchableAgents: AgentInstanceRecord[]
}

export type OpenFindingLeadAttentionInput = {
  workspaceId: string
  task: TaskRecord
  finding: ReviewFindingRecord
  reason: 'terminal_task' | 'no_fix_agent' | 'unsupported_status'
}

export type OpenFindingRouteInput = {
  workspaceId: string
  task: TaskRecord
  finding: ReviewFindingRecord
  dispatchableAgents: AgentInstanceRecord[]
  workspaceLeadAgentId?: string | null
  blockingFindings?: ReviewFindingRecord[]
  findingGeneration?: string
}

export type NoSuitableWakeAttentionInput = {
  workspaceId: string
  taskId: string
  title: string
  status: TaskStatus
  role: AgentRole
  agent?: AgentInstanceRecord
  reason?: string
  target?: string
}

/**
 * Whether a finding may be left open without holding the task back.
 *
 * The author's explicit `blocking` flag is authoritative when present. Everything
 * below it is a fallback for findings that predate the flag, or whose author did
 * not set it.
 *
 * That fallback is deliberately narrow, and its narrowness was a live defect
 * (task fdedbe35): it spares a finding only when severity is `low` AND category is
 * `risk` or `test_gap` AND the prose matches a phrase regex. A reviewer who filed
 * an honest medium/design or low/docs follow-up — with the literal word
 * "Non-blocking" as the first word of the detail — had the finding classified as
 * blocking anyway, which flipped an ACCEPT verdict to `changes_required` and
 * reassigned the task to an implementer with nothing to fix. Since
 * `changes_required` cannot reach `ready_for_qa`, the reviewer could not correct
 * it either. The documented escape hatch (`blocking: false`) did not exist in the
 * schema at all; this makes it real, and leaves the heuristic in place only so
 * existing rows keep their current behaviour.
 */
export function isReviewFindingNonBlocking(finding: ReviewFindingRecord): boolean {
  if (finding.status !== 'open') return true
  if (finding.blocking !== undefined) return finding.blocking === false
  if (finding.severity !== 'low') return false
  if (finding.category !== 'risk' && finding.category !== 'test_gap') return false
  const text = [
    finding.title,
    finding.detail,
    finding.proposedFix
  ].filter(Boolean).join(' ')
  return /\b(non[- ]blocking|residual risk|residual|informational|follow[- ]up)\b/i.test(text)
}

export function isDesignOnlyAuditTask(task: TaskRecord): boolean {
  return task.metadata?.designOnly === true || task.metadata?.implementationForbidden === true
}

/**
 * A design-only audit is commissioned to produce findings about the product, so its own output is a
 * set of open findings that no one is supposed to implement under that task. Routing them as defects
 * resets the audit to changes_required on every scheduler pass, which is what forced c419810b into a
 * loop that could only be broken by accepting the findings prematurely.
 *
 * Findings the audit's own implementer filed are its deliverables; a finding filed by anyone else —
 * the reviewer or QA judging the artifact — is a defect in the deliverable and keeps ordinary
 * routing. A lead can also declare deliverables explicitly through `metadata.deliverableFindingIds`
 * when the authorship signal is not enough.
 */
export function isAuditDeliverableFinding(task: TaskRecord, finding: ReviewFindingRecord): boolean {
  if (!isDesignOnlyAuditTask(task)) return false
  const declared = Array.isArray(task.metadata?.deliverableFindingIds)
    ? task.metadata.deliverableFindingIds as unknown[]
    : []
  if (declared.some((entry) => readStringValue(entry) === finding.id)) return true
  return resolveAuditAuthorIds(task).includes(finding.authorAgentId)
}

/**
 * Deliberately narrower than `resolveFindingResponsibleImplementerId`: the generic `assignedAgentId`
 * follows the task through review and QA, so treating it as an author would let a reviewer's finding
 * about the artifact pass as one of the artifact's own outputs.
 */
function resolveAuditAuthorIds(task: TaskRecord): string[] {
  const routing = task.metadata?.routing && typeof task.metadata.routing === 'object' && !Array.isArray(task.metadata.routing)
    ? task.metadata.routing as Record<string, unknown>
    : {}
  return [
    readStringValue(task.metadata?.lastImplementerAgentId),
    readStringValue(routing.lastImplementerAgentId),
    readStringValue(task.metadata?.implementationAssignedAgentId),
    readStringValue(routing.implementationAssignedAgentId)
  ].filter((id): id is string => Boolean(id))
}

export function isFindingTaskInWorkspace(task: TaskRecord, workspaceId: string, listId: string): boolean {
  const taskWorkspaceId = readStringValue(task.metadata?.workspaceId)
  if (taskWorkspaceId) return taskWorkspaceId === workspaceId
  return task.listId === listId
}

export function resolveFindingImplementationRoles(task: TaskRecord): AgentRole[] {
  const routing = task.metadata?.routing && typeof task.metadata.routing === 'object' && !Array.isArray(task.metadata.routing)
    ? task.metadata.routing as Record<string, unknown>
    : {}
  const candidates = [
    routing.implementationRequiredRoles,
    task.metadata?.implementationRequiredRoles,
    task.status === 'ready' ? task.metadata?.requiredRoles : undefined
  ]
  for (const candidate of candidates) {
    const roles = normalizeAgentRoles(candidate)
    if (roles.length > 0) return roles
  }
  return ['dev']
}

export function resolveFindingResponsibleImplementerId(task: TaskRecord): string | undefined {
  const routing = task.metadata?.routing && typeof task.metadata.routing === 'object' && !Array.isArray(task.metadata.routing)
    ? task.metadata.routing as Record<string, unknown>
    : {}
  return readStringValue(task.metadata?.lastImplementerAgentId) ||
    readStringValue(routing.lastImplementerAgentId) ||
    readStringValue(task.metadata?.implementationAssignedAgentId) ||
    readStringValue(routing.implementationAssignedAgentId) ||
    readStringValue(task.metadata?.assignedAgentId) ||
    readStringValue(routing.assignedAgentId)
}

function isEligibleFixAgent(agent: AgentInstanceRecord, input: OpenFindingFixAgentInput): boolean {
  if (input.findingAuthorAgentIds?.includes(agent.id)) return false
  if (agent.workspaceId !== input.workspaceId) return false
  if (agent.status !== 'active' && agent.status !== 'idle') return false
  if (agent.metadata?.paused === true) return false
  if (input.workspaceLeadAgentId && agent.id === input.workspaceLeadAgentId) return false
  return agentSatisfiesRequiredRoles(agent.roles, input.requiredRoles)
}

export function selectOpenFindingFixAgent(input: OpenFindingFixAgentInput): AgentInstanceRecord | undefined {
  const eligible = input.dispatchableAgents.filter((agent) => isEligibleFixAgent(agent, input))
  return eligible.find((agent) => agent.id === input.currentAssignedAgentId) ||
    eligible.find((agent) => agent.id === input.responsibleAgentId) || eligible[0]
}

export async function emitOpenFindingLeadAttentionAsync(
  deps: FindingRoutingDeps,
  input: OpenFindingLeadAttentionInput
): Promise<void> {
  const topic = `workspace/${input.workspaceId}/lead`
  const reasonLabel = input.reason === 'terminal_task'
    ? `terminal task status ${input.task.status}`
    : input.reason === 'no_fix_agent'
      ? 'no dispatchable implementation agent'
      : `unsupported task status ${input.task.status}`
  const message = `Open review finding needs lead action: "${input.finding.title}" (${input.finding.id}) on task "${input.task.title}" (${input.task.id}); ${reasonLabel}.`
  await deps.upsertSessionAsync({
    id: topic,
    title: topic,
    agent: 'system',
    metadata: { type: 'instructions', workspaceId: input.workspaceId }
  })
  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: message,
    metadata: {
      type: 'instruction',
      kind: 'open_review_finding_lead_action',
      taskId: input.task.id,
      taskStatus: input.task.status,
      findingId: input.finding.id,
      findingCategory: input.finding.category,
      findingSeverity: input.finding.severity,
      reason: input.reason,
      audience: [{ type: 'role', role: 'lead' }]
    }
  })
  deps.maybeWakeLeadForEventAsync(input.workspaceId, message, input.task.id)
}

// A routing generation is the current set of actionable finding revisions, not a status
// or a single finding id. Reopening or amending a blocker starts fresh correction work.
function findingVersions(findings: ReviewFindingRecord[]): Record<string, string> {
  return Object.fromEntries(findings.map((finding) => [finding.id, finding.updatedAt]))
}

function sameFindingVersions(value: unknown, versions: Record<string, string>): boolean {
  const previous = readRecordValue(value)
  const ids = Object.keys(versions)
  return ids.length > 0 && Object.keys(previous).length === ids.length &&
    ids.every((id) => previous[id] === versions[id])
}

export function findingRestorationFingerprint(metadata: Record<string, unknown>): string {
  const observed = { ...metadata }
  delete observed.openFindingRouting
  // Wake transport bookkeeping is updated by the route's own post-commit wake.
  // It does not establish a new owner or claim and must not block restoration.
  for (const key of ['wakeSubmission', 'wakePendingComposerEscalation', 'wakeBackoff', 'directedWakeRedelivery', 'directedWakeRedeliveryLast', 'schedulerActivity']) {
    delete observed[key]
  }
  return createHash('sha256').update(JSON.stringify(observed)).digest('hex')
}

/** Forget closed blockers so a later reopen starts a fresh generation even in the same clock tick. */
export function pruneFindingCorrectionGeneration(metadata: Record<string, unknown> | undefined, findingId: string, nextGeneration?: string): Record<string, unknown> | undefined {
  if (!metadata) return metadata
  let next = metadata
  for (const key of ['openFindingRouting', 'openFindingVerification']) {
    const marker = readRecordValue(metadata[key])
    const versions = readRecordValue(marker.findingVersions)
    if (!(findingId in versions)) continue
    const remaining = { ...versions }
    delete remaining[findingId]
    const updatedMarker: Record<string, unknown> = { ...marker, findingVersions: remaining }
    if (nextGeneration && marker.findingGeneration) {
      updatedMarker.findingGeneration = nextGeneration
    }
    next = { ...next, [key]: updatedMarker }
  }
  return next
}

/** Keep review discoverable without carrying the old sweep restoration marker into a new round. */
export function withFindingVerificationHandoff(
  current: TaskRecord,
  metadata: Record<string, unknown> | undefined,
  nextStatus: TaskStatus,
  actorAgentId: string | undefined,
  now: string,
  findingGeneration?: string
): Record<string, unknown> | undefined {
  if (!metadata) return metadata
  const next = { ...metadata }
  if (nextStatus === 'changes_required' && current.status !== nextStatus) {
    delete next.openFindingVerification
  }
  if (nextStatus !== 'ready_for_review' || current.status === nextStatus) return next
  const correction = readRecordValue(current.metadata?.openFindingRouting)
  const versions = readRecordValue(correction.findingVersions)
  const evidence = readRecordValue(next.evidence)
  const commit = readStringValue(evidence.commit)
  const manifestSha256 = readStringValue(evidence.manifestSha256)
  const completionPolicy = next.completionPolicy ?? current.metadata?.completionPolicy
  const sealedNonGit = completionPolicy === 'non_git' && manifestSha256 && /^[a-f0-9]{64}$/i.test(manifestSha256)
  delete next.openFindingVerification
  if (current.status === 'in_progress' && actorAgentId &&
    actorAgentId === readStringValue(current.metadata?.assignedAgentId) &&
    Object.keys(versions).length > 0 &&
    !!findingGeneration && /^\d+$/.test(findingGeneration) &&
    readStringValue(correction.findingGeneration) === findingGeneration &&
    ((commit && /^[a-f0-9]{40}$/i.test(commit)) || sealedNonGit)) {
    next.openFindingVerification = {
      findingVersions: versions,
      findingGeneration,
      ...(commit && /^[a-f0-9]{40}$/i.test(commit) ? { commit } : { manifestSha256 }),
      implementerAgentId: actorAgentId,
      submittedAt: now
    }
  }
  delete next.openFindingRouting
  return next
}

/** Independent review can verify a proposed correction, but cannot accept unresolved blockers. */
export function assertNoBlockingFindings(task: TaskRecord, nextStatus: TaskStatus, findings: ReviewFindingRecord[]): void {
  if (nextStatus === task.status || !['ready_for_qa', 'qa_in_progress', 'tested', 'done'].includes(nextStatus)) return
  const blockers = findings.filter((finding) => finding.status === 'open' &&
    !isReviewFindingNonBlocking(finding) && !isAuditDeliverableFinding(task, finding))
  if (blockers.length > 0) {
    throw new Error(`Task ${task.id} cannot enter ${nextStatus} while blocking review findings remain open: ${blockers.map((finding) => finding.id).join(', ')}`)
  }
}

type FindingRoutePlan = {
  task: TaskRecord
  finding: ReviewFindingRecord
  metadata: Record<string, unknown>
  selected?: AgentInstanceRecord
  requiredRoles: AgentRole[]
  fixAgentInput: OpenFindingFixAgentInput
}

export function planOpenFindingRoute(
  input: OpenFindingRouteInput,
  capableAgents: AgentInstanceRecord[],
  namespace: string,
  now: string
): FindingRoutePlan | null {
  const { workspaceId, task, finding } = input
  const versions = findingVersions(input.blockingFindings || [finding])
  const verification = readRecordValue(task.metadata?.openFindingVerification)
  const evidence = readRecordValue(task.metadata?.evidence)
  const verifiedCommit = readStringValue(verification.commit)
  const verifiedManifest = readStringValue(verification.manifestSha256)
  const sameArtifact = verifiedCommit
    ? /^[a-f0-9]{40}$/i.test(verifiedCommit) && verifiedCommit === readStringValue(evidence.commit)
    : task.metadata?.completionPolicy === 'non_git' && !!verifiedManifest && /^[a-f0-9]{64}$/i.test(verifiedManifest) && verifiedManifest === readStringValue(evidence.manifestSha256)
  if ((task.status === 'ready_for_review' || task.status === 'review_in_progress') &&
    !!input.findingGeneration && readStringValue(verification.findingGeneration) === input.findingGeneration &&
    sameFindingVersions(verification.findingVersions, versions) &&
    sameArtifact &&
    readStringValue(verification.implementerAgentId) === readStringValue(task.metadata?.lastImplementerAgentId)) return null
  const requiredRoles = resolveFindingImplementationRoles(task)
  const responsibleAgentId = resolveFindingResponsibleImplementerId(task)
  const existingTaskRouting = task.metadata?.routing && typeof task.metadata.routing === 'object' && !Array.isArray(task.metadata.routing)
    ? task.metadata.routing as Record<string, unknown>
    : {}
  const responsibleDisplayName =
    readStringValue(task.metadata?.lastImplementerDisplayName) ||
    readStringValue(existingTaskRouting.lastImplementerDisplayName) ||
    readStringValue(task.metadata?.implementationAssignedDisplayName) ||
    readStringValue(existingTaskRouting.implementationAssignedDisplayName) ||
    readStringValue(task.metadata?.assignedDisplayName) ||
    readStringValue(existingTaskRouting.assignedDisplayName)
  const currentAssignedAgentId = readStringValue(task.metadata?.assignedAgentId)
  const fixAgentInput: OpenFindingFixAgentInput = {
    workspaceId,
    requiredRoles,
    responsibleAgentId,
    currentAssignedAgentId: ['changes_required', 'qa_failed', 'in_progress'].includes(task.status) ? currentAssignedAgentId : undefined,
    findingAuthorAgentIds: (input.blockingFindings || [finding]).map(item => item.authorAgentId),
    workspaceLeadAgentId: input.workspaceLeadAgentId,
    dispatchableAgents: capableAgents
  }
  const selected = selectOpenFindingFixAgent(fixAgentInput)
  const existingRouting = task.metadata?.openFindingRouting && typeof task.metadata.openFindingRouting === 'object'
    ? task.metadata.openFindingRouting as Record<string, unknown>
    : null
  if (
    task.status === 'changes_required' &&
    !!input.findingGeneration && readStringValue(existingRouting?.findingGeneration) === input.findingGeneration &&
    sameFindingVersions(existingRouting?.findingVersions, versions) &&
    readStringValue(existingRouting?.selectedAgentId) === selected?.id &&
    currentAssignedAgentId === selected?.id
  ) {
    return null
  }
  // The routed fix is already being worked: this finding was routed earlier and a live, eligible
  // implementer now holds the task in_progress. Demoting it again invalidated that claim on every
  // sweep until the finding was marked fixed (task 5fa5ce8e). A claimant that went stale drops out
  // of dispatchableAgents, so routing still recovers the task.
  const activeClaimant = task.status === 'in_progress' && currentAssignedAgentId
    ? capableAgents.find((agent) => agent.id === currentAssignedAgentId)
    : undefined
  if (
    activeClaimant &&
    !!input.findingGeneration && readStringValue(existingRouting?.findingGeneration) === input.findingGeneration &&
    sameFindingVersions(existingRouting?.findingVersions, versions) &&
    isEligibleFixAgent(activeClaimant, fixAgentInput)
  ) {
    return null
  }
  const routing = { ...existingTaskRouting }
  const selectedDisplayName = selected ? (selected.displayName || selected.id) : undefined
  const selectionReason = selected
    ? selected.id === responsibleAgentId
      ? 'responsible_implementer_available'
      : 'replacement_fix_agent_selected'
    : 'no_dispatchable_fix_agent'
  routing.requiredRoles = requiredRoles
  routing.findingRoutedAt = now
  routing.findingId = finding.id
  routing.findingStatus = finding.status
  routing.findingCategory = finding.category
  routing.findingSeverity = finding.severity
  routing.assignedReason = selected
    ? `open review finding ${finding.id} requires implementation follow-up`
    : `open review finding ${finding.id} requires implementation follow-up, but no dispatchable fix agent was available`

  // A second open finding can demote the same task while it is already
  // changes_required from the first. Recording task.status again would overwrite
  // the status the task actually held before any sweep touched it, leaving
  // restoreTaskAfterFindingResolutionAsync able to put it back only to
  // changes_required.
  const priorSweep = task.metadata?.openFindingRouting
  const priorPreviousStatus = priorSweep && typeof priorSweep === 'object' && !Array.isArray(priorSweep)
    ? readStringValue((priorSweep as Record<string, unknown>).previousStatus)
    : undefined
  const statusBeforeAnySweep = task.status === 'changes_required' && priorPreviousStatus
    ? priorPreviousStatus
    : task.status

  const metadata: Record<string, unknown> = {
    ...(task.metadata || {}),
    requiredRoles,
    routing,
    openFindingRouting: {
      at: now,
      findingId: finding.id,
      findingVersions: versions,
      findingGeneration: input.findingGeneration,
      findingTitle: finding.title,
      findingStatus: finding.status,
      findingCategory: finding.category,
      findingSeverity: finding.severity,
      previousStatus: statusBeforeAnySweep,
      nextStatus: 'changes_required',
      responsibleAgentId,
      responsibleDisplayName,
      selectedAgentId: selected?.id,
      selectedDisplayName,
      selectionReason,
      outcome: selected ? 'assigned_to_fix_agent' : 'lead_attention_no_fix_agent'
    }
  }

  delete metadata.openFindingVerification
  // This is a fresh correction assignment, even when the actor and status are unchanged.
  // Idempotent sweeps returned above; an earlier watchdog episode cannot expire this one.
  delete metadata.assignedClaim
  if (selected) {
    metadata.assignedAgentId = selected.id
    metadata.assignedDisplayName = selectedDisplayName
    routing.assignedAgentId = selected.id
    routing.assignedDisplayName = selectedDisplayName
    routing.assignedAt = now
    routing.claimMode = 'open_finding_route'
    routing.implementationAssignedAgentId = selected.id
    routing.implementationAssignedDisplayName = selectedDisplayName
  } else {
    delete metadata.assignedAgentId
    delete metadata.assignedDisplayName
    delete routing.assignedAgentId
    delete routing.assignedDisplayName
  }

  // Pruning may change the marker itself. Any other later metadata edit wins
  // over restoration, including a new claim by the same identity.
  const marker = metadata.openFindingRouting as Record<string, unknown>
  marker.restorationMetadataSha256 = findingRestorationFingerprint(withNamespace(metadata, namespace))

  return { task, finding, metadata, selected, requiredRoles, fixAgentInput }
}

export async function routeOpenFindingToImplementationAsync(
  deps: FindingRoutingDeps,
  input: OpenFindingRouteInput
): Promise<void> {
  const { workspaceId } = input
  const preflightTask = await deps.getTaskByIdAsync(input.task.id)
  if (!preflightTask || !await deps.isTaskReleaseEligibleForNewClaimAsync(preflightTask.id)) return
  const capableAgents = await deps.filterFixAgentsForTaskAsync(preflightTask, input.dispatchableAgents)
  const adapter = deps.getAdapter()
  const samePreflight = (task: TaskRecord) => task.status === preflightTask.status && task.updatedAt === preflightTask.updatedAt &&
    task.complexity === preflightTask.complexity && task.releaseId === preflightTask.releaseId &&
    JSON.stringify(task.metadata || {}) === JSON.stringify(preflightTask.metadata || {})
  const prepare = (task: TaskRecord | null, findings: ReviewFindingRecord[], generation: string): FindingRoutePlan | null => {
    if (!task || !samePreflight(task) || !isFindingTaskInWorkspace(task, workspaceId, `${deps.namespace}::workspace-${workspaceId}`) ||
      isTerminalTaskStatus(task.status) || task.status === 'blocked' || task.status === 'draft') return null
    const blockers = findings.filter((item) => item.status === 'open' && !isReviewFindingNonBlocking(item) && !isAuditDeliverableFinding(task, item))
    const finding = blockers.find((item) => item.id === input.finding.id)
    if (!finding) return null
    return planOpenFindingRoute({ ...input, task, finding, blockingFindings: blockers, findingGeneration: generation }, capableAgents, deps.namespace, new Date().toISOString())
  }
  const releaseGuard = ` AND EXISTS (SELECT 1 FROM tasks t LEFT JOIN releases r ON r.id = t.release_id WHERE t.id = tasks.id AND ${releases.RELEASE_CLAIM_SQL_PREDICATE})`
  const timestamp = (task: TaskRecord) => {
    const observed = Date.parse(task.updatedAt)
    return new Date(Number.isFinite(observed) ? Math.max(Date.now(), observed + 1) : Date.now()).toISOString()
  }
  let plan: FindingRoutePlan | null
  if (adapter.engine === 'sqlite') {
    plan = withFindingStateSqlite(adapter.requireSqlite(), preflightTask.id, (db, generation) => {
      if (resolveWorkspaceHold(deps.getWorkspaceById(workspaceId))) return null
      const current = deps.getTaskById(preflightTask.id)
      const findings = deps.listReviewFindings(workspaceId, { taskId: preflightTask.id, status: 'open', scope: 'raw' })
      const proposal = prepare(current, findings, generation)
      if (!proposal) return null
      const written = db.prepare(`UPDATE tasks SET status = ?, metadata_json = ?, updated_at = ?, last_mcp_session_id = ? WHERE id = ?${releaseGuard}`)
        .run('changes_required', JSON.stringify(withNamespace(proposal.metadata, deps.namespace)), timestamp(proposal.task), 'system:scheduler', proposal.task.id)
      return written.changes === 1 ? proposal : null
    })
  } else {
    plan = await withFindingStatePostgres(adapter.requirePostgres(), preflightTask.id, async (client, generation) => {
      if (resolveWorkspaceHold(await deps.getWorkspaceByIdAsync(workspaceId))) return null
      const current = await deps.getTaskByIdAsync(preflightTask.id)
      const findings = await deps.listReviewFindingsAsync(workspaceId, { taskId: preflightTask.id, status: 'open', scope: 'raw' })
      const proposal = prepare(current, findings, generation)
      if (!proposal) return null
      const written = await client.query(`UPDATE tasks SET status = $1, metadata_json = $2, updated_at = $3, last_mcp_session_id = $4 WHERE id = $5${releaseGuard}`,
        ['changes_required', JSON.stringify(withNamespace(proposal.metadata, deps.namespace)), timestamp(proposal.task), 'system:scheduler', proposal.task.id])
      return written.rowCount === 1 ? proposal : null
    })
  }
  if (!plan) return
  const { task, finding, selected, requiredRoles, fixAgentInput } = plan
  const changes = { ...(task.status !== 'changes_required' ? { status: { from: task.status, to: 'changes_required' } } : {}), metadata: { updated: true } }
  await deps.insertTaskEventAsync(task.listId, task.id, 'task_updated', 'system', {
    ...changes, scheduler: { reason: selected ? 'open_finding_routed_to_fix_agent' : 'open_finding_needs_fix_agent' }
  })
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('task.updated', workspaceId, { taskId: task.id, title: task.title, status: 'changes_required', changes, actorAgentId: null })

  const updated = await deps.getTaskByIdAsync(task.id)
  if (!updated || !await deps.isTaskReleaseEligibleForNewClaimAsync(updated.id)) return
  if (selected) {
    // A successful scheduler CAS is not authority to wake an unrelated newer owner.
    if (readStringValue(updated.metadata?.assignedAgentId) !== selected.id) return
    const fresh = await deps.getDispatchableAgentsAsync(workspaceId)
    const capable = await deps.filterFixAgentsForTaskAsync(updated, fresh.dispatchable)
    if (!capable.some(agent => agent.id === selected.id && isEligibleFixAgent(agent, fixAgentInput))) return
    await deps.recordSchedulerWakeAsync({
      workspaceId,
      kind: 'attention',
      title: task.title,
      agent: selected,
      reason: `open_review_finding_routed:${finding.id}`,
      taskId: task.id
    })
    if (selected.id !== readStringValue(task.metadata?.assignedAgentId)) {
      if (!await deps.isTaskReleaseEligibleForNewClaimAsync(updated.id)) return
      await deps.maybeEmitTaskAssignmentInstructionAsync({
        workspaceId,
        taskId: task.id,
        title: task.title,
        assignedAgentId: selected.id,
        actorAgent: 'system',
        requiredRoles
      })
    }
    if (await deps.isTaskReleaseEligibleForNewClaimAsync(updated.id)) {
      await deps.maybeWakeAssignedAgentForTaskAsync(updated, 'task_updated')
    }
    return
  }

  await emitOpenFindingLeadAttentionAsync(deps, {
    workspaceId,
    task: updated,
    finding,
    reason: 'no_fix_agent'
  })
}

function readRecordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/**
 * Every finding this terminal task has already raised lead attention for.
 *
 * Reads the current `findingIds` set and also the legacy single `findingId`, so a row written by
 * older code is understood on the first sweep after an upgrade rather than re-alerting once more.
 */
export function readAlertedFindingIds(metadata: Record<string, unknown> | undefined): Set<string> {
  const alert = readRecordValue(metadata?.openFindingTerminalAlert)
  const ids = new Set<string>()
  const list = alert.findingIds
  if (Array.isArray(list)) {
    for (const entry of list) {
      const id = readStringValue(entry)
      if (id) ids.add(id)
    }
  }
  const legacy = readStringValue(alert.findingId)
  if (legacy) ids.add(legacy)
  const deliveries = readRecordValue(alert.deliveries)
  for (const [id, value] of Object.entries(deliveries)) {
    if (readStringValue(readRecordValue(value).state) === 'pending') ids.delete(id)
  }
  return ids
}

/**
 * Prunes a resolved/closed finding from the terminal-task alert marker.
 *
 * When a finding leaves open, it must no longer be considered "already alerted"
 * on that terminal task, so that a subsequent reopen legitimately triggers one
 * fresh lead alert. Preserves the initial firstAlertedAt audit timestamp across
 * pruning cycles, and keeps legacy scalar findingId consistent or cleaned up.
 */
export function pruneOpenFindingTerminalAlert(
  metadata: Record<string, unknown> | undefined,
  findingId: string
): Record<string, unknown> | undefined {
  if (!metadata?.openFindingTerminalAlert) return metadata
  const alert = readRecordValue(metadata.openFindingTerminalAlert)
  const existingIds = readAlertedFindingIds(metadata)
  const deliveries = readRecordValue(alert.deliveries)
  for (const [id, value] of Object.entries(deliveries)) {
    if (readStringValue(readRecordValue(value).state) === 'pending') existingIds.add(id)
  }
  if (!existingIds.has(findingId)) return metadata

  const remaining = [...existingIds].filter((id) => id !== findingId).sort()
  const firstAlertedAt = readStringValue(alert.firstAlertedAt) || readStringValue(alert.at) || new Date().toISOString()

  const nextAlert: Record<string, unknown> = {
    ...alert,
    findingIds: remaining,
    firstAlertedAt
  }
  if (findingId in deliveries) {
    const remainingDeliveries = { ...deliveries }
    delete remainingDeliveries[findingId]
    nextAlert.deliveries = remainingDeliveries
  }

  if (remaining.length > 0) {
    if (readStringValue(alert.findingId) === findingId) {
      nextAlert.findingId = remaining[remaining.length - 1]
    }
  } else {
    delete nextAlert.findingId
    delete nextAlert.findingTitle
  }

  return {
    ...metadata,
    openFindingTerminalAlert: nextAlert
  }
}

async function routeTerminalFindingAttentionAsync(deps: FindingRoutingDeps, workspaceId: string, taskId: string, findingId: string): Promise<void> {
  const adapter = deps.getAdapter()
  const proposal = (task: TaskRecord | null, findings: ReviewFindingRecord[], generation: string) => {
    if (!task || !isTerminalTaskStatus(task.status) || !isFindingTaskInWorkspace(task, workspaceId, `${deps.namespace}::workspace-${workspaceId}`)) return null
    const blockers = findings.filter(item => item.status === 'open' && !isReviewFindingNonBlocking(item) && !isAuditDeliverableFinding(task, item))
    const finding = blockers.find(item => item.id === findingId)
    if (!finding) return null
    const alerted = readAlertedFindingIds(task.metadata)
    if (alerted.has(findingId)) return null
    const existing = readRecordValue(task.metadata?.openFindingTerminalAlert)
    const deliveries = { ...readRecordValue(existing.deliveries) }
    const previousDelivery = readRecordValue(deliveries[findingId])
    const attempts = previousDelivery.state === 'pending' && previousDelivery.generation === generation && typeof previousDelivery.attempts === 'number' ? previousDelivery.attempts : 0
    if (attempts >= 3) return null
    deliveries[findingId] = { state: 'pending', attempts: attempts + 1, generation }
    const ids = new Set(blockers.map(item => item.id))
    const now = new Date().toISOString()
    const metadata = { ...(task.metadata || {}), openFindingTerminalAlert: {
      at: now, findingIds: [...new Set([...alerted, ...Object.keys(deliveries)].filter(id => ids.has(id)).concat(findingId))].sort(),
      findingId, findingTitle: finding.title, taskStatus: task.status,
      firstAlertedAt: readStringValue(existing.firstAlertedAt) || readStringValue(existing.at) || now, deliveries
    } }
    return { task, finding, metadata, generation, attempts: attempts + 1 }
  }
  const timestamp = (task: TaskRecord) => {
    const observed = Date.parse(task.updatedAt)
    return new Date(Number.isFinite(observed) ? Math.max(Date.now(), observed + 1) : Date.now()).toISOString()
  }
  let committed: ReturnType<typeof proposal>
  if (adapter.engine === 'sqlite') {
    committed = withFindingStateSqlite(adapter.requireSqlite(), taskId, (db, generation) => {
      if (resolveWorkspaceHold(deps.getWorkspaceById(workspaceId))) return null
      const next = proposal(deps.getTaskById(taskId), deps.listReviewFindings(workspaceId, { taskId, status: 'open', scope: 'raw' }), generation)
      if (!next) return null
      const result = db.prepare('UPDATE tasks SET metadata_json = ?, updated_at = ?, last_mcp_session_id = ? WHERE id = ?')
        .run(JSON.stringify(withNamespace(next.metadata, deps.namespace)), timestamp(next.task), 'system:scheduler', taskId)
      if (result.changes !== 1) throw new Error('finding_terminal_attention_write_failed')
      return next
    })
  } else {
    committed = await withFindingStatePostgres(adapter.requirePostgres(), taskId, async (client, generation) => {
      if (resolveWorkspaceHold(await deps.getWorkspaceByIdAsync(workspaceId))) return null
      const task = await deps.getTaskByIdAsync(taskId)
      const findings = await deps.listReviewFindingsAsync(workspaceId, { taskId, status: 'open', scope: 'raw' })
      const next = proposal(task, findings, generation)
      if (!next) return null
      const result = await client.query('UPDATE tasks SET metadata_json = $1, updated_at = $2, last_mcp_session_id = $3 WHERE id = $4',
        [JSON.stringify(withNamespace(next.metadata, deps.namespace)), timestamp(next.task), 'system:scheduler', taskId])
      if (result.rowCount !== 1) throw new Error('finding_terminal_attention_write_failed')
      return next
    })
  }
  if (!committed) return
  await deps.insertTaskEventAsync(committed.task.listId, taskId, 'task_updated', 'system', {
    metadata: { updated: true }, scheduler: { reason: 'open_finding_terminal_task_lead_attention' }
  })
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('task.updated', workspaceId, { taskId, title: committed.task.title, status: committed.task.status,
    changes: { metadata: { updated: true } }, actorAgentId: null })
  const latest = await deps.getTaskByIdAsync(taskId)
  if (!latest || !isTerminalTaskStatus(latest.status)) return
  await emitOpenFindingLeadAttentionAsync(deps, { workspaceId, task: latest, finding: committed.finding, reason: 'terminal_task' })
  const receipt = committed
  const deliveredMetadata = (task: TaskRecord | null, generation: string): Record<string, unknown> | null => {
    if (!task || generation !== receipt.generation || !isTerminalTaskStatus(task.status)) return null
    const alert = readRecordValue(task.metadata?.openFindingTerminalAlert)
    const deliveries = { ...readRecordValue(alert.deliveries) }
    const delivery = readRecordValue(deliveries[findingId])
    if (delivery.state !== 'pending' || delivery.attempts !== receipt.attempts || delivery.generation !== generation) return null
    deliveries[findingId] = { ...delivery, state: 'delivered' }
    return { ...(task.metadata || {}), openFindingTerminalAlert: { ...alert, deliveries } }
  }
  if (adapter.engine === 'sqlite') {
    withFindingStateSqlite(adapter.requireSqlite(), taskId, (db, generation) => {
      const metadata = deliveredMetadata(deps.getTaskById(taskId), generation)
      if (metadata) db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), taskId)
    })
  } else {
    await withFindingStatePostgres(adapter.requirePostgres(), taskId, async (client, generation) => {
      const metadata = deliveredMetadata(await deps.getTaskByIdAsync(taskId), generation)
      if (metadata) await client.query('UPDATE tasks SET metadata_json = $1 WHERE id = $2', [JSON.stringify(metadata), taskId])
    })
  }
  deps.invalidateCaches(workspaceId)
}

export async function routeActionableOpenFindingsForWorkspaceAsync(
  deps: FindingRoutingDeps,
  workspaceId: string,
  listId: string
): Promise<void> {
  if (deps.schedulerDisabled) return
  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  if (resolveWorkspaceHold(workspace)) return
  const openFindings = await deps.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'raw' })
  if (openFindings.length === 0) return
  const { dispatchable: dispatchableAgents } = await deps.getDispatchableAgentsAsync(workspaceId)

  for (const finding of openFindings) {
    const task = await deps.getTaskByIdAsync(finding.taskId)
    if (!task) continue
    if (!isFindingTaskInWorkspace(task, workspaceId, listId)) continue
    if (isReviewFindingNonBlocking(finding)) continue
    if (isAuditDeliverableFinding(task, finding)) continue

    if (isTerminalTaskStatus(task.status)) {
      await routeTerminalFindingAttentionAsync(deps, workspaceId, task.id, finding.id)
      continue
    }

    // A blocked task is an explicit hold: its fix agent has recorded that the
    // finding cannot be remediated until the blocker (often operator-owned)
    // clears. Re-routing it to changes_required would erase that signal and
    // restart assigned-not-claimed wake retries in a permanent thrash loop.
    // Routing resumes automatically once the task leaves blocked.
    if (task.status === 'blocked') continue

    if (task.status === 'draft') {
      await emitOpenFindingLeadAttentionAsync(deps, {
        workspaceId,
        task,
        finding,
        reason: 'unsupported_status'
      })
      continue
    }

    await routeOpenFindingToImplementationAsync(deps, {
      workspaceId,
      task,
      finding,
      blockingFindings: openFindings.filter((entry) => entry.taskId === task.id &&
        !isReviewFindingNonBlocking(entry) && !isAuditDeliverableFinding(task, entry)),
      dispatchableAgents,
      workspaceLeadAgentId: workspace?.leadAgentId
    })
  }
}

export async function maybeEmitNoSuitableWakeAttention(
  deps: FindingRoutingDeps,
  input: NoSuitableWakeAttentionInput
): Promise<void> {
  const topic = `workspace/${input.workspaceId}/lead`
  const label = input.agent ? (input.agent.displayName || input.agent.id) : undefined
  const deliveryFailure = input.reason
    ? ` Selected agent ${label || 'unknown-agent'} could not be woken${input.target ? ` at ${input.target}` : ''}: ${input.reason}.`
    : ''
  const message = `Dispatcher wake needed: no suitable bound agent was available for task "${input.title}" (${input.taskId}) in ${input.status} for role ${input.role}.${deliveryFailure}`
  const metadata = {
    type: 'instruction',
    kind: 'dispatcher_no_suitable_agent',
    taskId: input.taskId,
    taskTitle: input.title,
    taskStatus: input.status,
    requiredRole: input.role,
    agentId: input.agent?.id,
    agentDisplayName: label,
    target: input.target,
    deliveryFailureReason: input.reason,
    audience: [{ type: 'role', role: 'lead' as const }]
  }
  try {
    await deps.upsertSessionAsync({
      id: topic,
      title: topic,
      agent: 'system',
      metadata: { type: 'instructions', workspaceId: input.workspaceId }
    })
    await deps.addMessageAsync({
      sessionId: topic,
      role: 'system',
      content: message,
      metadata
    })
    deps.maybeWakeLeadForEventAsync(input.workspaceId, message, input.taskId)
  } catch (error) {
    deps.runtimeLogger?.warn('memory-service', 'no-suitable-wake-attention-failed', {
      taskId: input.taskId,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

/**
 * The open-finding sweep demotes a task to `changes_required` for as long as a
 * blocking finding stays open (`routeOpenFindingToImplementationAsync`). That
 * demotion is automatic and bypasses the transition table through the scheduler
 * write path, so the un-demotion has to be automatic too. `changes_required`
 * exits only to `in_progress`, `blocked` or `cancelled` (src/tasks/status.ts:29),
 * which left a resolved finding with no honest way back: whoever held the task
 * had to file a false `in_progress` claim on finished work, or cancel it.
 *
 * Restores the exact status the sweep recorded in
 * `openFindingRouting.previousStatus`, and only when no blocking finding is open
 * on the task any more. A `changes_required` a reviewer set deliberately carries
 * no sweep record and is therefore never touched.
 *
 * `review_in_progress`/`qa_in_progress` are restored to their claimable queue
 * (`ready_for_review`/`ready_for_qa`) instead of directly, because the demotion
 * that got here (`routeOpenFindingToImplementationAsync`) overwrites the active
 * lane's ownership with the implementation fix agent -- reviving the raw active
 * status verbatim would hand an active review/QA claim to the implementer, not
 * the original reviewer/QA agent, whose liveness is not proven here (finding
 * 668cea18). Falling back to the claimable queue lets normal role-pull/lead
 * dispatch pick a real reviewer or QA agent instead.
 */
const RESTORE_ACTIVE_STAGE_TO_CLAIMABLE_QUEUE: Partial<Record<TaskStatus, TaskStatus>> = {
  review_in_progress: 'ready_for_review',
  qa_in_progress: 'ready_for_qa'
}

export function proposeFindingRestoration(
  task: TaskRecord | null,
  openFindings: ReviewFindingRecord[]
): { status: TaskStatus; metadata: Record<string, unknown>; pending?: boolean } | null {
  if (!task || task.status !== 'changes_required') return null

  const sweepRecord = task.metadata?.openFindingRouting
  if (!sweepRecord || typeof sweepRecord !== 'object' || Array.isArray(sweepRecord)) return null
  const record = sweepRecord as Record<string, unknown>
  if (readStringValue(record.nextStatus) !== 'changes_required') return null
  const previousStatus = readStringValue(record.previousStatus) as TaskStatus | undefined
  if (!previousStatus || previousStatus === 'changes_required' || previousStatus === 'draft') return null
  if (isTerminalTaskStatus(previousStatus)) return null

  const stillBlocking = openFindings.some(
    (finding) => !isReviewFindingNonBlocking(finding) && !isAuditDeliverableFinding(task, finding)
  )
  if (stillBlocking) return null

  const fingerprint = readStringValue(record.restorationMetadataSha256)
  const sameOwner = readStringValue(record.selectedAgentId) === readStringValue(task.metadata?.assignedAgentId)
  if (!fingerprint || fingerprint !== findingRestorationFingerprint(task.metadata || {}) || !sameOwner) {
    const pending = readRecordValue(task.metadata?.openFindingRestorationPending)
    if (readStringValue(pending.reason) === 'task_changed_since_finding_route' && !task.metadata?.openFindingVerification) return null
    const metadata: Record<string, unknown> = { ...(task.metadata || {}), openFindingRestorationPending: {
      reason: 'task_changed_since_finding_route', at: new Date().toISOString(), findingId: readStringValue(record.findingId)
    } }
    delete metadata.openFindingVerification
    return { status: task.status, metadata, pending: true }
  }

  const restoredStatus = RESTORE_ACTIVE_STAGE_TO_CLAIMABLE_QUEUE[previousStatus] || previousStatus

  const metadata: Record<string, unknown> = {
    ...(task.metadata || {}),
    openFindingRestoration: {
      at: new Date().toISOString(),
      restoredFrom: 'changes_required',
      restoredTo: restoredStatus,
      demotedByFindingId: readStringValue(record.findingId),
      demotedAt: readStringValue(record.at)
    }
  }
  delete metadata.openFindingRouting
  delete metadata.openFindingRestorationPending

  if (restoredStatus !== previousStatus) {
    const impliedRole = getImpliedRoleForReadyStatus(restoredStatus)
    const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
      ? { ...(metadata.routing as Record<string, unknown>) }
      : {}
    delete metadata.assignedAgentId
    delete metadata.assignedDisplayName
    delete routing.assignedAgentId
    delete routing.assignedDisplayName
    delete routing.implementationAssignedAgentId
    delete routing.implementationAssignedDisplayName
    delete routing.claimMode
    metadata.requiredRoles = impliedRole ? [impliedRole] : metadata.requiredRoles
    metadata.routing = routing
  }

  return { status: restoredStatus, metadata }
}

export async function restoreTaskAfterFindingResolutionAsync(
  deps: FindingRoutingDeps,
  workspaceId: string,
  taskId: string
): Promise<void> {
  const adapter = deps.getAdapter()
  const initial = await deps.getTaskByIdAsync(taskId)
  if (!initial) return
  const nextTimestamp = (task: TaskRecord) => {
    const observed = Date.parse(task.updatedAt)
    return new Date(Number.isFinite(observed) ? Math.max(Date.now(), observed + 1) : Date.now()).toISOString()
  }
  type Committed = { task: TaskRecord; status: TaskStatus; pending?: boolean }
  let committed: Committed | null
  if (adapter.engine === 'sqlite') {
    committed = withFindingStateSqlite(adapter.requireSqlite(), taskId, (db) => {
      const task = deps.getTaskById(taskId)
      const findings = deps.listReviewFindings(workspaceId, { taskId, status: 'open', scope: 'raw' })
      const proposal = proposeFindingRestoration(task, findings)
      if (!task || !proposal) return null
      const metadata = JSON.stringify(withNamespace(proposal.metadata, deps.namespace))
      const written = db.prepare('UPDATE tasks SET status = ?, metadata_json = ?, updated_at = ?, last_mcp_session_id = ? WHERE id = ?')
        .run(proposal.status, metadata, nextTimestamp(task), 'system:scheduler', task.id)
      if (written.changes !== 1) throw new Error('finding_restoration_write_failed')
      return { task, status: proposal.status, pending: proposal.pending }
    })
  } else {
    committed = await withFindingStatePostgres(adapter.requirePostgres(), taskId, async (client) => {
      const task = await deps.getTaskByIdAsync(taskId)
      const findings = await deps.listReviewFindingsAsync(workspaceId, { taskId, status: 'open', scope: 'raw' })
      const proposal = proposeFindingRestoration(task, findings)
      if (!task || !proposal) return null
      const metadata = JSON.stringify(withNamespace(proposal.metadata, deps.namespace))
      const written = await client.query('UPDATE tasks SET status = $1, metadata_json = $2, updated_at = $3, last_mcp_session_id = $4 WHERE id = $5',
        [proposal.status, metadata, nextTimestamp(task), 'system:scheduler', task.id])
      if (written.rowCount !== 1) throw new Error('finding_restoration_write_failed')
      return { task, status: proposal.status, pending: proposal.pending }
    })
  }
  if (!committed) return
  const { task, status, pending } = committed
  const changes = { ...(status !== task.status ? { status: { from: task.status, to: status } } : {}), metadata: { updated: true } }
  await deps.insertTaskEventAsync(task.listId, task.id, 'task_updated', 'system', {
    ...changes, scheduler: { reason: pending ? 'open_finding_restoration_pending' : 'open_finding_resolved_task_restored' }
  })
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('task.updated', workspaceId, { taskId: task.id, title: task.title, status, changes, actorAgentId: null })
}
