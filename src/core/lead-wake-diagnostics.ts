import { createHash } from 'node:crypto'
import type { CurrentLeadWakeSlotRow } from './lead-wake-cadence.js'

export type LeadWakeCadenceDiagnostic =
  | { status: 'not_applicable'; reason: 'no_lead' }
  | {
      status: 'unknown'
      reason: 'read_failed' | 'scope_unverified' | 'scope_drift' | 'session_unverified' | 'state_unrecognized' | 'slot_unverified'
      scopeCorrelation?: string
    }
  | {
      status: 'absent'
      scopeCorrelation: string
    }
  | {
      status: 'present'
      state: 'reserved' | 'pending' | 'attention' | 'acknowledged' | 'superseded'
      reasonClass: LeadWakeReasonClass
      scopeCorrelation: string
      slotCorrelation: string
      attemptedAgeSeconds: number | null
      deliveryAgeSeconds: number | null
      clockStatus: 'valid' | 'invalid'
    }

export type LeadWakeReasonClass =
  | 'wake_unprocessed'
  | 'attention_coalesced'
  | 'cooldown_active'
  | 'attention_cooldown_active'
  | 'state_unchanged'
  | 'other'
  | 'none'

const SLOT_STATES = new Set(['reserved', 'pending', 'attention', 'acknowledged', 'superseded'])
const REASON_CLASSES: Record<string, LeadWakeReasonClass> = {
  routine_lead_wake_unprocessed: 'wake_unprocessed',
  routine_lead_attention_coalesced: 'attention_coalesced',
  routine_lead_cooldown_active: 'cooldown_active',
  routine_lead_attention_cooldown_active: 'attention_cooldown_active',
  routine_lead_state_unchanged: 'state_unchanged'
}
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60

function correlation(domain: 'scope' | 'slot', value: string): string {
  return createHash('sha256')
    .update(`codorq:lead-wake-diagnostic:v1:${domain}:`)
    .update(value)
    .digest('hex')
}

function scopeCorrelation(namespace: string, workspaceId: string, leadAgentId: string, sessionId?: string): string {
  return correlation('scope', [namespace, workspaceId, leadAgentId, sessionId ?? ''].join('\0'))
}

function boundedAge(value: number | string | null, nowMs: number): { age: number | null; valid: boolean } {
  if (value === null || !Number.isFinite(nowMs)) return { age: null, valid: false }
  const timestamp = Number(value)
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > nowMs) {
    return { age: null, valid: false }
  }
  return { age: Math.min(MAX_AGE_SECONDS, Math.floor((nowMs - timestamp) / 1000)), valid: true }
}

/** Pure safe projection: raw identifiers, tokens, task ids, fingerprints and reason text never escape. */
export function projectLeadWakeCadenceDiagnostic(input: {
  namespace: string
  workspaceId: string
  leadAgentId?: string | null
  row?: CurrentLeadWakeSlotRow
  readFailed?: boolean
  nowMs: number
}): LeadWakeCadenceDiagnostic {
  const { namespace, workspaceId, leadAgentId } = input
  if (!leadAgentId) return { status: 'not_applicable', reason: 'no_lead' }
  const expectedScope = scopeCorrelation(namespace, workspaceId, leadAgentId)
  if (input.readFailed) return { status: 'unknown', reason: 'read_failed', scopeCorrelation: expectedScope }
  const row = input.row
  if (!row) return { status: 'unknown', reason: 'scope_unverified', scopeCorrelation: expectedScope }
  if (row.workspace_namespace !== namespace || row.workspace_id !== workspaceId || row.workspace_lead_agent_id !== leadAgentId || row.agent_id !== leadAgentId) {
    return { status: 'unknown', reason: 'scope_drift', scopeCorrelation: expectedScope }
  }
  if (row.agent_status !== 'active' || !row.agent_session_id || row.session_id !== row.agent_session_id ||
      row.session_agent_id !== leadAgentId || row.session_workspace_id !== workspaceId || row.session_status !== 'active') {
    return { status: 'unknown', reason: 'session_unverified', scopeCorrelation: expectedScope }
  }
  const verifiedScope = scopeCorrelation(namespace, workspaceId, leadAgentId, row.session_id)
  if (row.slot_token === null && row.slot_state === null) return { status: 'absent', scopeCorrelation: verifiedScope }
  if (!row.slot_token || !row.slot_state) return { status: 'unknown', reason: 'slot_unverified', scopeCorrelation: verifiedScope }
  if (!SLOT_STATES.has(row.slot_state)) return { status: 'unknown', reason: 'state_unrecognized', scopeCorrelation: verifiedScope }

  const attempted = boundedAge(row.attempted_at, input.nowMs)
  const delivery = row.delivery_started_at === null || Number(row.delivery_started_at) === 0
    ? { age: null, valid: true }
    : boundedAge(row.delivery_started_at, input.nowMs)
  return {
    status: 'present',
    state: row.slot_state as 'reserved' | 'pending' | 'attention' | 'acknowledged' | 'superseded',
    reasonClass: row.latest_reason === null
      ? 'none'
      : (Object.hasOwn(REASON_CLASSES, row.latest_reason) ? REASON_CLASSES[row.latest_reason] : 'other'),
    scopeCorrelation: verifiedScope,
    slotCorrelation: correlation('slot', row.slot_token),
    attemptedAgeSeconds: attempted.age,
    deliveryAgeSeconds: delivery.age,
    clockStatus: attempted.valid && delivery.valid ? 'valid' : 'invalid'
  }
}
