import type { TaskEventRecord } from './task-record-types.js'
import type { TaskMetadataHistoryEntry } from './task-graph-records.js'
import type { QaResultRecord, ReviewFindingRecord } from './findings.js'

export type TaskReviewFindingResolution = 'open' | 'fixed' | 'accepted_residual_risk' | 'rejected'

export type TaskReviewTimelineKind =
  | 'created'
  | 'handoff'
  | 'review_started'
  | 'review_verdict'
  | 'rework_started'
  | 'qa_started'
  | 'qa_verdict'
  | 'status'
  | 'finding_opened'
  | 'finding_resolved'
  | 'qa_result'
  | 'metadata_archived'

export interface TaskReviewTimelineEvidence {
  branch?: string
  commit?: string
}

export interface TaskReviewTimelineEntry {
  id: string
  at: string
  round: number
  kind: TaskReviewTimelineKind
  title: string
  detail?: string
  actorAgentId?: string
  actorLabel?: string
  status?: { from: string | null; to: string }
  /** The timestamp is the record's last update, not the moment the entry describes. */
  approximateAt?: boolean
  evidence?: TaskReviewTimelineEvidence
  finding?: {
    id: string
    severity: ReviewFindingRecord['severity']
    title: string
    status: ReviewFindingRecord['status']
    resolution: TaskReviewFindingResolution
    blocking?: boolean
  }
  qa?: { id: string; outcome: QaResultRecord['outcome']; failingChecks?: string[] }
  archivedKeys?: string[]
}

export interface TaskReviewTimeline {
  taskId: string
  rounds: number
  entries: TaskReviewTimelineEntry[]
}

export interface TaskReviewTimelineInput {
  task: { id: string; metadata?: Record<string, unknown> }
  events: TaskEventRecord[]
  findings: ReviewFindingRecord[]
  qaResults: QaResultRecord[]
  history: TaskMetadataHistoryEntry[]
}

const RESOLUTION_LABELS: Record<TaskReviewFindingResolution, string> = {
  open: 'still open',
  fixed: 'fixed',
  accepted_residual_risk: 'accepted as residual risk (not fixed)',
  rejected: 'rejected'
}

const ARCHIVED_EXCERPT_LIMIT = 3
const ARCHIVED_EXCERPT_CHARS = 160

export function findingResolution(status: ReviewFindingRecord['status']): TaskReviewFindingResolution {
  if (status === 'fixed') return 'fixed'
  if (status === 'accepted') return 'accepted_residual_risk'
  if (status === 'rejected') return 'rejected'
  return 'open'
}

export function describeFindingResolution(resolution: TaskReviewFindingResolution): string {
  return RESOLUTION_LABELS[resolution]
}

function readEvidence(value: unknown): TaskReviewTimelineEvidence | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const branch = typeof record.branch === 'string' && record.branch.trim() ? record.branch.trim() : undefined
  const commit = typeof record.commit === 'string' && record.commit.trim() ? record.commit.trim() : undefined
  return branch || commit ? { branch, commit } : undefined
}

function readStatusChange(payload: Record<string, unknown> | undefined): { from: string | null; to: string } | undefined {
  const change = payload?.status
  if (!change || typeof change !== 'object' || Array.isArray(change)) return undefined
  const { from, to } = change as { from?: unknown; to?: unknown }
  if (typeof to !== 'string') return undefined
  return { from: typeof from === 'string' ? from : null, to }
}

function isFindingStatus(value: unknown): value is ReviewFindingRecord['status'] {
  return value === 'open' || value === 'accepted' || value === 'rejected' || value === 'fixed'
}

interface FindingStatusTransition {
  findingId: string
  from: ReviewFindingRecord['status']
  to: ReviewFindingRecord['status']
  title?: string
  detail?: string
  severity?: ReviewFindingRecord['severity']
  blocking?: boolean
}

function readFindingStatusTransition(payload: Record<string, unknown> | undefined): FindingStatusTransition | undefined {
  if (!payload || typeof payload.findingId !== 'string') return undefined
  const status = payload.status
  if (!status || typeof status !== 'object' || Array.isArray(status)) return undefined
  const { from, to } = status as { from?: unknown; to?: unknown }
  if (!isFindingStatus(from) || !isFindingStatus(to)) return undefined
  const snapshot = payload.finding && typeof payload.finding === 'object' && !Array.isArray(payload.finding)
    ? payload.finding as Record<string, unknown>
    : undefined
  const severity = snapshot?.severity
  return {
    findingId: payload.findingId,
    from,
    to,
    title: typeof snapshot?.title === 'string' ? snapshot.title : undefined,
    detail: typeof snapshot?.detail === 'string' ? snapshot.detail : undefined,
    severity: severity === 'critical' || severity === 'high' || severity === 'medium' || severity === 'low'
      ? severity
      : undefined,
    blocking: typeof snapshot?.blocking === 'boolean' ? snapshot.blocking : undefined
  }
}

interface StatusDescription {
  kind: TaskReviewTimelineKind
  title: string
}

function describeStatusChange(change: { from: string | null; to: string }, round: number): StatusDescription {
  const { from, to } = change
  if (to === 'ready_for_review') {
    return { kind: 'handoff', title: `Handed off for review (round ${round})` }
  }
  if (to === 'review_in_progress') {
    return { kind: 'review_started', title: `Review round ${round} started` }
  }
  if (to === 'changes_required') {
    return { kind: 'review_verdict', title: `Review round ${round}: changes required` }
  }
  if (to === 'ready_for_qa') {
    return { kind: 'review_verdict', title: `Review round ${round}: accepted, ready for QA` }
  }
  if (to === 'in_progress' && from === 'changes_required') {
    return { kind: 'rework_started', title: `Rework started after review round ${round}` }
  }
  if (to === 'in_progress' && from === 'qa_failed') {
    return { kind: 'rework_started', title: 'Rework started after QA failure' }
  }
  if (to === 'qa_in_progress') {
    return { kind: 'qa_started', title: 'QA started' }
  }
  if (to === 'qa_failed') {
    return { kind: 'qa_verdict', title: 'QA failed' }
  }
  if (to === 'done' && from === 'qa_in_progress') {
    return { kind: 'qa_verdict', title: 'QA passed, task done' }
  }
  if (to === 'tested' && from === 'qa_in_progress') {
    return { kind: 'qa_verdict', title: 'QA passed, tested: awaiting integration' }
  }
  if (to === 'done' && from === 'tested') {
    return { kind: 'status', title: 'Integrated and closed by the lead' }
  }
  return { kind: 'status', title: `${from ?? 'unknown'} → ${to}` }
}

function excerpt(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  return text.length > ARCHIVED_EXCERPT_CHARS ? `${text.slice(0, ARCHIVED_EXCERPT_CHARS - 1)}…` : text
}

function describeArchivedFields(fields: Record<string, unknown>): string | undefined {
  const parts: string[] = []
  for (const [key, value] of Object.entries(fields)) {
    const text = excerpt(value)
    if (!text) continue
    parts.push(`${key}: ${text}`)
    if (parts.length >= ARCHIVED_EXCERPT_LIMIT) break
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

interface Sortable {
  entry: TaskReviewTimelineEntry
  seq: number
  tiePriority?: number
}

function compareSortable(a: Sortable, b: Sortable): number {
  if (a.entry.at !== b.entry.at) return a.entry.at < b.entry.at ? -1 : 1
  if ((a.tiePriority ?? 0) !== (b.tiePriority ?? 0)) {
    return (a.tiePriority ?? 0) - (b.tiePriority ?? 0)
  }
  return a.seq - b.seq
}

/**
 * Projects one task's durable review history into a single chronological timeline. Every entry is
 * anchored on a stored record (task event, finding, QA result, archived metadata); the round number
 * is the count of `ready_for_review` handoffs recorded at or before the entry, never inferred from
 * the task's current status.
 */
export function buildTaskReviewTimeline(input: TaskReviewTimelineInput): TaskReviewTimeline {
  const events = [...input.events]
    .filter((event) => event.taskId === input.task.id)
    .sort((a, b) => a.id - b.id)

  const handoffTimes: string[] = []
  for (const event of events) {
    if (event.eventType !== 'task_updated') continue
    const change = readStatusChange(event.payload)
    if (change?.to === 'ready_for_review') handoffTimes.push(event.createdAt)
  }
  const roundAt = (at: string): number => handoffTimes.filter((time) => time <= at).length
  const latestHandoffAt = handoffTimes[handoffTimes.length - 1]
  const currentEvidence = readEvidence(input.task.metadata?.evidence)
  const findingsById = new Map(input.findings.map((finding) => [finding.id, finding]))
  const findingTransitions = new Map<string, FindingStatusTransition[]>()
  // The status a finding was created with, recorded durably at creation. Without it the opening
  // row has to be inferred, and any later edit that does not change status makes a finding that
  // was recorded as accepted or fixed look like it is still open.
  const openingStatusByFinding = new Map<string, ReviewFindingRecord['status']>()

  const items: Sortable[] = []

  for (const event of events) {
    if (event.eventType === 'review_finding_opened') {
      const findingId = event.payload?.findingId
      const status = event.payload?.status
      if (typeof findingId === 'string' && isFindingStatus(status) && !openingStatusByFinding.has(findingId)) {
        openingStatusByFinding.set(findingId, status)
      }
      continue
    }
    const base = {
      at: event.createdAt,
      actorAgentId: event.actorAgentId,
      actorLabel: event.actorAgentLabel || event.actorAgentDisplayName || event.actorAgent
    }
    if (event.eventType === 'review_finding_status_updated') {
      const transition = readFindingStatusTransition(event.payload)
      if (!transition) continue
      const current = findingsById.get(transition.findingId)
      const title = transition.title ?? current?.title
      const severity = transition.severity ?? current?.severity
      if (!title || !severity) continue
      const history = findingTransitions.get(transition.findingId) ?? []
      history.push(transition)
      findingTransitions.set(transition.findingId, history)
      const resolution = findingResolution(transition.to)
      items.push({
        seq: event.id,
        entry: {
          id: `event:${event.id}:finding:${transition.findingId}`,
          ...base,
          round: roundAt(event.createdAt),
          kind: transition.to === 'open' ? 'finding_opened' : 'finding_resolved',
          title: transition.to === 'open'
            ? `Finding reopened: ${title}`
            : `Finding ${describeFindingResolution(resolution)}: ${title}`,
          detail: transition.detail,
          finding: {
            id: transition.findingId,
            severity,
            title,
            status: transition.to,
            resolution,
            blocking: transition.blocking ?? current?.blocking
          }
        }
      })
      continue
    }
    if (event.eventType === 'task_created') {
      items.push({
        seq: event.id,
        tiePriority: -2,
        entry: { id: `event:${event.id}`, ...base, round: 0, kind: 'created', title: 'Task created' }
      })
      continue
    }
    if (event.eventType !== 'task_updated') continue
    const change = readStatusChange(event.payload)
    if (!change) continue
    const round = roundAt(event.createdAt)
    const described = describeStatusChange(change, round)
    const notes = typeof event.payload?.implementationNotes === 'string' ? event.payload.implementationNotes : undefined
    let evidence = readEvidence(event.payload?.evidence)
    if (!evidence && described.kind === 'handoff' && event.createdAt === latestHandoffAt) {
      evidence = currentEvidence
    }
    items.push({
      seq: event.id,
      entry: {
        id: `event:${event.id}`,
        ...base,
        round,
        kind: described.kind,
        title: described.title,
        detail: notes,
        status: change,
        evidence
      }
    })
  }

  for (const entry of input.history) {
    const archivedKeys = Object.keys(entry.fields)
    if (archivedKeys.length === 0) continue
    items.push({
      seq: entry.id,
      entry: {
        id: `history:${entry.id}`,
        at: entry.createdAt,
        round: roundAt(entry.createdAt),
        kind: 'metadata_archived',
        title: `Superseded metadata archived (${archivedKeys.length})`,
        detail: describeArchivedFields(entry.fields),
        actorAgentId: entry.actorAgentId ?? undefined,
        archivedKeys
      }
    })
  }

  for (const finding of input.findings) {
    if (finding.taskId !== input.task.id) continue
    const firstTransition = findingTransitions.get(finding.id)?.[0]
    const openingStatus = openingStatusByFinding.get(finding.id)
      ?? firstTransition?.from
      ?? (finding.updatedAt === finding.createdAt ? finding.status : 'open')
    const resolution = findingResolution(openingStatus)
    const summary = {
      id: finding.id,
      severity: finding.severity,
      title: finding.title,
      status: openingStatus,
      resolution,
      blocking: finding.blocking
    }
    items.push({
      seq: Number.MAX_SAFE_INTEGER,
      tiePriority: -1,
      entry: {
        id: `finding:${finding.id}:opened`,
        at: finding.createdAt,
        round: roundAt(finding.createdAt),
        kind: 'finding_opened',
        title: resolution === 'open'
          ? `Finding opened: ${finding.title}`
          : `Finding recorded as ${describeFindingResolution(resolution)}: ${finding.title}`,
        detail: finding.detail,
        actorAgentId: finding.authorAgentId,
        finding: summary
      }
    })

    // Findings resolved before the status events existed carry their outcome only in the row's
    // current status. Staying silent about them showed every one of them as still open, which is
    // the confusion this timeline exists to remove, so the outcome is stated and the timestamp is
    // marked approximate rather than presented as the moment of resolution.
    const hasTransitions = (findingTransitions.get(finding.id)?.length ?? 0) > 0
    if (!hasTransitions && finding.status !== openingStatus) {
      const currentResolution = findingResolution(finding.status)
      items.push({
        seq: Number.MAX_SAFE_INTEGER,
        entry: {
          id: `finding:${finding.id}:resolved`,
          at: finding.updatedAt,
          round: roundAt(finding.updatedAt),
          kind: 'finding_resolved',
          approximateAt: true,
          title: `Finding ${describeFindingResolution(currentResolution)}: ${finding.title}`,
          detail: 'Resolved before this task recorded finding status events, so the time shown is the finding\'s last update rather than the moment it was resolved.',
          finding: {
            id: finding.id,
            severity: finding.severity,
            title: finding.title,
            status: finding.status,
            resolution: currentResolution,
            blocking: finding.blocking
          }
        }
      })
    }
  }

  for (const result of input.qaResults) {
    if (result.taskId !== input.task.id) continue
    const failing = result.failingChecks && result.failingChecks.length > 0 ? result.failingChecks : undefined
    items.push({
      seq: Number.MAX_SAFE_INTEGER,
      entry: {
        id: `qa:${result.id}`,
        at: result.createdAt,
        round: roundAt(result.createdAt),
        kind: 'qa_result',
        title: result.outcome === 'pass' ? 'QA result: pass' : 'QA result: fail',
        detail: result.notes,
        actorAgentId: result.agentId,
        qa: { id: result.id, outcome: result.outcome, failingChecks: failing }
      }
    })
  }

  items.sort(compareSortable)
  return {
    taskId: input.task.id,
    rounds: handoffTimes.length,
    entries: items.map((item) => item.entry)
  }
}
