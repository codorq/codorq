// Read-only projections of durable task evidence. Safe to share with the browser: no DB, Git,
// filesystem or liveness probes. A recorded delivery receipt is historical proof, not a live check.
import { deliveryGateShapeProblems } from './delivery-policy.js'
import { readInProgressExecutionSummary } from './task-execution-tracking.js'
import type { TaskStatus } from '../tasks/status.js'

export interface MetricTask {
  id: string
  status: string
  createdAt?: string
  metadata?: Record<string, unknown>
  isSummaryTask?: boolean
  parentSummaryTaskId?: string
  summaryTaskId?: string
  parentTaskId?: string
}
export interface MetricEvent {
  id: number
  taskId?: string
  eventType: string
  createdAt: string
  payload?: Record<string, unknown>
}
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined
const sameCommit = (left: unknown, right: unknown): boolean => {
  const a = string(left)?.toLowerCase()
  const b = string(right)?.toLowerCase()
  return Boolean(a && b && Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a)))
}
const branch = (value: unknown): string | undefined => {
  const ref = string(value)
  return ref && (ref.startsWith('refs/') ? ref : `refs/heads/${ref}`)
}

function leafTasks<T extends MetricTask>(tasks: readonly T[]): T[] {
  const parents = new Set<string>()
  for (const task of tasks) {
    const metadata = task.metadata
    const parent = task.parentSummaryTaskId || string(metadata?.parentSummaryTaskId) ||
      task.summaryTaskId || string(metadata?.summaryTaskId) || task.parentTaskId || string(metadata?.parentTaskId)
    if (parent && parent !== task.id) parents.add(parent)
  }
  return tasks.filter((task) => !parents.has(task.id) && task.isSummaryTask !== true && task.metadata?.isSummaryTask !== true)
}

export function executableLeaves<T extends MetricTask>(tasks: readonly T[]): T[] {
  return leafTasks(tasks).filter((task) => task.status !== 'cancelled')
}

export type ObservedExecutionState = 'executing' | 'stalled' | 'awaiting_evidence' | 'unobserved'
export function observedExecutionState(task: MetricTask, windowMs: number, nowMs: number): ObservedExecutionState | undefined {
  if (!['in_progress', 'review_in_progress', 'qa_in_progress'].includes(task.status)) return undefined
  let metadata = task.metadata
  if (task.status !== 'in_progress') {
    const execution = record(metadata?.execution)
    const transition = record(execution.lastTransition)
    // Evidence from an earlier implementation/review stage cannot make this claim executing.
    if (transition.to !== task.status || !string(transition.at)) return 'unobserved'
    metadata = { ...metadata, execution: { ...execution, inProgressSince: transition.at } }
  }
  const summary = readInProgressExecutionSummary({ status: 'in_progress' as TaskStatus, metadata }, windowMs, nowMs)
  if (!summary) return 'unobserved'
  if (summary.classification === 'active_working') return 'executing'
  return summary.staleInProgress ? 'stalled' : 'awaiting_evidence'
}

/**
 * Only complete candidate-bound receipts on closed Git work count; legacy done stays unverified.
 * The integration lane is not read: the close requires it and then releases it (task a20748ea).
 */
export function hasRecordedDeliveryProof(task: MetricTask): boolean {
  if (task.status !== 'done') return false
  const metadata = task.metadata
  const accepted = record(metadata?.acceptedCandidate)
  const receipt = record(metadata?.deliveryReceipt)
  const candidate = record(receipt.candidate)
  const integration = record(receipt.integration)
  if (!string(accepted.qaResultId) || accepted.qaResultId !== candidate.qaResultId ||
    !sameCommit(accepted.commit, candidate.commit) || !sameCommit(accepted.commit, record(metadata?.evidence).commit) ||
    !string(integration.targetCommit)) return false
  const policy = record(metadata?.deliveryPolicy)
  const targetRef = branch(policy.targetRef ?? 'main')
  if (branch(integration.targetRef) !== targetRef) return false
  if (integration.method === 'mapped_cherry_pick') {
    const mapping = record(integration.mapping)
    if (!sameCommit(mapping.candidateCommit, accepted.commit) || !string(mapping.integrationCommit) || !string(mapping.approvedBy)) return false
  } else if (integration.method !== 'ancestor') return false
  if (policy.requires !== undefined && !Array.isArray(policy.requires)) return false
  const required = Array.isArray(policy.requires) ? policy.requires : ['push', 'ci']
  if (required.some((gate) => !['push', 'ci', 'deploy', 'package'].includes(String(gate)))) return false
  const push = record(receipt.push)
  if (required.includes('push') || push.state === 'verified') {
    if (push.state !== 'verified' || !string(push.remote) || branch(push.ref) !== targetRef || !sameCommit(push.oid, integration.targetCommit)) return false
  }
  const ci = record(receipt.ci)
  if (required.includes('ci') || ci.state === 'passed') {
    if (ci.state !== 'passed' || !Array.isArray(ci.runRefs) || !ci.runRefs.some((ref) => string(ref)) || !sameCommit(ci.commit, integration.targetCommit)) return false
  }
  if (required.includes('deploy')) {
    const deploy = record(receipt.deploy)
    if (deploy.state !== 'verified' || !string(deploy.target) || !sameCommit(deploy.commit, integration.targetCommit)) return false
  }
  if (required.includes('package')) {
    const pkg = record(receipt.package)
    if (pkg.state !== 'verified' || !string(pkg.version) || !string(pkg.digest)) return false
  }
  const cleanup = record(receipt.cleanup)
  return cleanup.state === 'retired' ? Boolean(string(cleanup.worktreePath)) :
    cleanup.state === 'no_worktree' ? Boolean(string(cleanup.reason) && string(cleanup.approvedBy)) :
    cleanup.state === 'retained' && deliveryGateShapeProblems('cleanup', cleanup, '', undefined).length === 0
}

/**
 * `scopeTaskIds` (a release scope) restricts the counted leaves after leaf detection over the whole
 * graph, like projectFlowKpis, so a container whose children sit outside the scope never becomes a
 * leaf of the scope and Executing/Stalled agree with Progress (task 07705243).
 */
export function projectTaskSnapshot(tasks: readonly MetricTask[], windowMs: number, nowMs: number, scopeTaskIds?: ReadonlySet<string> | null) {
  const leaves = executableLeaves(tasks).filter((task) => !scopeTaskIds || scopeTaskIds.has(task.id))
  const counts = { executing: 0, stalled: 0, awaitingEvidence: 0, unobserved: 0 }
  let lastEvidenceMs = NaN
  // Containers do not execute independently; count only executable leaves in every view.
  for (const task of leaves) {
    const state = observedExecutionState(task, windowMs, nowMs)
    if (state === 'executing') counts.executing += 1
    else if (state === 'stalled') counts.stalled += 1
    else if (state === 'awaiting_evidence') counts.awaitingEvidence += 1
    else if (state === 'unobserved') counts.unobserved += 1
    const execution = record(task.metadata?.execution)
    for (const value of [execution.firstWorkEvidenceAt, execution.lastActivityAt]) {
      const ms = typeof value === 'string' ? Date.parse(value) : NaN
      if (Number.isFinite(ms) && ms <= nowMs && (!Number.isFinite(lastEvidenceMs) || ms > lastEvidenceMs)) lastEvidenceMs = ms
    }
  }
  const recordedComplete = leaves.filter((task) => task.status === 'done').length
  const deliveryProven = leaves.filter(hasRecordedDeliveryProof).length
  return {
    asOf: new Date(nowMs).toISOString(),
    evidenceWindowSeconds: windowMs / 1000,
    ...counts,
    lastEvidenceAt: Number.isFinite(lastEvidenceMs) ? new Date(lastEvidenceMs).toISOString() : undefined,
    leafTotal: leaves.length,
    recordedComplete,
    deliveryProven,
    deliveryUnverified: recordedComplete - deliveryProven,
    tested: leaves.filter((task) => task.status === 'tested').length
  }
}
export type TaskSnapshotMetrics = ReturnType<typeof projectTaskSnapshot>

/**
 * Disjoint current-state stages of executable leaves; together they sum to `leafTotal`. Only
 * `done` is complete: `tested` passed QA but still awaits delivery.
 */
export const FLOW_STAGES = {
  draft: ['draft'],
  ready: ['ready'],
  inProgress: ['in_progress'],
  reviewQa: ['ready_for_review', 'review_in_progress', 'ready_for_qa', 'qa_in_progress'],
  rework: ['changes_required', 'qa_failed'],
  blocked: ['blocked'],
  tested: ['tested'],
  done: ['done']
} as const satisfies Record<string, readonly TaskStatus[]>
export type FlowStage = keyof typeof FLOW_STAGES

/**
 * Status changes, first real work evidence and task creation. Activity pings, scheduler
 * bookkeeping and other no-op row updates do not make a workspace recently active.
 */
function meaningfulActivityMs(task: MetricTask): number {
  const execution = record(task.metadata?.execution)
  const candidates = [string(record(execution.lastTransition).at), task.createdAt]
  if (execution.firstWorkEvidenceSource !== 'task_activity_ping') candidates.push(string(execution.firstWorkEvidenceAt))
  return Math.max(...candidates.map((value) => (value ? Date.parse(value) : NaN)).filter(Number.isFinite), -Infinity)
}

/**
 * `scopeTaskIds` restricts the counted leaves (a release scope) after leaf detection over the whole
 * graph, exactly as the Tasks list does, so a scoped count matches its drilldown.
 */
export function projectFlowKpis(tasks: readonly MetricTask[], scopeTaskIds?: ReadonlySet<string> | null) {
  const allLeaves = leafTasks(tasks).filter((task) => !scopeTaskIds || scopeTaskIds.has(task.id))
  const leaves = allLeaves.filter((task) => task.status !== 'cancelled')
  const stages = Object.fromEntries(Object.keys(FLOW_STAGES).map((stage) => [stage, 0])) as Record<FlowStage, number>
  for (const task of leaves) {
    const stage = (Object.keys(FLOW_STAGES) as FlowStage[]).find((key) => (FLOW_STAGES[key] as readonly string[]).includes(task.status))
    if (stage) stages[stage] += 1
  }
  // A cancelled leaf is not work: it is reported, never counted in the denominator.
  const cancelled = allLeaves.length - leaves.length
  const activityMs = Math.max(...tasks.filter((task) => !scopeTaskIds || scopeTaskIds.has(task.id)).map(meaningfulActivityMs))
  return {
    leafTotal: leaves.length,
    ...stages,
    cancelled,
    /** Undefined when there is no executable leaf, never a false 0%. */
    donePercent: leaves.length ? Math.floor((100 * stages.done) / leaves.length) : undefined,
    lastMeaningfulActivityAt: Number.isFinite(activityMs) ? new Date(activityMs).toISOString() : undefined
  }
}
export type FlowKpis = ReturnType<typeof projectFlowKpis>

/** Event-time metrics over CURRENT membership, not historical membership or receipt delivery. */
export function projectTaskEventMetrics(tasks: readonly MetricTask[], events: readonly MetricEvent[], nowMs: number) {
  const startMs = nowMs - 7 * 24 * 60 * 60 * 1000
  const inWindow = (ms: number) => Number.isFinite(ms) && ms >= startMs && ms <= nowMs
  const cycle: number[] = []
  let cycleExcluded = 0
  const review = { passed: 0, sample: 0, excluded: 0 }
  const qa = { passed: 0, sample: 0, excluded: 0 }
  const byTask = new Map<string, MetricEvent[]>()
  for (const event of events) {
    if (!event.taskId || Date.parse(event.createdAt) > nowMs) continue
    const rows = byTask.get(event.taskId) ?? []
    rows.push(event)
    byTask.set(event.taskId, rows)
  }
  for (const task of executableLeaves(tasks)) {
    const rows = (byTask.get(task.id) ?? []).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id)
    const created = rows.find((event) => event.eventType === 'task_created')
    // A missing creation event leaves the first attempt/start left-censored. Do not invent it.
    const completeOrigin = Boolean(created && Number.isFinite(Date.parse(created.createdAt)) &&
      (!task.createdAt || Math.abs(Date.parse(created.createdAt) - Date.parse(task.createdAt)) < 1000))
    const transitions = rows.filter((event) => event.eventType === 'task_updated' &&
      typeof record(event.payload?.status).from === 'string' && typeof record(event.payload?.status).to === 'string' &&
      record(event.payload?.status).from !== record(event.payload?.status).to)
    const change = (event: MetricEvent) => record(event.payload?.status)
    const done = transitions.filter((event) => change(event).to === 'done').at(-1)
    if (task.status === 'done' && done && inWindow(Date.parse(done.createdAt))) {
      const start = transitions.find((event) => change(event).to === 'in_progress')
      const duration = start ? Date.parse(done.createdAt) - Date.parse(start.createdAt) : NaN
      if (completeOrigin && start && Date.parse(start.createdAt) >= Date.parse(created!.createdAt) && Number.isFinite(duration) && duration >= 0) cycle.push(duration)
      else cycleExcluded += 1
    }
    for (const [stage, pass, fail, result] of [
      ['review_in_progress', ['ready_for_qa'], 'changes_required', review],
      ['qa_in_progress', ['tested', 'done'], 'qa_failed', qa]
    ] as const) {
      const exit = transitions.find((event) => change(event).from === stage && inWindow(Date.parse(event.createdAt)))
      if (!exit) continue
      // Pair this attempt with its entry, never an entry from an already completed older cycle.
      const priorStageChange = transitions.slice(0, transitions.indexOf(exit)).reverse().find((event) =>
        change(event).to === stage || change(event).from === stage)
      const entry = priorStageChange && change(priorStageChange).to === stage ? priorStageChange : undefined
      const to = change(exit).to
      if (!completeOrigin || !entry || transitions.indexOf(entry) >= transitions.indexOf(exit) || (!pass.includes(to as never) && to !== fail)) result.excluded += 1
      else {
        result.sample += 1
        if (pass.includes(to as never)) result.passed += 1
      }
    }
  }
  cycle.sort((a, b) => a - b)
  const median = cycle.length === 0 ? undefined : cycle.length % 2 ? cycle[Math.floor(cycle.length / 2)] :
    (cycle[cycle.length / 2 - 1] + cycle[cycle.length / 2]) / 2
  const rate = (result: typeof review) => ({ ...result, percent: result.sample ? Math.round(100 * result.passed / result.sample) : undefined })
  return {
    asOf: new Date(nowMs).toISOString(), windowStart: new Date(startMs).toISOString(), windowDays: 7,
    source: 'task_events.status', membership: 'current',
    cycle: { sample: cycle.length, excluded: cycleExcluded, medianMs: median, p90Ms: cycle.length ? cycle[Math.ceil(cycle.length * 0.9) - 1] : undefined },
    review: rate(review), qa: rate(qa)
  }
}
