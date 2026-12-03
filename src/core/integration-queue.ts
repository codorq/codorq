import { taskIntegrationPlan } from './integration-plan.js'
import { isReleaseEligibleForNewClaim, isTaskWaitingForHuman, occupiedAgentIdsFromGraph, sortTasksForPullOrder } from './task-visibility.js'
import { readStringValue } from './metadata-utils.js'
import { readInProgressEvidenceWindowMs } from './task-execution-tracking.js'
import type { TaskGraph } from './task-record-types.js'
import { isSummaryTaskMetadata } from './task-stage-routing.js'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export const LEAD_DELIVERY_INVARIANT = 'Read inbound; reconcile release/Backlog and idle owners; verify pickup; advance one accepted SHA on the serial lane while other authorized work continues. Ready/sent/tested is not delivered.'

/** Bounded projection over existing accepted candidates/lane/receipts, never a second scheduler. */
export function buildIntegrationQueue(graph: TaskGraph, options: {
  nowMs: number
  workspaceMetadata?: Record<string, unknown>
  dispatchableOwnerIds?: ReadonlySet<string>
}) {
  const occupied = occupiedAgentIdsFromGraph(graph)
  const tested = graph.tasks.filter(task => task.status === 'tested' && task.metadata?.completionPolicy !== 'non_git')
  const holders = tested.filter(task => Object.keys(record(task.metadata?.integrationLane)).length > 0)
  const ordered = sortTasksForPullOrder(graph, tested)
  // Never lose a held lane behind the bounded backlog slice.
  const all = [...holders, ...ordered.filter(task => !holders.some(holder => holder.id === task.id))]
  const allRows = all.map(task => {
    const metadata = task.metadata
    const plan = taskIntegrationPlan({ ...task, laneHeldByTaskId: holders.find(holder => holder.id !== task.id)?.id })
    const ownerAgentId = readStringValue(metadata?.integrationOwnerAgentId) || readStringValue(metadata?.assignedAgentId)
    const progressAt = readStringValue(record(metadata?.deliveryProgress).at) || readStringValue(record(metadata?.acceptedCandidate).acceptedAt)
    const progressMs = progressAt ? Date.parse(progressAt) : Number.NaN
    const ageSeconds = Number.isFinite(progressMs) ? Math.max(0, Math.floor((options.nowMs - progressMs) / 1000)) : null
    const ownerAvailable = ownerAgentId && options.dispatchableOwnerIds ? options.dispatchableOwnerIds.has(ownerAgentId) : undefined
    const blocker = !plan?.acceptedCommit || !plan.qaResultId ? 'missing_current_qa_acceptance' :
      !ownerAgentId ? 'integration_owner_missing' : ownerAvailable === false ? 'integration_owner_unavailable' :
      occupied.has(ownerAgentId) ? 'integration_owner_occupied' :
      !isReleaseEligibleForNewClaim(task) ? 'release_or_task_hold' : isTaskWaitingForHuman(metadata) ? 'waiting_for_operator' :
      task.blockedBy.length ? 'dependency_open' : plan.blocker
    const stalled = ageSeconds !== null && ageSeconds * 1000 >= readInProgressEvidenceWindowMs(options.workspaceMetadata)
    return {
      taskId: task.id, title: task.title.slice(0, 200), releaseId: task.releaseId ?? null, scope: task.releaseId ? 'release' : 'Backlog',
      nextAction: 'revalidate_owner_claim_and_delivery_authority',
      acceptedCommit: plan?.acceptedCommit, qaResultId: plan?.qaResultId, ownerAgentId,
      laneHeld: holders.some(holder => holder.id === task.id), nextGate: plan?.nextStep ?? 'lead_close',
      blocker, progressAt, ageSeconds, stalled,
      // Stable semantic progress generation, not a continuously changing age or task updatedAt.
      attentionKey: `${task.id}:${plan?.acceptedCommit ?? 'unaccepted'}:${ownerAgentId ?? 'unowned'}:${progressAt ?? 'unknown'}:${plan?.nextStep ?? 'lead_close'}`
    }
  })
  const next = holders.length === 0 ? allRows.find(row => !row.blocker) : undefined
  const waiting = allRows.find(row => !row.laneHeld && (!row.blocker || row.blocker.startsWith('Serial integration lane')))
  const anchored = new Set([...holders.map(task => task.id), next?.taskId, waiting?.taskId])
  const rows = [...allRows.filter(row => anchored.has(row.taskId)), ...allRows.filter(row => !anchored.has(row.taskId))].slice(0, 25)
  return { total: tested.length, truncated: all.length > rows.length, activeTaskIds: holders.slice(0, 25).map(task => task.id), activeTotal: holders.length,
    nextTaskId: next?.taskId, nextWaitingTaskId: waiting?.taskId, selectionAuthority: 'proposal_only_revalidate_existing_claim_guards', rows }
}

export function integrationQueueReasons(queue: ReturnType<typeof buildIntegrationQueue>): string[] {
  return queue.rows.filter(row => row.blocker === 'integration_owner_missing' || row.blocker === 'integration_owner_unavailable' || row.stalled || row.ageSeconds === null)
    .map(row => `integration pending: ${row.attentionKey} ${row.blocker ?? (row.ageSeconds === null ? 'delivery_progress_unobserved' : 'delivery_progress_stalled')}`)
}

export function releaseRunway(graph: TaskGraph) {
  const active = (graph.releases ?? Object.values(graph.releasesById ?? {})).filter(release => release.state === 'active')
  const counts = new Map<string | null, { releaseId: string | null; open: number; readyBeforeActorGates: number; active: number; tested: number }>()
  for (const task of graph.tasks) {
    if (task.status === 'done' || task.status === 'cancelled' || isSummaryTaskMetadata(task.metadata)) continue
    const id = task.releaseId ?? null
    const row = counts.get(id) ?? { releaseId: id, open: 0, readyBeforeActorGates: 0, active: 0, tested: 0 }
    row.open++
    if (task.status === 'ready' && !task.blockedBy.length && task.metadata?.executionReady !== false &&
      isReleaseEligibleForNewClaim(task) && !isTaskWaitingForHuman(task.metadata)) row.readyBeforeActorGates++
    if (['in_progress', 'review_in_progress', 'qa_in_progress'].includes(task.status)) row.active++
    if (task.status === 'tested') row.tested++
    counts.set(id, row)
  }
  const activeIds = new Set(active.map(release => release.id))
  const scopes = [...counts.values()].sort((a, b) => {
    const tier = (id: string | null) => id === null || activeIds.has(id) ? 0 : 1
    return tier(a.releaseId) - tier(b.releaseId) || (a.releaseId ?? '').localeCompare(b.releaseId ?? '')
  })
  return { activeReleases: active.slice(0, 25).map(release => ({ id: release.id, name: release.name })), activeReleaseTotal: active.length,
    scopes: scopes.slice(0, 25), totalScopes: scopes.length, truncated: scopes.length > 25 || active.length > 25,
    authority: 'scope_counts_are_not_actor_admission' }
}
