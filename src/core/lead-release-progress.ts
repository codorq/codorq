import type { buildIntegrationQueue } from './integration-queue.js'
import { readStringValue } from './metadata-utils.js'
import { graphTaskIndex, parentOf } from './releases.js'
import type { TaskGraph, TaskGraphNode } from './task-record-types.js'
import { isSummaryTaskMetadata } from './task-stage-routing.js'
import { isReleaseEligibleForNewClaim, isTaskWaitingForHuman } from './task-visibility.js'

// Release-first reconciliation for the lead's check-in (task 8d01c19f). A read-only projection over
// the graph the check-in already loaded: it never claims, routes or releases anything. Its job is to
// make a stalled release impossible to mistake for an empty personal queue, and to name one
// concrete next action with its owner, or the exact gate that stops it.

export const RELEASE_PROGRESS_STAGES = [
  'tested', 'rework', 'review', 'qa', 'readyClaimable', 'notOpted', 'blocked', 'operatorHeld', 'draft', 'active'
] as const
export type ReleaseProgressStage = (typeof RELEASE_PROGRESS_STAGES)[number]

export type LeadReleaseNextActionKind =
  | 'deliver_tested' | 'close_non_git' | 'route_rework' | 'route_review' | 'route_qa' | 'verify_pickup'
  | 'release_selectively' | 'resolve_blocker' | 'operator_gate' | 'promote_draft' | 'close_release'

export interface LeadReleaseNextAction {
  kind: LeadReleaseNextActionKind
  taskId?: string
  title?: string
  owner: string
  reason: string
}

export interface LeadReleaseProgressRow {
  releaseId: string
  name: string
  executionMode?: string
  leafTotal: number
  leafDone: number
  stalled: boolean
  counts: Partial<Record<ReleaseProgressStage, number>>
  taskIds: Partial<Record<ReleaseProgressStage, string[]>>
  next: LeadReleaseNextAction
}

export interface LeadReleaseProgress {
  releases: LeadReleaseProgressRow[]
  activeReleaseTotal: number
  idleAgents: Array<{ id: string; displayName?: string; roles: string[] }>
  idleAgentTotal: number
  idleByRole: Record<string, number>
  authority: 'projection_only_revalidate_existing_guards'
}

type IntegrationRow = ReturnType<typeof buildIntegrationQueue>['rows'][number]
type LiveAgent = { id: string; displayName?: string; roles?: readonly string[]; assignmentCount: number }

const RELEASE_CAP = 3
const IDS_PER_STAGE = 3
const IDLE_AGENT_CAP = 5
const REASON_CLIP = 160

const clip = (text: string) => text.length > REASON_CLIP ? `${text.slice(0, REASON_CLIP - 1)}…` : text
const assigneeOf = (task: TaskGraphNode) => readStringValue(task.metadata?.assignedAgentId)

function stageOf(task: TaskGraphNode): ReleaseProgressStage | undefined {
  if (isTaskWaitingForHuman(task.metadata) && task.status !== 'tested') return 'operatorHeld'
  switch (task.status) {
    case 'tested': return 'tested'
    case 'changes_required': case 'qa_failed': return 'rework'
    case 'ready_for_review': return 'review'
    case 'ready_for_qa': return 'qa'
    case 'in_progress': case 'review_in_progress': case 'qa_in_progress': return 'active'
    case 'blocked': return 'blocked'
    case 'draft': return 'draft'
    case 'ready':
      if (task.blockedBy.length > 0) return 'blocked'
      return isReleaseEligibleForNewClaim(task) ? 'readyClaimable' : 'notOpted'
    default: return undefined
  }
}

/**
 * The scheduler's wake-failure record is never stage-scoped or cleared, and the recovery that writes
 * it also drops the assignment, so it describes the current stage only while the task is still
 * unassigned and the record is not older than the stage's entry.
 */
function currentRefusals(task: TaskGraphNode): string[] {
  const failure = task.metadata?.lastWakeDeliveryFailure as Record<string, unknown> | undefined
  if (!failure?.candidateRefusals || typeof failure.candidateRefusals !== 'object') return []
  const execution = task.metadata?.execution as { lastTransition?: { at?: unknown } } | undefined
  const stageEnteredAt = Date.parse(readStringValue(execution?.lastTransition?.at) || task.updatedAt)
  const failedAt = Date.parse(readStringValue(failure.at) || '')
  if (!(failedAt >= stageEnteredAt)) return []
  return Object.values(failure.candidateRefusals as Record<string, unknown>).map(String)
}

/** Why a queued stage has not moved: its live assignee owns it; otherwise the lead routes it. */
function dispatchReason(task: TaskGraphNode, liveIds: ReadonlySet<string>): { owner: string; reason: string } {
  const assignee = assigneeOf(task)
  if (assignee && liveIds.has(assignee)) return { owner: assignee, reason: 'assigned; verify the claim or reassign' }
  if (assignee) return { owner: 'lead', reason: `assignee ${assignee} is not live; recover the assignment` }
  const refusals = currentRefusals(task)
  if (refusals.length > 0 && refusals.every((reason) => ['separation_of_duties', 'role_mismatch', 'lead_pane_excluded'].includes(reason))) {
    return { owner: 'lead', reason: `no eligible actor (${[...new Set(refusals)].join(', ')}); grant routing.sodException or add an eligible agent` }
  }
  return { owner: 'lead', reason: 'unassigned; route by role and verify pickup' }
}

function nextActionFor(
  byStage: Map<ReleaseProgressStage, TaskGraphNode[]>,
  integrationById: ReadonlyMap<string, IntegrationRow>,
  liveIds: ReadonlySet<string>,
  idleRoles: ReadonlySet<string>
): LeadReleaseNextAction {
  const first = (stage: ReleaseProgressStage) => byStage.get(stage)?.[0]
  const ref = (task: TaskGraphNode) => ({ taskId: task.id, title: task.title.slice(0, 120) })

  const tested = first('tested')
  if (tested) {
    if (tested.metadata?.completionPolicy === 'non_git') {
      return { kind: 'close_non_git', ...ref(tested), owner: 'lead', reason: 'QA passed; close done with nonGitResultRef' }
    }
    const row = integrationById.get(tested.id)
    return {
      kind: 'deliver_tested', ...ref(tested),
      owner: row?.ownerAgentId ?? 'lead',
      reason: clip(row?.blocker ?? `next delivery gate: ${row?.nextGate ?? 'lead_close'}`)
    }
  }
  const rework = first('rework')
  if (rework) return { kind: 'route_rework', ...ref(rework), ...dispatchReason(rework, liveIds) }
  const review = first('review')
  if (review) return { kind: 'route_review', ...ref(review), ...dispatchReason(review, liveIds) }
  const qa = first('qa')
  if (qa) return { kind: 'route_qa', ...ref(qa), ...dispatchReason(qa, liveIds) }
  const ready = first('readyClaimable')
  if (ready) return { kind: 'verify_pickup', ...ref(ready), ...dispatchReason(ready, liveIds) }
  const notOpted = first('notOpted')
  if (notOpted) {
    return { kind: 'release_selectively', ...ref(notOpted), owner: 'lead', reason: 'ready but outside the release execution policy; opt in with allow_early or keep held' }
  }
  const blocked = first('blocked')
  if (blocked) {
    const reason = readStringValue(blocked.metadata?.blockedReason) ||
      (blocked.blockedBy.length ? `waiting on ${blocked.blockedBy.slice(0, 3).join(', ')}` : 'blocked without a recorded reason')
    return { kind: 'resolve_blocker', ...ref(blocked), owner: 'lead', reason: clip(reason) }
  }
  const draft = first('draft')
  if (draft) {
    const reason = draft.releaseExecution === 'allow_early'
      ? 'allow_early draft; review and promote through the release and workflow gates'
      : 'draft; add acceptance criteria and test plan, then promote or keep parked'
    return { kind: 'promote_draft', ...ref(draft), owner: 'lead', reason: idleRoles.size ? `${reason} (idle: ${[...idleRoles].join(', ')})` : reason }
  }
  const held = first('operatorHeld')
  if (held) {
    const reason = readStringValue(held.metadata?.waitingForHumanReason) || readStringValue(held.metadata?.blockedReason) || 'waiting for operator'
    return { kind: 'operator_gate', ...ref(held), owner: 'operator', reason: clip(reason) }
  }
  return { kind: 'close_release', owner: 'operator', reason: 'no open leaf; confirm delivery receipts and release state' }
}

export function buildLeadReleaseProgress(graph: TaskGraph, options: {
  liveAgents: readonly LiveAgent[]
  leadAgentId?: string
  integrationRows?: readonly IntegrationRow[]
}): LeadReleaseProgress | undefined {
  const active = (graph.releases ?? Object.values(graph.releasesById ?? {}))
    .filter((release) => release.state === 'active')
    .sort((a, b) => a.rank - b.rank)
  if (active.length === 0) return undefined

  const liveIds = new Set(options.liveAgents.map((agent) => agent.id))
  const idle = options.liveAgents.filter((agent) => agent.id !== options.leadAgentId && agent.assignmentCount === 0)
  const idleByRole: Record<string, number> = {}
  for (const agent of idle) for (const role of agent.roles ?? []) idleByRole[role] = (idleByRole[role] ?? 0) + 1
  const idleRoles = new Set(Object.keys(idleByRole))
  const integrationById = new Map((options.integrationRows ?? []).map((row) => [row.taskId, row]))

  const taskById = graphTaskIndex(graph)
  const parentIds = new Set<string>()
  for (const task of graph.tasks) {
    const parentId = parentOf(task, taskById)
    if (parentId) parentIds.add(parentId)
  }
  const isLeaf = (task: TaskGraphNode) =>
    !parentIds.has(task.id) && !isSummaryTaskMetadata(task.metadata) && !task.metadata?.delivery

  const releases = active.slice(0, RELEASE_CAP).map((release): LeadReleaseProgressRow => {
    const byStage = new Map<ReleaseProgressStage, TaskGraphNode[]>()
    let leafTotal = 0
    let leafDone = 0
    for (const task of graph.tasks) {
      if (task.releaseId !== release.id || task.status === 'cancelled' || !isLeaf(task)) continue
      leafTotal += 1
      if (task.status === 'done') { leafDone += 1; continue }
      const stage = stageOf(task)
      if (!stage) continue
      const rows = byStage.get(stage) ?? []
      rows.push(task)
      byStage.set(stage, rows)
    }
    for (const rows of byStage.values()) {
      rows.sort((a, b) => a.priority - b.priority || String(a.updatedAt).localeCompare(String(b.updatedAt)) || a.id.localeCompare(b.id))
    }
    const counts: LeadReleaseProgressRow['counts'] = {}
    const taskIds: LeadReleaseProgressRow['taskIds'] = {}
    for (const stage of RELEASE_PROGRESS_STAGES) {
      const rows = byStage.get(stage)
      if (!rows?.length) continue
      counts[stage] = rows.length
      taskIds[stage] = rows.slice(0, IDS_PER_STAGE).map((task) => task.id)
    }
    return {
      releaseId: release.id,
      name: release.name,
      executionMode: release.executionMode,
      leafTotal,
      leafDone,
      stalled: leafDone < leafTotal && !byStage.has('active'),
      counts,
      taskIds,
      next: nextActionFor(byStage, integrationById, liveIds, idleRoles)
    }
  })

  return {
    releases,
    activeReleaseTotal: active.length,
    idleAgents: idle.slice(0, IDLE_AGENT_CAP).map((agent) => ({ id: agent.id, displayName: agent.displayName, roles: [...(agent.roles ?? [])] })),
    idleAgentTotal: idle.length,
    idleByRole,
    authority: 'projection_only_revalidate_existing_guards'
  }
}
