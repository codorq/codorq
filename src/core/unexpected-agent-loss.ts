import { z } from 'zod'
import type { StorageAdapter } from '../db/adapter.js'
import type { AgentInstanceRecord } from './agents-service.js'

const RecoverySchema = z.object({
  state: z.enum(['reserved', 'submitted', 'refused', 'not_attempted']),
  reason: z.string(),
  at: z.string()
})
const IncidentSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  displayName: z.string(),
  generation: z.string(),
  sessionId: z.string(),
  episode: z.number().int().positive(),
  status: z.enum(['open', 'resolved']),
  firstObservedAt: z.string(),
  lastObservedAt: z.string(),
  reason: z.string(),
  ownerLeadAgentId: z.string().nullable(),
  nextAction: z.string(),
  deadlineAt: z.string(),
  recovery: RecoverySchema,
  noticeAttempts: z.number().int().nonnegative(),
  noticeMaterialKeys: z.array(z.string()).default([]),
  reminderAttempts: z.number().int().nonnegative().default(0),
  lastNoticeAt: z.string().optional(),
  noticeState: z.enum(['not_requested', 'requested', 'persisted', 'failed']),
  resolvedAt: z.string().optional(),
  resolution: z.string().optional()
})
const StateSchema = z.object({
  version: z.literal(1),
  lastUsableGeneration: z.string().optional(),
  lastObservedGeneration: z.string().optional(),
  nextEpisode: z.number().int().positive().optional(),
  incidents: z.array(IncidentSchema)
})
export type AgentLossIncident = z.infer<typeof IncidentSchema>
export type AgentLossState = z.infer<typeof StateSchema>
export type AgentLossRecovery = z.infer<typeof RecoverySchema>
export type AgentLossReadIncident = AgentLossIncident & { metadataUnreadable?: true }

export const AGENT_LOSS_REMINDER_MS = 10 * 60_000
export const AGENT_LOSS_NOTICE_LIMIT = 3
const LOSS_REASONS = new Set([
  'stale_identity', 'no_current_channel_state', 'missing_binding', 'dead_pane',
  'shell_pane_no_agent', 'no_current_occupant_confirmation', 'adapter_transport_stalled',
  'agent_status_expired', 'agent_status_transport_dead', 'expired'
])

export function readAgentLossState(metadata?: Record<string, unknown>): AgentLossState {
  if (metadata?.unexpectedAgentLoss === undefined) return { version: 1, incidents: [] }
  // Corrupt retained incidents must not silently disappear or grant another recovery attempt.
  return StateSchema.parse(metadata.unexpectedAgentLoss)
}

export function agentLossGeneration(agent: { sessionId?: string; registeredAt: string }, session: {
  processStartTime?: string; startedAt?: string
} | null, retainedGeneration?: string): string {
  if (!session?.processStartTime && !session?.startedAt && retainedGeneration) {
    const retained: unknown = JSON.parse(retainedGeneration)
    if (Array.isArray(retained) && retained[0] === agent.sessionId) return retainedGeneration
  }
  return JSON.stringify([agent.sessionId || '', session?.processStartTime || session?.startedAt || agent.registeredAt])
}

export interface AgentLossObservation {
  agentId: string
  displayName: string
  sessionId: string
  generation: string
  /** Exact lifetime/pane verification AND current dispatchability; never isLive/heartbeat alone. */
  verifiedUsable: boolean
  /** Durable same-generation registration/binding evidence; not current liveness or ownership. */
  hasPastUsability?: boolean
  /** Current-generation supported exit or planned-offline intent only. */
  disposition?: string
  /** Availability refusal, not a claim that a process is dead. */
  reason?: string
  /** Pause/quota/hold/disabled-family state stops automated recovery and reminders, not visibility. */
  suspended?: string
  ownerLeadAgentId?: string
  now: number
}

export function planAgentLoss(previous: AgentLossState, input: AgentLossObservation): {
  state: AgentLossState
  recoverId?: string
  noticeId?: string
} {
  const state: AgentLossState = {
    ...previous,
    lastObservedGeneration: input.generation,
    incidents: previous.incidents.map(row => ({ ...row, recovery: { ...row.recovery }, noticeMaterialKeys: [...row.noticeMaterialKeys] }))
  }
  const at = new Date(input.now).toISOString()
  if (input.verifiedUsable) {
    state.lastUsableGeneration = input.generation
    for (const row of state.incidents) {
      if (row.status !== 'open') continue
      row.status = 'resolved'
      row.resolvedAt = at
      row.resolution = 'verified_same_identity_dispatchability'
    }
  } else if (input.disposition) {
    // An old generation's clean exit cannot dispose of a new generation's incident.
    for (const row of state.incidents) {
      if (row.generation !== input.generation || row.status !== 'open') continue
      row.status = 'resolved'
      row.resolvedAt = at
      row.resolution = input.disposition
    }
  }
  // Keep all unresolved generations; only resolved history is bounded.
  const closed = state.incidents.filter(row => row.status === 'resolved').slice(-8)
  state.incidents = [...state.incidents.filter(row => row.status === 'open'), ...closed]
  if (input.verifiedUsable || input.disposition || !input.reason) return { state }

  let incident = state.incidents.find(row => row.generation === input.generation && row.status === 'open')
  let recoverId: string | undefined
  let materialChange = false
  const wasUsable = previous.lastUsableGeneration === input.generation || input.hasPastUsability === true
  const lossReason = LOSS_REASONS.has(input.reason.split(':', 1)[0])
  if (!incident && !input.suspended && wasUsable && lossReason) {
    const episode = state.nextEpisode ?? Math.max(0, ...state.incidents.map(row => row.episode)) + 1
    state.nextEpisode = episode + 1
    incident = {
      id: JSON.stringify([input.agentId, input.generation, episode]),
      agentId: input.agentId, displayName: input.displayName,
      generation: input.generation, sessionId: input.sessionId, episode, status: 'open',
      firstObservedAt: at, lastObservedAt: at, reason: input.reason,
      ownerLeadAgentId: input.ownerLeadAgentId || null,
      nextAction: (input.ownerLeadAgentId ? 'Lead' : 'Operator') + ': inspect exact refusal, verify same-identity recovery or record a supported current-session exit/planned-offline disposition',
      deadlineAt: new Date(input.now + AGENT_LOSS_REMINDER_MS).toISOString(),
      recovery: { state: 'reserved', reason: 'guarded_recovery_reserved', at },
      noticeAttempts: 0, noticeMaterialKeys: [], reminderAttempts: 0, noticeState: 'not_requested'
    }
    state.incidents.push(incident)
    recoverId = incident.id
    materialChange = true
  }
  if (!incident) return { state }
  // A missing lead is explicit accountable ownership, rather than an invented actor.
  const owner = input.ownerLeadAgentId || null
  const materialKey = JSON.stringify([input.reason.split(':', 1)[0].slice(0, 128), owner])
  materialChange ||= !incident.noticeMaterialKeys.includes(materialKey)
  incident.reason = input.reason.slice(0, 1024)
  incident.ownerLeadAgentId = owner
  incident.lastObservedAt = at
  incident.nextAction = (owner ? 'Lead' : 'Operator') +
    ': inspect exact refusal, verify same-identity recovery or record a supported current-session exit/planned-offline disposition'
  if (input.suspended) {
    incident.nextAction = 'Lead: retain unresolved loss during ' + input.suspended + '; verify recovery or supported disposition after the hold'
    return { state }
  }
  const due = !incident.lastNoticeAt || input.now - Date.parse(incident.lastNoticeAt) >= AGENT_LOSS_REMINDER_MS
  let noticeId: string | undefined
  if ((materialChange && incident.noticeMaterialKeys.length < 32) ||
    (!materialChange && due && incident.reminderAttempts < AGENT_LOSS_NOTICE_LIMIT - 1)) {
    if (materialChange) incident.noticeMaterialKeys.push(materialKey)
    else incident.reminderAttempts += 1
    incident.noticeAttempts += 1
    incident.lastNoticeAt = at
    incident.noticeState = 'requested'
    incident.deadlineAt = new Date(input.now + AGENT_LOSS_REMINDER_MS).toISOString()
    noticeId = incident.id
  }
  if (incident.reminderAttempts === AGENT_LOSS_NOTICE_LIMIT - 1 || incident.noticeMaterialKeys.length >= 32) {
    incident.nextAction = 'Lead/operator: escalation limit reached; explicitly dispose of this unresolved capacity loss before concluding no work'
  }
  return { state, recoverId, noticeId }
}

export function shouldObserveAgentLoss(agent: Pick<AgentInstanceRecord, 'id' | 'status' | 'expiresAt' | 'metadata'>, available: ReadonlySet<string>, now: number): boolean {
  const parsed = StateSchema.safeParse(agent.metadata?.unexpectedAgentLoss === undefined
    ? { version: 1, incidents: [] } : agent.metadata.unexpectedAgentLoss)
  // The total read surface reports unreadable retention; the sweep never resets it.
  if (!parsed.success) return false
  if (parsed.data.incidents.some(row => row.status === 'open')) return true
  if (available.has(agent.id)) return false
  if (agent.status === 'active') return true
  if (agent.status !== 'expired' && agent.status !== 'transport_dead') return false
  const expiredAt = Date.parse(agent.expiresAt || '')
  const resolvedAt = Math.max(0, ...parsed.data.incidents.map(row => Date.parse(row.resolvedAt || '') || 0))
  // A genuinely later expiry can recur; resolved historical rows leave the scan set.
  return Number.isFinite(expiredAt) && expiredAt <= now && expiredAt > resolvedAt && now - expiredAt < 24 * 60 * 60_000
}

export function openAgentLossIncidents(agents: Array<{ id?: string; displayName?: string; sessionId?: string; metadata?: Record<string, unknown> }>): AgentLossReadIncident[] {
  const rows: AgentLossReadIncident[] = []
  for (const agent of agents) {
    const parsed = StateSchema.safeParse(agent.metadata?.unexpectedAgentLoss === undefined
      ? { version: 1, incidents: [] } : agent.metadata.unexpectedAgentLoss)
    if (parsed.success) {
      rows.push(...parsed.data.incidents.filter(row => row.status === 'open'))
      continue
    }
    // Diagnostic-only row. Unknown dates/generation are explicit; never persist or recover it.
    rows.push({
      id: 'unreadable-agent-loss:' + (agent.id || 'unknown'), agentId: agent.id || 'unknown',
      displayName: agent.displayName || agent.id || 'Unknown agent', sessionId: agent.sessionId || 'unknown',
      generation: 'unreadable', episode: 1, status: 'open', metadataUnreadable: true,
      firstObservedAt: 'unknown', lastObservedAt: 'unknown', reason: 'unexpectedAgentLoss_metadata_unreadable',
      ownerLeadAgentId: null, nextAction: 'Operator: inspect and repair retained agent-loss metadata; do not reset or replay recovery',
      deadlineAt: 'operator_disposition_required',
      recovery: { state: 'not_attempted', reason: 'metadata_unreadable', at: 'unknown' },
      noticeAttempts: 0, noticeMaterialKeys: [], reminderAttempts: 0, noticeState: 'not_requested'
    })
  }
  return rows.sort((a, b) => Number(Boolean(b.metadataUnreadable)) - Number(Boolean(a.metadataUnreadable)) ||
    a.firstObservedAt.localeCompare(b.firstObservedAt) || a.id.localeCompare(b.id))
}

/** Metadata-only CAS: the regular agent updater also touches updated_at, which is liveness
 * evidence in legacy readers. Monitoring must never refresh that timestamp or the identity. */
export async function storeAgentLossState(adapter: StorageAdapter, agent: AgentInstanceRecord, state: AgentLossState): Promise<boolean> {
  if (!agent.sessionId) return false
  const next = JSON.stringify({ ...agent.metadata, unexpectedAgentLoss: state })
  const expected = JSON.stringify(agent.metadata || {})
  if (adapter.engine === 'sqlite') {
    return adapter.requireSqlite().prepare(`UPDATE agent_instances SET metadata_json = ?
      WHERE id = ? AND session_id = ? AND status = ? AND COALESCE(json(metadata_json), '{}') = json(?)`)
      .run(next, agent.id, agent.sessionId, agent.status, expected).changes === 1
  }
  return (await adapter.requirePostgres().query(`UPDATE agent_instances SET metadata_json = $1
    WHERE id = $2 AND session_id = $3 AND status = $4 AND COALESCE(metadata_json::jsonb, '{}'::jsonb) = $5::jsonb`,
  [next, agent.id, agent.sessionId, agent.status, expected])).rowCount === 1
}
