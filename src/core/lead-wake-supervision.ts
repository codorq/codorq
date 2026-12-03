import type { StorageAdapter } from '../db/adapter.js'

// A single bounded row per exact lead session records the cron-like supervision schedule.
// Delivery and recipient acknowledgement remain in lead_wake_cadence.
export const LEAD_WAKE_SUPERVISION_SCHEMA = `CREATE TABLE IF NOT EXISTS lead_wake_supervision (
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  last_activity_at BIGINT NOT NULL,
  next_due_at BIGINT NOT NULL,
  last_scheduled_period_at BIGINT NOT NULL DEFAULT 0,
  periods_scheduled BIGINT NOT NULL DEFAULT 0,
  pending_period_at BIGINT,
  pending_forced INTEGER NOT NULL DEFAULT 0,
  last_escalated_period_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, agent_id, session_id)
);`

export interface LeadSupervisionScope {
  workspaceId: string
  agentId: string
  sessionId: string
}

export interface LeadSupervisionSchedule {
  interval_sec: number
  last_activity_at: number | string
  next_due_at: number | string
  last_scheduled_period_at: number | string
  periods_scheduled: number | string
  pending_period_at: number | string | null
  pending_forced: number | boolean
  last_escalated_period_at: number | string
}

async function query<T>(adapter: StorageAdapter, sql: string, values: unknown[]): Promise<T[]> {
  if (adapter.engine === 'sqlite') return adapter.requireSqlite().prepare(sql).all(...values) as T[]
  let index = 0
  return (await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), values)).rows as T[]
}

const values = (scope: LeadSupervisionScope) => [scope.workspaceId, scope.agentId, scope.sessionId]
const WHERE_SCOPE = 'workspace_id = ? AND agent_id = ? AND session_id = ?'

export async function scheduleLeadSupervisionIntent(
  adapter: StorageAdapter,
  scope: LeadSupervisionScope,
  intervalSec: number,
  now: number
): Promise<{ due: boolean; forced: boolean; periodAt?: number; throughPeriodAt?: number; schedule: LeadSupervisionSchedule }> {
  const interval = Math.max(1, Math.ceil(intervalSec))
  const scopeValues = values(scope)
  await query(adapter, `INSERT INTO lead_wake_supervision
    (workspace_id, agent_id, session_id, interval_sec, last_activity_at, next_due_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING session_id`,
  [...scopeValues, interval, now, now + interval * 1000])

  // A setting change keeps the newer of the genuine-activity watermark and the previous
  // delivery/schedule anchor. A wake reanchors the ordinary interval without masquerading as
  // genuine work for the two-period inactivity watchdog.
  await query(adapter, `UPDATE lead_wake_supervision SET interval_sec = ?,
    next_due_at = CASE WHEN interval_sec = ? THEN next_due_at ELSE
      (CASE WHEN next_due_at - interval_sec * 1000 > last_activity_at
        THEN next_due_at - interval_sec * 1000 ELSE last_activity_at END) + ? END
    WHERE ${WHERE_SCOPE} RETURNING session_id`, [interval, interval, interval * 1000, ...scopeValues])

  // The schedule advances atomically so request services and the periodic tick cannot create
  // duplicate intents. Missed periods collapse into one pending row, while the period sequence
  // still records that each configured deadline became durable.
  const advanced = await query<LeadSupervisionSchedule>(adapter, `UPDATE lead_wake_supervision SET
    last_scheduled_period_at = next_due_at + (CAST((? - next_due_at) / (interval_sec * 1000) AS BIGINT) * interval_sec * 1000),
    periods_scheduled = periods_scheduled + CAST((? - next_due_at) / (interval_sec * 1000) AS BIGINT) + 1,
    pending_period_at = COALESCE(pending_period_at, next_due_at),
    pending_forced = CASE WHEN ? - last_activity_at >= interval_sec * 2000 THEN 1 ELSE pending_forced END,
    next_due_at = next_due_at + ((CAST((? - next_due_at) / (interval_sec * 1000) AS BIGINT) + 1) * interval_sec * 1000)
    WHERE ${WHERE_SCOPE} AND next_due_at <= ? RETURNING *`,
  [now, now, now, now, ...scopeValues, now])
  const schedule = advanced[0] || (await query<LeadSupervisionSchedule>(adapter,
    `SELECT * FROM lead_wake_supervision WHERE ${WHERE_SCOPE}`, scopeValues))[0]
  if (!schedule) throw new Error('lead supervision schedule unavailable after upsert')
  return {
    // A due period remains actionable until confirmed delivery clears it. Retrying the bounded
    // pending intent on each cheap dispatcher tick lets a busy lead receive it promptly after
    // returning idle, while the existing delivery slot and exact pending-prompt fence prevent
    // duplicate terminal submissions.
    due: advanced.length > 0 || schedule.pending_period_at !== null,
    forced: Boolean(schedule.pending_forced),
    periodAt: schedule.pending_period_at === null ? undefined : Number(schedule.pending_period_at),
    throughPeriodAt: Number(schedule.last_scheduled_period_at) || undefined,
    schedule
  }
}

export async function noteLeadSupervisionActivity(
  adapter: StorageAdapter,
  scope: LeadSupervisionScope,
  intervalSec: number,
  now: number
): Promise<void> {
  const interval = Math.max(1, Math.ceil(intervalSec))
  // PostgreSQL exposes both the existing target row and EXCLUDED in an upsert, so qualify the
  // existing watermark to keep the comparison unambiguous. SQLite accepts the same qualification.
  const currentLastActivity = 'lead_wake_supervision.last_activity_at'
  await query(adapter, `INSERT INTO lead_wake_supervision
    (workspace_id, agent_id, session_id, interval_sec, last_activity_at, next_due_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, agent_id, session_id) DO UPDATE SET
      interval_sec = excluded.interval_sec,
      last_activity_at = CASE WHEN excluded.last_activity_at > ${currentLastActivity} THEN excluded.last_activity_at ELSE ${currentLastActivity} END,
      next_due_at = CASE WHEN excluded.last_activity_at > ${currentLastActivity}
        AND excluded.last_activity_at > lead_wake_supervision.next_due_at - lead_wake_supervision.interval_sec * 1000
        THEN excluded.next_due_at ELSE lead_wake_supervision.next_due_at END,
      pending_period_at = CASE WHEN excluded.last_activity_at > ${currentLastActivity} THEN NULL ELSE lead_wake_supervision.pending_period_at END,
      pending_forced = CASE WHEN excluded.last_activity_at > ${currentLastActivity} THEN 0 ELSE lead_wake_supervision.pending_forced END,
      last_escalated_period_at = CASE WHEN excluded.last_activity_at > ${currentLastActivity} THEN 0 ELSE lead_wake_supervision.last_escalated_period_at END
    RETURNING session_id`, [...values(scope), interval, now, now + interval * 1000])
}

// A confirmed wake can start a new quiet interval, but it is not evidence that the lead did
// work. Keep that deadline anchor separate from last_activity_at, which drives the two-period
// genuine-inactivity watchdog.
export async function noteLeadSupervisionDelivery(
  adapter: StorageAdapter,
  scope: LeadSupervisionScope,
  intervalSec: number,
  now: number
): Promise<void> {
  const interval = Math.max(1, Math.ceil(intervalSec))
  await query(adapter, `INSERT INTO lead_wake_supervision
    (workspace_id, agent_id, session_id, interval_sec, last_activity_at, next_due_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, agent_id, session_id) DO UPDATE SET
      interval_sec = excluded.interval_sec,
      next_due_at = excluded.next_due_at,
      pending_period_at = NULL,
      pending_forced = 0,
      last_escalated_period_at = 0
    RETURNING session_id`, [...values(scope), interval, now, now + interval * 1000])
}

export async function markLeadSupervisionIntentDelivered(
  adapter: StorageAdapter,
  scope: LeadSupervisionScope,
  periodAt: number,
  throughPeriodAt: number,
  deliveredAt: number
): Promise<void> {
  // Clear only periods already included in the delivered generation. A newer coalesced period
  // arriving while terminal I/O was in flight remains due and forced as appropriate. PostgreSQL
  // would infer the bare millisecond parameter as integer from interval_sec and overflow.
  await query(adapter, `UPDATE lead_wake_supervision SET pending_period_at = NULL, pending_forced = 0,
    next_due_at = CAST(? AS BIGINT) + interval_sec * 1000
    WHERE ${WHERE_SCOPE} AND pending_period_at = ? AND last_scheduled_period_at <= ? RETURNING session_id`,
  [deliveredAt, ...values(scope), periodAt, throughPeriodAt])
}

// The approval_create call that opens a wait is itself a bound work call, so its own activity
// stamp may land just after the wait begins.
export const LEAD_HUMAN_WAIT_SELF_ACTIVITY_GRACE_MS = 60_000

export type HumanWaitDisposition = 'current' | 'stale' | 'unknown'

export interface HumanWaitReconciliation {
  disposition: HumanWaitDisposition
  reason: string
}

// waiting_for_human is a non-authoritative mirror of the approvals table. It is stale only when
// the evidence the caller read proves the wait obsolete: a linked approval that is no longer
// pending, or genuine work after the wait began with no newer pending approval. Absent timing is
// unknown, which callers must treat like a current wait; elapsed time alone proves nothing.
// For addressed-worker wake reconciliation, a missing linked approval is unknown unless genuine
// same-session work after the wait proves obsolescence. Lead supervision preserves its legacy
// truth table where a missing linked approval cannot hold the lead.
export function classifyHumanWaitDisposition(
  metadata: Record<string, unknown> | undefined,
  linkedApproval: { status: string; createdAt: string } | null | undefined,
  newerPendingApproval?: { id: string } | null,
  options?: { target?: 'lead' | 'worker' }
): HumanWaitReconciliation {
  if (metadata?.activityState !== 'waiting_for_human') return { disposition: 'stale', reason: 'no_wait_mirror' }
  if (newerPendingApproval) return { disposition: 'current', reason: 'newer_pending_approval' }
  const hasLinkedId = typeof metadata.waitingForHumanApprovalId === 'string'
  if (hasLinkedId && linkedApproval && linkedApproval.status !== 'pending') {
    return { disposition: 'stale', reason: `linked_approval_${linkedApproval.status}` }
  }
  const waitStartedAt = Date.parse(String(linkedApproval?.createdAt ?? metadata.activityUpdatedAt ?? ''))
  const lastWorkActivityAt = Date.parse(String(metadata.lastWorkActivityAt ?? ''))
  const hasValidTiming = Number.isFinite(waitStartedAt) && Number.isFinite(lastWorkActivityAt)
  if (hasValidTiming && lastWorkActivityAt > waitStartedAt + LEAD_HUMAN_WAIT_SELF_ACTIVITY_GRACE_MS) {
    return { disposition: 'stale', reason: 'genuine_work_after_wait' }
  }
  if (hasLinkedId && !linkedApproval) {
    if (options?.target === 'lead') {
      return { disposition: 'stale', reason: 'linked_approval_missing' }
    }
    return { disposition: 'unknown', reason: 'linked_approval_missing' }
  }
  if (options?.target !== 'lead' && hasLinkedId && linkedApproval?.status === 'pending') {
    return { disposition: 'current', reason: 'linked_approval_pending' }
  }
  if (!hasValidTiming) {
    return { disposition: 'unknown', reason: 'wait_timing_unknown' }
  }
  return { disposition: 'current', reason: hasLinkedId ? 'linked_approval_pending' : 'manual_wait' }
}

// Idle supervision is suppressed only while the lead's wait is current or unknown.
export function isLeadHumanWaitCurrent(
  metadata: Record<string, unknown> | undefined,
  linkedApproval: { status: string; createdAt: string } | null | undefined
): boolean {
  return classifyHumanWaitDisposition(metadata, linkedApproval, undefined, { target: 'lead' }).disposition !== 'stale'
}

export async function markLeadSupervisionEscalated(
  adapter: StorageAdapter,
  scope: LeadSupervisionScope,
  periodAt: number
): Promise<boolean> {
  const rows = await query<LeadSupervisionSchedule>(adapter, `UPDATE lead_wake_supervision
    SET last_escalated_period_at = ? WHERE ${WHERE_SCOPE} AND pending_period_at = ?
    AND last_escalated_period_at <> ? RETURNING session_id`, [periodAt, ...values(scope), periodAt, periodAt])
  return rows.length > 0
}
