import { randomUUID } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'

// One slot per exact runtime session. A verified check-in acknowledges a submitted slot;
// newer genuine recipient work may supersede it without acknowledging any unread attention.
// A slot left pending past the configured expiry is redelivered once as a fresh wake, and a
// redelivery that also expires owes one operator notice (expiry_stage 0 -> 1 redelivered -> 2 notice
// owed -> 3 notice written). Stage 2 is the durable intent: expiry_notice_owner and
// expiry_notice_at fence and lease its single writer. A check-in resets the stage, and so does a
// delivered generation that leaves pending without one (supersede, consumed release). A guard-refused
// reservation keeps it, so the next delivered generation is the redelivery and its expiry owes the notice.
// A consumed prompt acknowledges nothing: a notice already claimed survives the release, blocks the
// next generation until it settles, and settling it then ends the episode at stage 0.
export const LEAD_WAKE_CADENCE_SCHEMA = `CREATE TABLE IF NOT EXISTS lead_wake_cadence (
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  token TEXT NOT NULL,
  state TEXT NOT NULL,
  attempted_at BIGINT NOT NULL,
  delivery_started_at BIGINT NOT NULL DEFAULT 0,
  delivery_fingerprint TEXT,
  latest_fingerprint TEXT,
  latest_task_id TEXT,
  latest_reason TEXT,
  latest_milestone_key TEXT,
  expiry_stage INTEGER NOT NULL DEFAULT 0,
  expiry_notice_at BIGINT NOT NULL DEFAULT 0,
  expiry_notice_owner TEXT,
  PRIMARY KEY (workspace_id, agent_id, session_id)
);`

interface Scope { workspaceId: string; agentId: string; sessionId: string }
interface Slot {
  token: string
  state: string
  attempted_at: number | string
  delivery_started_at: number | string
  delivery_fingerprint: string | null
  latest_fingerprint: string | null
  latest_task_id: string | null
  latest_reason: string | null
  latest_milestone_key: string | null
  expiry_stage: number | string
}

/** The exact expired delivery generation a notice decision was made for. */
export interface ExpiredLeadWakeGeneration { token: string; deliveryStartedAt: number }

export interface CurrentLeadWakeSlotRow {
  workspace_namespace: string
  workspace_id: string
  workspace_lead_agent_id: string | null
  agent_id: string | null
  agent_status: string | null
  agent_session_id: string | null
  session_id: string | null
  session_agent_id: string | null
  session_workspace_id: string | null
  session_status: string | null
  slot_token: string | null
  slot_state: string | null
  attempted_at: number | string | null
  delivery_started_at: number | string | null
  latest_reason: string | null
}

export const CURRENT_LEAD_WAKE_SLOT_SQL = `SELECT
  w.namespace AS workspace_namespace,
  w.id AS workspace_id,
  w.lead_agent_id AS workspace_lead_agent_id,
  ai.id AS agent_id,
  ai.status AS agent_status,
  ai.session_id AS agent_session_id,
  s.id AS session_id,
  s.agent_id AS session_agent_id,
  s.workspace_id AS session_workspace_id,
  s.status AS session_status,
  c.token AS slot_token,
  c.state AS slot_state,
  c.attempted_at AS attempted_at,
  c.delivery_started_at AS delivery_started_at,
  c.latest_reason AS latest_reason
FROM workspaces w
LEFT JOIN agent_instances ai ON ai.id = w.lead_agent_id AND ai.workspace_id = w.id
LEFT JOIN sessions s ON s.id = ai.session_id AND s.agent_id = ai.id AND s.workspace_id = w.id
LEFT JOIN lead_wake_cadence c ON c.workspace_id = w.id AND c.agent_id = ai.id AND c.session_id = s.id
WHERE w.namespace = ? AND w.id = ? AND w.lead_agent_id = ?`

async function query<T>(adapter: StorageAdapter, sql: string, values: unknown[]): Promise<T[]> {
  if (adapter.engine === 'sqlite') return adapter.requireSqlite().prepare(sql).all(...values) as T[]
  let index = 0
  return (await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), values)).rows as T[]
}

/** One read-only join for the workspace's exact current lead and active runtime session. */
export async function readCurrentLeadWakeSlot(
  adapter: StorageAdapter,
  scope: { namespace: string; workspaceId: string; leadAgentId: string }
): Promise<CurrentLeadWakeSlotRow | undefined> {
  return (await query<CurrentLeadWakeSlotRow>(adapter, CURRENT_LEAD_WAKE_SLOT_SQL,
    [scope.namespace, scope.workspaceId, scope.leadAgentId]))[0]
}

const scopeValues = (scope: Scope) => [scope.workspaceId, scope.agentId, scope.sessionId]
const WHERE_SCOPE = 'workspace_id = ? AND agent_id = ? AND session_id = ?'

export const POST_RESET_WAKE_FINGERPRINT_PREFIX = 'post-reset:'

type ReservationRefusal = 'existing_reserved' | 'existing_pending' | 'existing_pending_expired' | 'existing_notice_owed' | 'reservation_cas_lost'

export async function queuePostResetLeadWakeAttention(
  adapter: StorageAdapter,
  input: Scope & { now: number; cycleId: string; reason: string; taskId?: string }
): Promise<{ queued: boolean; coalesced: boolean; slotState?: string }> {
  const scope = scopeValues(input)
  const token = randomUUID()
  const attemptedAt = Math.max(1, Math.floor(input.now))
  const fingerprint = `${POST_RESET_WAKE_FINGERPRINT_PREFIX}${input.cycleId}`
  const taskId = input.taskId ?? 'workspace-event'
  const inserted = await query<Slot>(adapter, `INSERT INTO lead_wake_cadence
    (workspace_id, agent_id, session_id, token, state, attempted_at, latest_fingerprint, latest_task_id, latest_reason, latest_milestone_key)
    VALUES (?, ?, ?, ?, 'attention', ?, ?, ?, ?, NULL) ON CONFLICT DO NOTHING RETURNING token`,
  [...scope, token, attemptedAt, fingerprint, taskId, input.reason])
  if (inserted.length) return { queued: true, coalesced: false, slotState: 'attention' }

  const [slot] = await query<Slot>(adapter, `SELECT * FROM lead_wake_cadence WHERE ${WHERE_SCOPE}`, scope)
  if (!slot) return { queued: false, coalesced: false }
  if (slot.state === 'reserved' || slot.state === 'pending' || slot.state === 'attention') {
    return { queued: false, coalesced: true, slotState: slot.state }
  }
  const updated = await query<Slot>(adapter, `UPDATE lead_wake_cadence
    SET state = 'attention', token = ?, attempted_at = ?, latest_fingerprint = ?,
        latest_task_id = ?, latest_reason = ?, latest_milestone_key = NULL
    WHERE ${WHERE_SCOPE} AND token = ? AND state IN ('acknowledged', 'superseded') RETURNING token`,
  [token, attemptedAt, fingerprint, taskId, input.reason, ...scope, slot.token])
  if (updated.length) return { queued: true, coalesced: false, slotState: 'attention' }
  const [current] = await query<Slot>(adapter, `SELECT * FROM lead_wake_cadence WHERE ${WHERE_SCOPE}`, scope)
  return { queued: false, coalesced: Boolean(current), slotState: current?.state }
}

export async function reserveLeadWake(
  adapter: StorageAdapter,
  input: Scope & { now: number; cooldownMs: number; attentionOnly: boolean; force?: boolean; remindPendingAttention?: boolean; fingerprint?: string; taskId: string; reason: string; milestoneKey?: string; pendingExpiryMs?: number; acknowledgedRetryToken?: string }
): Promise<{ token: string; expiredRedelivery?: true; acknowledgedDeliveryStartedAt?: number } | { reason: string; refusal?: ReservationRefusal; expired?: ExpiredLeadWakeGeneration }> {
  const scope = scopeValues(input)
  const token = randomUUID()
  if (input.acknowledgedRetryToken) {
    // Retry only the acknowledged generation observed by the scheduler. A concurrent check-in,
    // new delivery, or cooldown change cannot turn this retry into a general reservation.
    const dueBy = input.now - input.cooldownMs
    const [claimed] = await query<Slot>(adapter, `UPDATE lead_wake_cadence
      SET token = ?, state = 'reserved', attempted_at = ?
      WHERE ${WHERE_SCOPE} AND token = ? AND state = 'acknowledged'
        AND delivery_fingerprint = ? AND delivery_started_at > 0
        AND delivery_started_at <= ? AND attempted_at <= ? RETURNING delivery_started_at`,
    [token, input.now, ...scope, input.acknowledgedRetryToken, input.fingerprint ?? null, dueBy, dueBy])
    return claimed
      ? { token, acknowledgedDeliveryStartedAt: Number(claimed.delivery_started_at) }
      : { reason: 'routine_lead_acknowledged_retry_changed' }
  }
  const inserted = await query<Slot>(adapter, `INSERT INTO lead_wake_cadence
    (workspace_id, agent_id, session_id, token, state, attempted_at, latest_fingerprint, latest_task_id, latest_reason, latest_milestone_key)
    VALUES (?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING token`,
  [...scope, token, input.now, input.fingerprint ?? null, input.taskId, input.reason, input.milestoneKey ?? null])
  if (inserted.length) return { token }

  // Latest state replaces obsolete routine notices; task/milestone rows remain authoritative.
  await query(adapter, `UPDATE lead_wake_cadence SET
    attempted_at = CASE WHEN state = 'attention' AND latest_fingerprint LIKE ? THEN CAST(? AS BIGINT) ELSE attempted_at END,
    latest_fingerprint = ?, latest_task_id = ?, latest_reason = ?,
    latest_milestone_key = COALESCE(?, latest_milestone_key)
    WHERE ${WHERE_SCOPE} RETURNING token`, [
    `${POST_RESET_WAKE_FINGERPRINT_PREFIX}%`,
    input.now,
    input.fingerprint ?? null,
    input.taskId,
    input.reason,
    input.milestoneKey ?? null,
    ...scope
  ])
  const [slot] = await query<Slot>(adapter, `SELECT * FROM lead_wake_cadence WHERE ${WHERE_SCOPE}`, scope)
  if (!slot) return { reason: 'routine_lead_slot_unavailable' }
  if (slot.state === 'reserved') return { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_reserved' }
  if (slot.state === 'pending') {
    const startedAt = Number(slot.delivery_started_at)
    const expired = Boolean(input.pendingExpiryMs) && !input.attentionOnly && startedAt > 0 &&
      input.now - startedAt >= Number(input.pendingExpiryMs)
    if (!expired) return { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_pending' }
    if (Number(slot.expiry_stage) > 0) {
      return { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_pending_expired',
        ...(Number(slot.expiry_stage) < 3 ? { expired: { token: slot.token, deliveryStartedAt: startedAt } } : {}) }
    }
    // The one redelivery still passes every busy, input, native-decision and hold guard downstream.
    const redelivery = await query<Slot>(adapter, `UPDATE lead_wake_cadence SET token = ?, state = 'reserved', attempted_at = ?, expiry_stage = 1
      WHERE ${WHERE_SCOPE} AND token = ? AND state = 'pending' AND expiry_stage = 0 RETURNING token`,
    [token, input.now, ...scope, slot.token])
    return redelivery.length ? { token, expiredRedelivery: true } : { reason: 'routine_lead_wake_unprocessed', refusal: 'reservation_cas_lost' }
  }
  if (slot.state === 'attention' && input.attentionOnly) return { reason: 'routine_lead_attention_coalesced' }
  if (slot.state === 'attention' && Number(slot.expiry_stage) === 2) {
    return { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_notice_owed',
      expired: { token: slot.token, deliveryStartedAt: Number(slot.delivery_started_at) } }
  }
  if (!input.force && Number(slot.delivery_started_at) && input.now - Number(slot.delivery_started_at) < input.cooldownMs) {
    return { reason: 'routine_lead_cooldown_active' }
  }
  if (!input.force && slot.state === 'attention' && input.now - Number(slot.attempted_at) < input.cooldownMs) {
    return { reason: 'routine_lead_attention_cooldown_active' }
  }
  if (!input.force && !input.remindPendingAttention && slot.state === 'acknowledged' && input.fingerprint && input.fingerprint === slot.delivery_fingerprint) {
    return { reason: 'routine_lead_state_unchanged' }
  }
  // Compare-and-swap fences simultaneous request services and independent schedulers.
  const claimed = await query<Slot>(adapter, `UPDATE lead_wake_cadence SET token = ?, state = 'reserved', attempted_at = ?
    WHERE ${WHERE_SCOPE} AND token = ? AND state IN ('attention', 'acknowledged', 'superseded') RETURNING token`,
  [token, input.now, ...scope, slot.token])
  return claimed.length ? { token } : { reason: 'routine_lead_wake_unprocessed', refusal: 'reservation_cas_lost' }
}

export async function finishLeadWake(
  adapter: StorageAdapter, scope: Scope,
  input: { token: string; delivered: boolean; now: number; fingerprint?: string; abandonedBeforeWrite?: boolean; restoreAcknowledgedAt?: number }
): Promise<void> {
  const state = input.delivered ? 'pending' : input.restoreAcknowledgedAt ? 'acknowledged' : 'attention'
  await query(adapter, `UPDATE lead_wake_cadence SET state = ?,
    delivery_started_at = COALESCE(CAST(? AS BIGINT), delivery_started_at),
    delivery_fingerprint = CASE WHEN ? = 1 THEN ? ELSE delivery_fingerprint END
    WHERE ${WHERE_SCOPE} AND token = ? AND (state = 'reserved' OR (state = 'pending' AND ? = 1)) RETURNING token`,
  [state, input.delivered ? input.now : input.restoreAcknowledgedAt ?? null,
    input.delivered ? 1 : 0, input.fingerprint ?? null, ...scopeValues(scope), input.token, input.abandonedBeforeWrite ? 1 : 0])
}

/** End a pending delivery whose prompt was proven gone from an idle composer, without an ACK. */
export async function releaseConsumedLeadWake(adapter: StorageAdapter, scope: Scope, token: string): Promise<void> {
  // The token fence lets a check-in that rotated it in the meantime win.
  await query(adapter, `UPDATE lead_wake_cadence SET state = 'attention',
    expiry_stage = CASE WHEN expiry_stage = 2 THEN 2 ELSE 0 END,
    expiry_notice_at = CASE WHEN expiry_stage = 2 THEN expiry_notice_at ELSE 0 END,
    expiry_notice_owner = CASE WHEN expiry_stage = 2 THEN expiry_notice_owner ELSE NULL END
    WHERE ${WHERE_SCOPE} AND token = ? AND state = 'pending' RETURNING token`, [...scopeValues(scope), token])
}

export async function acknowledgeLeadWake(adapter: StorageAdapter, scope: Scope): Promise<void> {
  // Cancel an in-flight reservation too: rotating the token fences its final write boundary.
  // A crashed preflight can therefore be released by a genuine recipient check-in.
  await query(adapter, `UPDATE lead_wake_cadence SET state = 'acknowledged', token = ?, expiry_stage = 0, expiry_notice_at = 0, expiry_notice_owner = NULL
    WHERE ${WHERE_SCOPE} AND state IN ('reserved', 'pending', 'attention', 'superseded') RETURNING token`,
  [randomUUID(), ...scopeValues(scope)])
}

/**
 * Claim delivery of the operator notice owed for exactly this expired generation: the first claim
 * records the intent (stage 1 -> 2); an owed notice whose holder never settled it is reclaimable
 * once its lease lapses, which replaces the owner, also after a consumed release ended the delivery. A newer or not-yet-expired generation never
 * matches. Returns the owner fence for settleLeadWakeExpiryNoticeFence, or undefined.
 */
export async function claimLeadWakeExpiryNotice(
  adapter: StorageAdapter, scope: Scope,
  input: ExpiredLeadWakeGeneration & { now: number; pendingExpiryMs: number; leaseMs: number }
): Promise<string | undefined> {
  const owner = randomUUID()
  const rows = await query<Slot>(adapter, `UPDATE lead_wake_cadence SET expiry_stage = 2, expiry_notice_at = ?, expiry_notice_owner = ?
    WHERE ${WHERE_SCOPE} AND token = ? AND (state = 'pending' OR (state = 'attention' AND expiry_stage = 2))
      AND delivery_started_at = ? AND delivery_started_at > 0 AND delivery_started_at <= ?
      AND (expiry_stage = 1 OR (expiry_stage = 2 AND expiry_notice_at <= ?)) RETURNING token`,
  [input.now, owner, ...scopeValues(scope), input.token, input.deliveryStartedAt, input.now - input.pendingExpiryMs, input.now - input.leaseMs])
  return rows.length ? owner : undefined
}

/**
 * The settlement of an owed notice (stage 2 -> 3), fenced by its current owner. It is meant to run
 * atomically with the durable notice write, so the notice exists exactly when the stage is 3 and
 * an owner whose lease was reclaimed can neither write nor settle. A notice settled after a consumed
 * release ended its delivery also ends the episode, so the next generation starts at stage 0.
 */
export function settleLeadWakeExpiryNoticeFence(
  scope: Scope, input: ExpiredLeadWakeGeneration & { owner: string }
): { sql: string; values: unknown[] } {
  return {
    sql: `UPDATE lead_wake_cadence SET expiry_stage = CASE WHEN state = 'pending' THEN 3 ELSE 0 END
      WHERE ${WHERE_SCOPE} AND token = ? AND delivery_started_at = ? AND expiry_stage = 2 AND expiry_notice_owner = ? RETURNING token`,
    values: [...scopeValues(scope), input.token, input.deliveryStartedAt, input.owner]
  }
}

/** Supersede only an older delivery generation; latest attention and delivery history survive. */
export async function supersedeLeadWakeForActivity(
  adapter: StorageAdapter, scope: Scope, activityAt: number, now: number
): Promise<void> {
  if (!Number.isFinite(activityAt) || activityAt <= 0 || !Number.isFinite(now) || activityAt > now) return
  const slot = await readLeadWakeSlot(adapter, scope)
  if (!slot || !['reserved', 'pending'].includes(slot.state) ||
    !(activityAt > Number(slot.attempted_at)) || !(activityAt > Number(slot.delivery_started_at))) return
  // State and time predicates also fence begin-delivery racing within the same token.
  await query(adapter, `UPDATE lead_wake_cadence SET state = 'superseded', token = ?, expiry_stage = 0, expiry_notice_at = 0, expiry_notice_owner = NULL
    WHERE ${WHERE_SCOPE} AND token = ? AND state = ?
      AND attempted_at < ? AND delivery_started_at < ? RETURNING token`,
  [randomUUID(), ...scopeValues(scope), slot.token, slot.state, activityAt, activityAt])
}

export async function beginLeadWakeDelivery(
  adapter: StorageAdapter, scope: Scope, input: { token: string; now: number; fingerprint?: string }
): Promise<boolean> {
  // Persist the pending boundary before terminal I/O. A crash or uncertain partial write
  // must retain the slot. This is a reservation, never a verified delivery receipt.
  const rows = await query<Slot>(adapter, `UPDATE lead_wake_cadence SET state = 'pending', delivery_started_at = ?, delivery_fingerprint = ?
    WHERE ${WHERE_SCOPE} AND token = ? AND state = 'reserved' RETURNING token`,
  [input.now, input.fingerprint ?? null, ...scopeValues(scope), input.token])
  return rows.length > 0
}

export async function readLeadWakeSlot(adapter: StorageAdapter, scope: Scope): Promise<Slot | undefined> {
  return (await query<Slot>(adapter, `SELECT * FROM lead_wake_cadence WHERE ${WHERE_SCOPE}`, scopeValues(scope)))[0]
}
