export type AttentionCategory =
  | 'human_requested'
  | 'failed_qa'
  | 'blocked_task'
  | 'agent_waiting_for_human'
  | 'agent_blocked'
  | 'transport_dead'
  | 'stale_agent'
  | 'review_requested'
  | 'ready_for_qa'
  | 'ready_for_dev'
  | 'unread_mention'
  | 'provider_capacity'
  | 'wake_delivery_stalled'

export type AttentionSeverity = 'critical' | 'high' | 'medium' | 'low'

export type AttentionSubjectKind = 'task' | 'agent' | 'channel' | 'review' | 'qa'

export type Approval = {
  id: string
  workspaceId: string
  agentId: string
  agentDisplayName?: string
  workspaceTitle?: string
  requestType: string
  description: string
  status: 'pending' | 'approved' | 'denied' | 'expired'
  metadata?: Record<string, unknown>
  createdAt: string
  decidedAt?: string
  decidedBy?: string
  decidedByKind?: string
}

export type AttentionSignal = {
  id: string
  category: AttentionCategory
  severity: AttentionSeverity
  workspaceId: string
  workspaceTitle?: string
  subject: { kind: AttentionSubjectKind; id: string; label: string }
  taskId?: string
  agentEndState?: 'lost' | 'unknown'
  reason: string
  detectedAt: string
  age?: { staleSinceMs: number }
  primaryAction?: { label: string; route: string }
  // Provider-capacity suppressions only. Says which provider refused, at which scope, and whether
  // the suppression ends on a clock or needs an explicit operator clearance - the distinction
  // between "wait" and "act" that prose in `reason` cannot carry reliably. `subjectPresent` is false
  // when the suppression outlived every agent it applied to, which is still a real suppression.
  capacity?: {
    provider: string
    kind: string
    scope: 'agent' | 'family'
    family: string
    agentId?: string
    nextRetryAt?: string
    clearRequired: boolean
    subjectPresent: boolean
  }
  // Stalled wake delivery only: one unresolved episode, never prompt text (src/core/attention.ts).
  wakeDelivery?: {
    agentId: string
    agentLabel: string
    pane?: string
    reasonCode: string
    attempts: number
    episodeStartedAt: string
    lastAttemptAt: string
    recovery: 'automatic' | 'operator'
  }
  approval?: { id: string }
  // The exact operator decision/action requested, distinct from subject.label
  // (the blocked task's own title). See src/core/attention.ts.
  requestedAction?: string
  // Structured deliverable references for the requesting task; an empty array
  // is the honest "no artifact produced" signal, not a missing field.
  artifactRefs?: Array<{ label: string; path: string }>
  // Durable actor classification computed server-side (src/core/attention.ts).
  // True only when the next required actor is the human operator.
  requiresOperator: boolean
  // Also computed server-side: the next stage has no live agent that is both role-capable and
  // SoD-eligible, so the item needs a routing decision from the lead. Never re-derived here —
  // state alone cannot answer it, which is the whole point of the lead ruling on task b5986bb1.
  leadActionable: boolean
  // Server-owned operator-gate classification; see src/core/attention.ts OperatorGate.
  operatorGate?: OperatorGate
}

export type OperatorGateState = 'decision' | 'clarification' | 'informational'

export interface OperatorGate {
  state: OperatorGateState
  owner: 'operator' | 'lead_runtime'
  action?: string
  consequence: string
  urgency: { since: string; ageMs: number }
  evidence: string[]
}

export type AttentionResponse = {
  ok: boolean
  generatedAt: string
  signals: AttentionSignal[]
  counts: {
    bySeverity: { critical: number; high: number; medium: number; low: number }
    byCategory: Record<AttentionCategory, number>
    operatorActionRequired: number
    operatorClarification?: number
    leadRuntimeQueue: number
    // Work deliberately kept out of the active queues, so the header can say
    // what was hidden instead of silently under-reporting.
    hidden?: {
      metaTagged: number
      parked: number
      blockedOverflow: number
    }
  }
}

export type LiveEventType =
  | 'task.transition'
  | 'task.created'
  | 'task.updated'
  | 'finding.created'
  | 'finding.updated'
  | 'qa.added'
  | 'channel.posted'
  | 'agent.registered'
  | 'agent.heartbeat'
  | 'agent.status_changed'
  | 'session.started'
  | 'session.ended'
  | 'memory.upserted'
  | 'workspace.updated'
  | 'replay_required'
  | 'heartbeat'

export type LiveEvent = {
  id: number
  type: LiveEventType
  at: string
  workspaceId?: string
  payload: Record<string, unknown>
}

type SelectedEntityBase = {
  id: string
  workspaceId?: string
  label?: string
  taskId?: string
}

export type SelectedEntity = (
  | ({ kind: 'task'; artifactRefs?: Array<{ label: string; path: string }> } & SelectedEntityBase)
  | ({ kind: 'agent' } & SelectedEntityBase)
  | ({ kind: 'channel' } & SelectedEntityBase)
  | ({ kind: 'review' } & SelectedEntityBase)
  | ({ kind: 'qa' } & SelectedEntityBase)
) | null

export const CATEGORY_LABELS: Record<AttentionCategory, string> = {
  human_requested: 'Awaiting human',
  failed_qa: 'Failed QA',
  blocked_task: 'Blocked tasks',
  agent_waiting_for_human: 'Agent waiting',
  agent_blocked: 'Agent blocked',
  transport_dead: 'Transport dead',
  stale_agent: 'Stale agent',
  review_requested: 'Review requested',
  ready_for_qa: 'Ready for QA',
  ready_for_dev: 'Ready for dev',
  unread_mention: 'Unread mentions',
  provider_capacity: 'Provider capacity paused',
  wake_delivery_stalled: 'Wake delivery stalled'
}

export const SEVERITY_RANK: Record<AttentionSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
}

export const STALE_MS = 15 * 60 * 1000
export const VERY_STALE_MS = 60 * 60 * 1000

export function formatRelativeAge(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`
  return `${Math.floor(ms / 86_400_000)}d`
}
