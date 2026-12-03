// Pure classification + shaping logic for the Operator Action/Progress Inbox.
// No React/DOM imports so it can be unit-tested directly under tests/ with
// `node --import tsx --test`. The cockpit component renders the output of
// buildOperatorInbox(); all decisions about what is operator-actionable vs.
// lifecycle progress vs. diagnostic noise live here.

import type { AttentionSignal, AttentionCategory, AttentionSeverity, LiveEvent } from './types.js'
import { SEVERITY_RANK } from './types.js'
import { attentionSignalTaskId, taskEventTitle } from './task-reference.js'

export type InboxClass = 'operator_required' | 'lead_runtime_queue' | 'lifecycle_progress' | 'diagnostics_noise' | 'informational'

// AC5: a list row carries a conclusion, not the whole report. signal.reason
// embeds free-form blockedReason/QA text that regularly runs to paragraphs, and
// the Inspector already renders it in full. Repeating it untruncated in both the
// Attention rail row and the Action Inbox row is what QA failed this task on:
// the same wall of text appeared three times and the operator had to read past
// it to reach the next item.
//
// This bounds the DATA, not the rendered line count — 180 characters is an estimate of about
// three lines at these row widths, and it has not been measured. Characters cannot bound lines,
// so the AC's literal "2-3 lines" is enforced by a companion -webkit-line-clamp on the two row
// classes in web/src/styles.css; the two are complements, not alternatives (finding f83ab418).
// The browser-QA gate (finding 2af3188e) is where the line estimate gets confirmed.
export const ROW_CONCLUSION_MAX_CHARS = 180

// Clips on a word boundary when one falls in the last 40% of the budget, so a
// long first word cannot defeat the cap. The Inspector is the single place that
// still shows the untruncated text.
export function clipRowConclusion(reason: string): string {
  if (reason.length <= ROW_CONCLUSION_MAX_CHARS) return reason
  const hardCut = reason.slice(0, ROW_CONCLUSION_MAX_CHARS)
  const lastSpace = hardCut.lastIndexOf(' ')
  const cut = lastSpace > ROW_CONCLUSION_MAX_CHARS * 0.6 ? hardCut.slice(0, lastSpace) : hardCut
  return `${cut.trimEnd()}…`
}

export type InboxItem = {
  key: string
  klass: InboxClass
  severity: AttentionSeverity
  // AC5 rendering order: title first, then the task link, then action/movement.
  title: string
  subject: { kind: 'task' | 'agent' | 'channel' | 'review' | 'qa'; id: string }
  taskId?: string
  workspaceId?: string
  // The required operator action or the lifecycle movement, in words.
  detail: string
  // The task's own title, when the requested action has replaced it as the
  // card's headline (title !== subject.label) -- shown as context, not the
  // action label (task 0b7ff5cc AC1).
  taskContext?: string
  // Set only for cards that genuinely ask the operator to decide something.
  // undefined means "not a decision card"; an empty array on a decision card
  // means the honest "no artifact produced" state.
  artifactRefs?: Array<{ label: string; path: string }>
  source?: string
  status?: string
  detectedAt?: string
  approval?: { id: string }
  primaryAction?: { label: string; route: string }
  needsClarification?: boolean
  // AC7: terminal-bound operator actions can focus a pane when a route is
  // available; otherwise the item explains the missing binding.
  terminalBound: boolean
  bindingAvailable: boolean
  recoveryGuidance?: string
}

export type OperatorInbox = {
  actionRequired: InboxItem[]
  leadRuntimeQueue: InboxItem[]
  progress: InboxItem[]
  diagnostics: InboxItem[]
}

// High-signal lifecycle handoffs surfaced as progress (AC3).
const LIFECYCLE_CATEGORIES: ReadonlySet<AttentionCategory> = new Set([
  'review_requested',
  'ready_for_qa',
  'ready_for_dev',
  'failed_qa'
])

// Watchdog/diagnostic categories that must not dominate the inbox (AC4).
const DIAGNOSTICS_CATEGORIES: ReadonlySet<AttentionCategory> = new Set([
  'stale_agent'
])

// Categories that are ordinary agent/lead-routable work when the backend has
// NOT flagged them as requiring the operator (task 3a10f8b6): a blocked task
// or a runtime agent blocker is normally something the lead/runtime queue can
// unblock or route through normal priority routing, not the operator.
const LEAD_RUNTIME_CATEGORIES: ReadonlySet<AttentionCategory> = new Set([
  'blocked_task',
  'agent_blocked'
])

// Categories whose subject is a terminal-bound agent, so the item may offer a
// focus/open-pane affordance or a missing-binding fallback (AC7).
const TERMINAL_BOUND_CATEGORIES: ReadonlySet<AttentionCategory> = new Set([
  'agent_waiting_for_human',
  'agent_blocked',
  'transport_dead',
  'stale_agent',
  'provider_capacity'
])

// Task statuses that count as high-signal lifecycle movement (AC3).
export const LIFECYCLE_PROGRESS_STATUSES: ReadonlySet<string> = new Set([
  'in_progress',
  'ready_for_review',
  'ready_for_qa',
  'qa_failed',
  'changes_required',
  'done'
])

// Classification is actor-aware, not category-aware: `requiresOperator` is a
// durable per-signal flag computed server-side from task/approval state (task
// metadata contract's requiredActor/ownerAgent/waitingForHumanApprovalId), not
// from category name or prose matching. A category only decides which of the
// non-operator buckets (lead/runtime queue, lifecycle progress, diagnostics,
// informational) a signal falls into once operator-required is ruled out.
export function classifyAttentionCategory(
  category: AttentionCategory,
  requiresOperator: boolean,
  leadActionable = false
): InboxClass {
  if (requiresOperator) return 'operator_required'
  // Two independent routes into the lead queue, and both are server-computed. The category set is
  // "stuck work" — blocked or agent-blocked, which needs unblocking. leadActionable is "nobody
  // eligible is alive", which can be true of work that is finished and correct. The lead ruling on
  // b5986bb1 is that state alone cannot distinguish the second case from ordinary progress, so this
  // must not be inferred from the category. Kept identical to the backend's leadRuntimeQueue count
  // so the count and the list cannot disagree (AC4).
  if (LEAD_RUNTIME_CATEGORIES.has(category) || leadActionable) return 'lead_runtime_queue'
  if (LIFECYCLE_CATEGORIES.has(category)) return 'lifecycle_progress'
  if (DIAGNOSTICS_CATEGORIES.has(category)) return 'diagnostics_noise'
  return 'informational'
}

export function explicitOperatorAction(signal: AttentionSignal): string | null {
  if (!signal.requiresOperator) return null
  // The server states the decision when it has one; a clarification never gets a guessed action.
  if (signal.operatorGate) {
    if (signal.operatorGate.state !== 'decision') return null
    if (signal.operatorGate.action) return signal.operatorGate.action
  }
  if (signal.approval) return `Decide approval for ${signal.subject.label}`
  const requested = signal.requestedAction?.trim()
  if (requested === 'Pending operator approval') return `Decide approval for ${signal.subject.label}`
  if (requested && requested !== 'Details required') return requested
  if (signal.category === 'provider_capacity') return `Review provider capacity for ${signal.subject.label}`
  return null
}

export function needsOperatorClarification(signal: AttentionSignal): boolean {
  if (!signal.requiresOperator) return false
  if (signal.operatorGate) return signal.operatorGate.state === 'clarification'
  return !explicitOperatorAction(signal)
}

export function classifyTransitionStatus(status: string | undefined): InboxClass | null {
  if (status && LIFECYCLE_PROGRESS_STATUSES.has(status)) return 'lifecycle_progress'
  return null
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * `scopeWorkspaceId` is the workspace the Cockpit is currently narrowed to, or undefined for All.
 * When a card belongs to the workspace already named in the scope header, its provenance line is
 * dropped: repeating one title on every card is the duplication this parameter exists to remove,
 * and it stays for every other card so a multi-workspace view never loses the distinction.
 */
export function attentionSignalToInboxItem(
  signal: AttentionSignal,
  options: { scopeWorkspaceId?: string } = {}
): InboxItem {
  const klass = classifyAttentionCategory(signal.category, signal.requiresOperator, signal.leadActionable)
  const terminalBound = TERMINAL_BOUND_CATEGORIES.has(signal.category)
  const bindingAvailable = Boolean(signal.primaryAction?.route)
  const recoveryGuidance = terminalBound && !bindingAvailable
    ? 'No live terminal binding for this agent. Open the agent/task to inspect, or rebind the pane with a `start codorq` check-in before retrying.'
    : undefined

  // A decision card names the requested action as its headline; the blocked
  // task's own title is context, not the action label (AC1). A signal with no
  // requestedAction at all (approvals, QA, lifecycle, diagnostics) keeps the
  // existing subject-label title unchanged (AC6).
  const isDecisionCard = typeof signal.requestedAction === 'string'
  const requestedAction = readString(signal.requestedAction)
  const title = explicitOperatorAction(signal) || (isDecisionCard ? (requestedAction || 'Details required') : signal.subject.label)
  const taskContext = isDecisionCard && signal.subject.kind === 'task' ? signal.subject.label : undefined

  return {
    key: `attention:${signal.id}`,
    klass,
    severity: signal.severity,
    title,
    subject: { kind: signal.subject.kind, id: signal.subject.id },
    taskId: attentionSignalTaskId(signal),
    workspaceId: signal.workspaceId,
    // Pending approval cards place live Approve/Deny controls on the row itself, so the operator
    // must read the complete requested scope and candidate SHAs before deciding. Other rows stay
    // bounded to a short conclusion, suppressed only when repeating the title verbatim.
    detail: signal.approval
      ? signal.reason
      : (isDecisionCard && title === signal.reason ? '' : clipRowConclusion(signal.reason)),
    taskContext,
    artifactRefs: isDecisionCard ? (signal.artifactRefs ?? []) : undefined,
    source: options.scopeWorkspaceId === signal.workspaceId
      ? undefined
      : (signal.workspaceTitle ?? signal.workspaceId),
    detectedAt: signal.detectedAt,
    approval: signal.approval,
    primaryAction: signal.primaryAction,
    needsClarification: needsOperatorClarification(signal),
    terminalBound,
    bindingAvailable,
    recoveryGuidance
  }
}

export function transitionEventToInboxItem(event: LiveEvent): InboxItem | null {
  if (event.type !== 'task.transition' && event.type !== 'task.updated') return null
  const payload = event.payload as Record<string, unknown>
  const status = readString(payload.status)
  if (classifyTransitionStatus(status) !== 'lifecycle_progress') return null
  const taskId = readString(payload.taskId) ?? readString(payload.id)
  if (!taskId) return null
  const title = taskEventTitle(event)

  return {
    key: `transition:${event.id}`,
    klass: 'lifecycle_progress',
    severity: status === 'qa_failed' || status === 'changes_required' ? 'medium' : 'low',
    title,
    subject: { kind: 'task', id: taskId },
    taskId,
    workspaceId: event.workspaceId,
    detail: `moved to ${status}`,
    source: readString(payload.actorDisplayName) ?? readString(payload.actorAgentId),
    status,
    detectedAt: event.at,
    terminalBound: false,
    bindingAvailable: false
  }
}

function sortBySeverityThenRecency(a: InboxItem, b: InboxItem): number {
  const sev = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]
  if (sev !== 0) return sev
  const at = (b.detectedAt ? Date.parse(b.detectedAt) : 0) - (a.detectedAt ? Date.parse(a.detectedAt) : 0)
  return at
}

// Merge attention signals and live task transitions into the four operator
// surfaces. Only genuinely operator-required signals land in actionRequired;
// ordinary agent/lead-routable work (a blocked task or runtime agent blocker
// with requiresOperator: false) goes to leadRuntimeQueue instead, where it is
// eligible for normal priority routing rather than presented as something the
// human must act on (task 3a10f8b6). Diagnostics are kept out of
// actionRequired/progress/leadRuntimeQueue so watchdog noise never dominates
// (AC1/AC4). Lifecycle items are de-duplicated by task so a transition event
// and a matching attention handoff do not double-list.
export function buildOperatorInbox(
  input: { signals?: AttentionSignal[]; events?: LiveEvent[]; scopeWorkspaceId?: string }
): OperatorInbox {
  const actionRequired: InboxItem[] = []
  const leadRuntimeQueue: InboxItem[] = []
  const progress: InboxItem[] = []
  const diagnostics: InboxItem[] = []

  const lifecycleTaskIds = new Set<string>()

  for (const signal of input.signals ?? []) {
    const item = attentionSignalToInboxItem(signal, { scopeWorkspaceId: input.scopeWorkspaceId })
    if (item.klass === 'operator_required') {
      actionRequired.push(item)
    } else if (item.klass === 'lead_runtime_queue') {
      leadRuntimeQueue.push(item)
    } else if (item.klass === 'lifecycle_progress') {
      progress.push(item)
      if (item.taskId) lifecycleTaskIds.add(item.taskId)
    } else if (item.klass === 'diagnostics_noise') {
      diagnostics.push(item)
    }
    // informational signals are intentionally dropped from the inbox surfaces.
  }

  for (const event of input.events ?? []) {
    const item = transitionEventToInboxItem(event)
    if (!item) continue
    // Prefer the richer attention handoff if one already covers this task.
    if (item.taskId && lifecycleTaskIds.has(item.taskId)) continue
    progress.push(item)
    if (item.taskId) lifecycleTaskIds.add(item.taskId)
  }

  actionRequired.sort(sortBySeverityThenRecency)
  leadRuntimeQueue.sort(sortBySeverityThenRecency)
  progress.sort(sortBySeverityThenRecency)
  diagnostics.sort(sortBySeverityThenRecency)

  return { actionRequired, leadRuntimeQueue, progress, diagnostics }
}
