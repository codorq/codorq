import { randomUUID } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'
import type { ContextLifecycleCycleView, ContextLifecycleMode } from './context-policy.js'
import {
  parseUsageBaseline, parseUsageReliefState, serializeUsageReliefState, usageReliefWatermarkMs,
  RELEASED_USAGE_RELIEF_PREFIX, USAGE_RELIEF_OUTCOME,
  type ContextUsageBaseline, type ContextUsageReliefState
} from './context-usage-relief.js'

// Durable context lifecycle cycles (task ecf52da7). A cycle is one runtime request that one agent,
// in one runtime session and one terminal binding, checkpoint before a compact or clear. It is the
// only thing that can authorize a driven lifecycle command, which is why every field that
// identifies the pane is fixed at issuance and compared again at acknowledgement and at execution.
//
// pending            directive issued (deliveredAt set once it actually reached the pane)
// ready              acknowledged against a checkpoint written after issuance
// awaiting_operator  ready, but the family mode or capability leaves the command to the operator
// command_delivered  command submitted; compact needs its reset receipt, clear owes re-onboarding
// completed          compact observed, clear re-onboarded, or verified operator disposition
// superseded         replaced: unanswered past cooldown, identity changed, retried or retired
// expired            legacy explicit TTL disposition; the scheduler never expires manual requests

export type ContextLifecycleAction = 'compact' | 'clear'
export const CONTEXT_LIFECYCLE_STATUSES = [
  'pending', 'ready', 'awaiting_operator', 'command_delivered', 'completed', 'superseded', 'expired'
] as const
export type ContextLifecycleStatus = typeof CONTEXT_LIFECYCLE_STATUSES[number]
export const OPEN_CONTEXT_LIFECYCLE_STATUSES: readonly ContextLifecycleStatus[] = ['pending', 'ready', 'awaiting_operator', 'command_delivered']

/** Legacy explicit expiry helper only; manual pending cycles do not hold ordinary work. */
export const AWAITING_OPERATOR_TTL_MS = 24 * 60 * 60 * 1000

export interface ContextLifecycleCycle {
  id: string
  workspaceId: string
  agentId: string
  sessionId: string
  bindingId: string
  tmuxPaneId?: string
  family: string
  action: ContextLifecycleAction
  /** The family mode in force when the cycle was issued; execution re-reads the current one. */
  mode: ContextLifecycleMode
  threshold: number
  pct: number
  issuedAt: string
  deliveredAt?: string
  acknowledgedAt?: string
  checkpointAt?: string
  completedAt?: string
  instructionReserved?: boolean
  status: ContextLifecycleStatus
  lastOutcome?: string
  deferredReason?: string
  deferredSince?: string
  operatorRemindedAt?: string
  hardNotifiedAt?: string
  /** The calibrated sample that issued the cycle; absent when unknown, never guessed. */
  baselineUsage?: ContextUsageBaseline
  /** Written only by the usage-relief evaluator, so no other cycle write can erase it. */
  usageRelief?: ContextUsageReliefState
  updatedAt: string
}

export type ContextLifecycleStoreDeps = { adapter: StorageAdapter }

function iso(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined
  return new Date(value as string | Date).toISOString()
}

function fromRow(row: any): ContextLifecycleCycle | null {
  if (!row) return null
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    sessionId: row.session_id,
    bindingId: row.binding_id,
    tmuxPaneId: row.tmux_pane_id || undefined,
    family: row.family,
    action: row.action,
    mode: row.mode,
    threshold: Number(row.threshold),
    pct: Number(row.pct),
    issuedAt: iso(row.issued_at)!,
    deliveredAt: iso(row.delivered_at),
    acknowledgedAt: iso(row.acknowledged_at),
    checkpointAt: iso(row.checkpoint_at),
    completedAt: iso(row.completed_at),
    instructionReserved: row.instruction_claim ? true : undefined,
    status: row.status,
    lastOutcome: row.last_outcome || undefined,
    deferredReason: row.deferred_reason || undefined,
    deferredSince: iso(row.deferred_since),
    operatorRemindedAt: iso(row.operator_reminded_at),
    hardNotifiedAt: iso(row.hard_notified_at),
    baselineUsage: parseUsageBaseline(row.baseline_usage_json),
    usageRelief: parseUsageReliefState(row.usage_relief_json),
    updatedAt: iso(row.updated_at)!
  }
}

async function run(deps: ContextLifecycleStoreDeps, sql: string, params: unknown[]): Promise<number> {
  if (deps.adapter.engine === 'postgres') {
    let index = 0
    const result = await deps.adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${index += 1}`), params)
    return result.rowCount ?? 0
  }
  return deps.adapter.requireSqlite().prepare(sql).run(...params as any[]).changes
}

async function select(deps: ContextLifecycleStoreDeps, sql: string, params: unknown[]): Promise<ContextLifecycleCycle[]> {
  const rows = deps.adapter.engine === 'postgres'
    ? (await (() => {
      let index = 0
      return deps.adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${index += 1}`), params)
    })()).rows
    : deps.adapter.requireSqlite().prepare(sql).all(...params as any[])
  return (rows as any[]).map((row) => fromRow(row)!)
}

export async function createCycle(
  deps: ContextLifecycleStoreDeps,
  input: Pick<ContextLifecycleCycle, 'workspaceId' | 'agentId' | 'sessionId' | 'bindingId' | 'tmuxPaneId' | 'family' | 'action' | 'mode' | 'threshold' | 'pct'> & {
    baselineUsage?: ContextUsageBaseline | null
  }
): Promise<ContextLifecycleCycle> {
  const now = new Date().toISOString()
  const id = randomUUID()
  await run(deps, `INSERT INTO context_lifecycle_cycles
    (id, workspace_id, agent_id, session_id, binding_id, tmux_pane_id, family, action, mode, threshold, pct, issued_at, status, baseline_usage_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`, [
    id, input.workspaceId, input.agentId, input.sessionId, input.bindingId, input.tmuxPaneId ?? null,
    input.family, input.action, input.mode, input.threshold, input.pct, now,
    input.baselineUsage ? JSON.stringify(input.baselineUsage) : null, now
  ])
  return (await getCycle(deps, id))!
}

export async function getCycle(deps: ContextLifecycleStoreDeps, id: string): Promise<ContextLifecycleCycle | null> {
  const [cycle] = await select(deps, 'SELECT * FROM context_lifecycle_cycles WHERE id = ?', [id])
  return cycle ?? null
}

export async function getPendingCycleForAgent(
  deps: ContextLifecycleStoreDeps,
  workspaceId: string,
  agentId: string,
  sessionId?: string
): Promise<ContextLifecycleCycle | null> {
  const sql = sessionId
    ? `SELECT * FROM context_lifecycle_cycles
       WHERE workspace_id = ? AND agent_id = ? AND session_id = ? AND status = 'pending' AND acknowledged_at IS NULL
       ORDER BY issued_at DESC LIMIT 1`
    : `SELECT * FROM context_lifecycle_cycles
       WHERE workspace_id = ? AND agent_id = ? AND status = 'pending' AND acknowledged_at IS NULL
       ORDER BY issued_at DESC LIMIT 1`
  const params = sessionId ? [workspaceId, agentId, sessionId] : [workspaceId, agentId]
  const [cycle] = await select(deps, sql, params)
  return cycle ?? null
}

export async function getAutomaticCompactBlockingWake(
  deps: ContextLifecycleStoreDeps, scope: { workspaceId: string; agentId: string; sessionId: string; bindingId: string; tmuxPaneId: string }
): Promise<ContextLifecycleCycle | null> {
  const [cycle] = await select(deps, `SELECT * FROM context_lifecycle_cycles
    WHERE workspace_id = ? AND agent_id = ? AND session_id = ? AND binding_id = ? AND tmux_pane_id = ?
      AND family = 'codex' AND action = 'compact' AND mode = 'automatic'
      AND acknowledged_at IS NOT NULL AND checkpoint_at IS NOT NULL
      AND (status IN ('ready', 'command_delivered') OR (status = 'awaiting_operator' AND last_outcome LIKE 'awaiting_operator:automatic_compact_%'))
    ORDER BY issued_at DESC LIMIT 1`, [scope.workspaceId, scope.agentId, scope.sessionId, scope.bindingId, scope.tmuxPaneId])
  return cycle ?? null
}

/** Preserve the command claim if another scheduler acquired it after this read. */
export async function requestAutomaticCompactDisposition(deps: ContextLifecycleStoreDeps, cycle: ContextLifecycleCycle, cause: string): Promise<boolean> {
  if (!['ready', 'command_delivered'].includes(cycle.status) || cycle.lastOutcome?.startsWith('command_claim:')) return false
  return (await run(deps, `UPDATE context_lifecycle_cycles
    SET status = 'awaiting_operator', last_outcome = ?, updated_at = ?
    WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(last_outcome, '') = ?`, [
    `awaiting_operator:automatic_compact_${cause}`, new Date().toISOString(), cycle.id, cycle.status, cycle.updatedAt, cycle.lastOutcome ?? ''
  ])) === 1
}

export async function listOpenCycles(deps: ContextLifecycleStoreDeps, workspaceId: string): Promise<ContextLifecycleCycle[]> {
  const placeholders = OPEN_CONTEXT_LIFECYCLE_STATUSES.map(() => '?').join(', ')
  return select(deps, `SELECT * FROM context_lifecycle_cycles WHERE workspace_id = ? AND status IN (${placeholders}) ORDER BY issued_at, id`,
    [workspaceId, ...OPEN_CONTEXT_LIFECYCLE_STATUSES])
}

/** Latest explicit cooldown disposition per recipient; timestamp ties conservatively retain a hold. */
export async function listDirectiveDispositions(deps: ContextLifecycleStoreDeps, workspaceId: string): Promise<ContextLifecycleCycle[]> {
  return select(deps, `SELECT * FROM (
    SELECT c.*, ROW_NUMBER() OVER (PARTITION BY agent_id, binding_id, session_id ORDER BY updated_at DESC,
      CASE WHEN last_outcome LIKE 'superseded:retry_by_%' THEN 1 ELSE 0 END, issued_at DESC, id DESC) AS disposition_rank
    FROM context_lifecycle_cycles c WHERE workspace_id = ? AND
      ((status = 'superseded' AND (last_outcome LIKE 'superseded:retry_by_%' OR last_outcome LIKE 'superseded:retire_by_%'))
        OR (status = 'completed' AND last_outcome LIKE 'completed:manual_by_%'))
    ) dispositions WHERE disposition_rank = 1`, [workspaceId])
}

/**
 * Moves a cycle between states only if it is still in one of `from`. Every transition goes through
 * this, so two ticks, or a tick and an acknowledgement, racing on one cycle cannot both win: the
 * loser sees `false` and must not act.
 */
export async function transitionCycle(
  deps: ContextLifecycleStoreDeps,
  id: string,
  from: readonly ContextLifecycleStatus[],
  to: ContextLifecycleStatus,
  outcome: string,
  stamps: { deliveredAt?: string; acknowledgedAt?: string; checkpointAt?: string; completedAt?: string } = {}
): Promise<boolean> {
  const now = new Date().toISOString()
  const sets = ['status = ?', 'last_outcome = ?', 'deferred_reason = NULL', 'deferred_since = NULL', 'updated_at = ?']
  const params: unknown[] = [to, outcome, now]
  for (const [key, column] of [['deliveredAt', 'delivered_at'], ['acknowledgedAt', 'acknowledged_at'], ['checkpointAt', 'checkpoint_at'], ['completedAt', 'completed_at']] as const) {
    if (stamps[key]) {
      sets.push(`${column} = ?`)
      params.push(stamps[key])
    }
  }
  const placeholders = from.map(() => '?').join(', ')
  return (await run(deps, `UPDATE context_lifecycle_cycles SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`,
    [...params, id, ...from])) === 1
}

/** A usage decision may retire only the undelivered row it actually observed. */
export async function retireUndeliveredCycleForUsage(
  deps: ContextLifecycleStoreDeps,
  snapshot: Pick<ContextLifecycleCycleView, 'id' | 'updatedAt' | 'lastOutcome'>
): Promise<boolean> {
  if (!snapshot.updatedAt) return false
  return (await run(deps, `UPDATE context_lifecycle_cycles
    SET status = 'superseded', last_outcome = 'superseded:usage_below_cycle_threshold', updated_at = ?
    WHERE id = ? AND status = 'pending' AND instruction_claim IS NULL AND delivered_at IS NULL
      AND acknowledged_at IS NULL AND checkpoint_at IS NULL AND updated_at = ?
      AND COALESCE(last_outcome, '') = ?`,
  [new Date().toISOString(), snapshot.id, snapshot.updatedAt, snapshot.lastOutcome ?? ''])) === 1
}

/** Restore the already-acknowledged cycle that an older runtime parked on model evidence. */
export async function resumeLegacyModelGatedCodexCompact(deps: ContextLifecycleStoreDeps, cycle: ContextLifecycleCycle): Promise<boolean> {
  return (await run(deps, `UPDATE context_lifecycle_cycles
    SET status = 'ready', last_outcome = 'acknowledged:current_usage_required', updated_at = ?
    WHERE id = ? AND updated_at = ? AND last_outcome = ? AND status = 'awaiting_operator'
      AND family = 'codex' AND action = 'compact' AND mode = 'automatic'
      AND last_outcome IN ('awaiting_operator:recovery_model_missing', 'awaiting_operator:recovery_baseline_missing')
      AND acknowledged_at >= issued_at AND checkpoint_at >= issued_at`,
  [new Date().toISOString(), cycle.id, cycle.updatedAt, cycle.lastOutcome])) === 1
}

/** Notes why a cycle did not move this tick, without changing its state. */
export async function recordCycleOutcome(deps: ContextLifecycleStoreDeps, id: string, outcome: string, pendingDirectiveOnly = false): Promise<void> {
  const now = new Date().toISOString()
  const filter = pendingDirectiveOnly ? " AND status = 'pending' AND instruction_claim IS NULL" : ''
  if (outcome.startsWith('deferred:')) {
    await run(deps, `UPDATE context_lifecycle_cycles
      SET last_outcome = ?, deferred_reason = ?,
        deferred_since = CASE WHEN deferred_reason = ? AND deferred_since IS NOT NULL THEN deferred_since ELSE ? END,
        updated_at = ?
      WHERE id = ?${filter}`,
    [outcome, outcome, outcome, now, now, id])
    return
  }
  await run(deps, `UPDATE context_lifecycle_cycles SET last_outcome = ?, deferred_reason = NULL, deferred_since = NULL, updated_at = ? WHERE id = ?${filter}`,
    [outcome, now, id])
}

/** One writer for a pending Claude compact instruction, across scheduler processes. */
export async function claimCycleInstruction(deps: ContextLifecycleStoreDeps, cycle: ContextLifecycleCycle): Promise<string | null> {
  if (cycle.family !== 'claude' || cycle.action !== 'compact' || !cycle.tmuxPaneId || cycle.mode === 'disabled') return null
  const claim = randomUUID()
  const moved = await run(deps, `UPDATE context_lifecycle_cycles
    SET instruction_claim = ?, last_outcome = 'checkpoint_instruction_reserved', updated_at = ?
    WHERE id = ? AND workspace_id = ? AND agent_id = ? AND session_id = ? AND binding_id = ? AND tmux_pane_id = ?
      AND family = 'claude' AND action = 'compact' AND mode = ? AND status = 'pending'
      AND delivered_at IS NULL AND acknowledged_at IS NULL AND instruction_claim IS NULL
      AND updated_at = ? AND COALESCE(last_outcome, '') = ?`,
  [claim, new Date().toISOString(), cycle.id, cycle.workspaceId, cycle.agentId, cycle.sessionId,
    cycle.bindingId, cycle.tmuxPaneId, cycle.mode, cycle.updatedAt, cycle.lastOutcome ?? ''])
  return moved === 1 ? claim : null
}

/** An interrupted or possibly effective write keeps its claim. Only its owner can settle. */
export async function settleCycleInstruction(deps: ContextLifecycleStoreDeps, input: {
  id: string; claim: string; attempted: boolean; verified: boolean; reason: string
}): Promise<boolean> {
  const now = new Date().toISOString()
  if (input.verified && input.attempted) {
    // A fast agent can ACK before the verified submission is stored.
    return (await run(deps, `UPDATE context_lifecycle_cycles SET delivered_at = ?, instruction_claim = NULL,
      last_outcome = CASE WHEN status = 'pending' THEN 'directive_delivered' ELSE last_outcome END,
      updated_at = CASE WHEN status = 'pending' THEN ? ELSE updated_at END
      WHERE id = ? AND instruction_claim = ? AND delivered_at IS NULL AND (status = 'pending' OR (
        acknowledged_at IS NOT NULL AND status IN ('ready', 'awaiting_operator', 'command_delivered', 'completed')
      ))`, [now, now, input.id, input.claim])) === 1
  }
  const outcome = input.attempted || input.reason === 'prompt_exceeds_composer_budget'
    ? `deferred:${input.reason}` : `deferred:before_write:${input.reason}`
  return (await run(deps, `UPDATE context_lifecycle_cycles SET instruction_claim = ?, last_outcome = ?, updated_at = ?
    WHERE id = ? AND instruction_claim = ? AND status = 'pending' AND delivered_at IS NULL AND acknowledged_at IS NULL`,
  [input.attempted ? input.claim : null, outcome, now, input.id, input.claim])) === 1
}

/** One command owner across scheduler instances. A crashed claim is never replay authority. */
export async function claimCycleCommand(deps: ContextLifecycleStoreDeps, cycle: ContextLifecycleCycle): Promise<string | null> {
  if (cycle.mode !== 'automatic') return null
  const claim = `command_claim:${randomUUID()}`
  const moved = await run(deps, `UPDATE context_lifecycle_cycles SET last_outcome = ?, updated_at = ?
    WHERE id = ? AND status = 'ready' AND mode = 'automatic' AND updated_at = ?
      AND acknowledged_at IS NOT NULL AND checkpoint_at IS NOT NULL AND checkpoint_at >= issued_at
      AND COALESCE(last_outcome, '') NOT LIKE 'command_claim:%'`,
  [claim, new Date().toISOString(), cycle.id, cycle.updatedAt])
  return moved === 1 ? claim : null
}

/** No write: retry later. Any attempted write: wait for native reset proof, never paste twice. */
export async function settleCycleCommand(deps: ContextLifecycleStoreDeps, input: {
  id: string; claim: string; attempted: boolean; outcome: string
}): Promise<boolean> {
  const now = new Date().toISOString()
  if (!input.attempted && input.outcome.startsWith('deferred:')) {
    return (await run(deps, `UPDATE context_lifecycle_cycles
      SET status = 'ready', last_outcome = ?, deferred_reason = ?,
        deferred_since = CASE WHEN deferred_reason = ? AND deferred_since IS NOT NULL THEN deferred_since ELSE ? END,
        updated_at = ?
      WHERE id = ? AND status = 'ready' AND last_outcome = ?`,
    [input.outcome, input.outcome, input.outcome, now, now, input.id, input.claim])) === 1
  }
  return (await run(deps, `UPDATE context_lifecycle_cycles
    SET status = ?, last_outcome = ?, deferred_reason = NULL, deferred_since = NULL, updated_at = ?
    WHERE id = ? AND status = 'ready' AND last_outcome = ?`,
  [input.attempted ? 'command_delivered' : 'ready', input.outcome, now, input.id, input.claim])) === 1
}

export async function markCycleDelivered(deps: ContextLifecycleStoreDeps, id: string): Promise<boolean> {
  const now = new Date().toISOString()
  return (await run(deps, `UPDATE context_lifecycle_cycles SET delivered_at = ?, last_outcome = 'directive_delivered', updated_at = ?
    WHERE id = ? AND status = 'pending' AND delivered_at IS NULL AND instruction_claim IS NULL`, [now, now, id])) === 1
}

export type AcknowledgementRefusal =
  | 'not_found'
  | 'not_pending'
  | 'workspace_mismatch'
  | 'agent_mismatch'
  | 'session_mismatch'
  | 'binding_mismatch'
  | 'action_mismatch'
  | 'checkpoint_predates_cycle'
  | 'checkpoint_refresh_not_current'

/**
 * The checkpoint gate. The caller has already proved who is calling (transport-verified session,
 * the agent that owns it, its current binding) and that a structured checkpoint was just written;
 * this checks the exact issued cycle. A READY Codex compact may refresh its checkpoint proof
 * through the explicit service path; command ownership and submission remain one-use.
 */
export async function acknowledgeCycle(deps: ContextLifecycleStoreDeps, input: {
  id: string
  workspaceId: string
  agentId: string
  sessionId: string
  bindingId: string
  action: ContextLifecycleAction
  checkpointAt: string
  /** Internal service opt-in after checking the newly written record and current recipient. */
  refreshReady?: boolean
}): Promise<{ ok: true; cycle: ContextLifecycleCycle } | { ok: false; reason: AcknowledgementRefusal; cycle?: ContextLifecycleCycle }> {
  const cycle = await getCycle(deps, input.id)
  if (!cycle) return { ok: false, reason: 'not_found' }
  const refresh = input.refreshReady === true && cycle.status === 'ready' &&
    cycle.family === 'codex' && cycle.action === 'compact' && cycle.mode === 'automatic'
  if (cycle.status !== 'pending' && !refresh) return { ok: false, reason: 'not_pending', cycle }
  if (cycle.workspaceId !== input.workspaceId) return { ok: false, reason: 'workspace_mismatch', cycle }
  if (cycle.agentId !== input.agentId) return { ok: false, reason: 'agent_mismatch', cycle }
  if (cycle.sessionId !== input.sessionId) return { ok: false, reason: 'session_mismatch', cycle }
  if (cycle.bindingId !== input.bindingId) return { ok: false, reason: 'binding_mismatch', cycle }
  if (cycle.action !== input.action) return { ok: false, reason: 'action_mismatch', cycle }
  if (Date.parse(input.checkpointAt) < Date.parse(cycle.issuedAt)) return { ok: false, reason: 'checkpoint_predates_cycle', cycle }
  if (refresh) {
    const checkpointAt = Date.parse(input.checkpointAt)
    if (!Number.isFinite(checkpointAt) || checkpointAt > Date.now() || !cycle.checkpointAt || !cycle.acknowledgedAt ||
      checkpointAt < Date.parse(cycle.checkpointAt)) return { ok: false, reason: 'checkpoint_refresh_not_current', cycle }
    // Never overwrite an in-flight command claim or reopen an attempted/uncertain command.
    // Millisecond updated_at is not unique: compare the observed proof/outcome and enforce
    // monotonicity against the persisted row, not only the earlier read.
    // Keep original acknowledgement/issuance/mode/threshold and update only the checkpoint proof.
    const moved = await run(deps, `UPDATE context_lifecycle_cycles
      SET checkpoint_at = ?, updated_at = ?, last_outcome = 'checkpoint_refreshed'
      WHERE id = ? AND status = 'ready' AND updated_at = ?
        AND checkpoint_at = ? AND checkpoint_at <= ? AND COALESCE(last_outcome, '') = ?
        AND COALESCE(last_outcome, '') NOT LIKE 'command_%'`,
    [input.checkpointAt, new Date().toISOString(), cycle.id, cycle.updatedAt,
      cycle.checkpointAt, input.checkpointAt, cycle.lastOutcome ?? ''])
    if (moved !== 1) return { ok: false, reason: 'checkpoint_refresh_not_current', cycle: (await getCycle(deps, cycle.id)) ?? cycle }
    return { ok: true, cycle: (await getCycle(deps, cycle.id))! }
  }
  const acknowledgedAt = new Date().toISOString()
  const moved = await transitionCycle(deps, cycle.id, ['pending'], 'ready', 'acknowledged', { acknowledgedAt, checkpointAt: input.checkpointAt })
  if (!moved) return { ok: false, reason: 'not_pending', cycle: (await getCycle(deps, cycle.id)) ?? cycle }
  return { ok: true, cycle: (await getCycle(deps, cycle.id))! }
}

/**
 * Legacy explicit expiry, never called by the scheduler. Measured from
 * the acknowledgement, which is when the item started waiting; updated_at would move every time an
 * outcome is noted and could hold an item open indefinitely.
 */
export async function expireAwaitingOperatorCycles(deps: ContextLifecycleStoreDeps, workspaceId: string, nowMs: number): Promise<number> {
  const cutoff = new Date(nowMs - AWAITING_OPERATOR_TTL_MS).toISOString()
  const now = new Date(nowMs).toISOString()
  return run(deps, `UPDATE context_lifecycle_cycles SET status = 'expired', last_outcome = 'expired:awaiting_operator_ttl', updated_at = ?
    WHERE workspace_id = ? AND status = 'awaiting_operator' AND COALESCE(acknowledged_at, issued_at) < ?`, [now, workspaceId, cutoff])
}

/** Only explicit, verified client reset events enter here; never a percentage or delivery receipt. */
export async function reconcileObservedReset(deps: ContextLifecycleStoreDeps, input: {
  workspaceId: string
  agentId: string
  sessionId: string
  bindingId: string
  tmuxPaneId: string
  family: string
  action: ContextLifecycleAction
  observedAt: string
  source: 'session_start' | 'native_boundary'
  nowMs: number
  cycleId?: string
}): Promise<string[]> {
  // Freshness is event ordering, not elapsed time: a boundary must follow the cycle's issue and
  // may not be in the future. A deferred observation can therefore arrive long after the boundary.
  const at = Date.parse(input.observedAt)
  if (!Number.isFinite(at) || at > input.nowMs) return []
  const completed: string[] = []
  const exact = input.cycleId ? await getCycle(deps, input.cycleId) : null
  const cycles = input.cycleId ? (exact ? [exact] : []) : await listOpenCycles(deps, input.workspaceId)
  for (const cycle of cycles) {
    if (cycle.workspaceId !== input.workspaceId || cycle.agentId !== input.agentId || cycle.sessionId !== input.sessionId ||
      cycle.bindingId !== input.bindingId || cycle.tmuxPaneId !== input.tmuxPaneId ||
      cycle.family !== input.family || cycle.action !== input.action ||
      at <= Date.parse(cycle.issuedAt)) continue
    // A compact that happened before the checkpoint still fulfils the request, with provenance that
    // says so. A clear keeps its stricter rule: only a reset after the acknowledgement counts.
    const beforeCheckpoint = Boolean(cycle.acknowledgedAt && at < Date.parse(cycle.acknowledgedAt))
    if (beforeCheckpoint && cycle.action !== 'compact') continue
    // A driven clear still owns a re-onboarding nudge. Observation cannot consume that obligation.
    if (cycle.status === 'command_delivered' && cycle.action === 'clear') continue
    if (await transitionCycle(deps, cycle.id, ['pending', 'ready', 'awaiting_operator', 'command_delivered'], 'completed',
      `completed:observed_${input.source}${beforeCheckpoint ? '_before_checkpoint' : ''}`, { completedAt: input.observedAt })) completed.push(cycle.id)
  }
  return completed
}

/**
 * A verified compact boundary after an awaiting clear's checkpoint cannot complete that clear, but
 * the clear can no longer be what protects the pane, and leaving it open suppresses every new
 * directive. It is released as superseded with the reason; the row and its history stay.
 */
export async function supersedeClearsAfterObservedCompaction(deps: ContextLifecycleStoreDeps, input: {
  workspaceId: string
  agentId: string
  sessionId: string
  bindingId: string
  tmuxPaneId: string
  family: string
  observedAt: string
  nowMs: number
}): Promise<string[]> {
  const at = Date.parse(input.observedAt)
  if (!Number.isFinite(at) || at > input.nowMs) return []
  const superseded: string[] = []
  for (const cycle of await listOpenCycles(deps, input.workspaceId)) {
    if (cycle.action !== 'clear' || cycle.status !== 'awaiting_operator' || !cycle.checkpointAt ||
      cycle.agentId !== input.agentId || cycle.sessionId !== input.sessionId ||
      cycle.bindingId !== input.bindingId || cycle.tmuxPaneId !== input.tmuxPaneId ||
      cycle.family !== input.family ||
      at <= Date.parse(cycle.issuedAt) || at <= Date.parse(cycle.checkpointAt)) continue
    // The boundary is recorded as completedAt so the superseded row also fences usage samples that
    // predate the compaction; it does not claim the clear ran.
    if (await transitionCycle(deps, cycle.id, ['awaiting_operator'], 'superseded', 'superseded:compacted_after_checkpoint', { completedAt: input.observedAt })) superseded.push(cycle.id)
  }
  return superseded
}

/** Persisted reset fences survive scheduler restart; retain the latest one per binding. */
export async function listObservedResetFences(deps: ContextLifecycleStoreDeps, workspaceId: string): Promise<ContextLifecycleCycle[]> {
  return select(deps, `SELECT c.* FROM context_lifecycle_cycles c
    WHERE c.workspace_id = ? AND ((c.status = 'completed' AND c.last_outcome IN ('completed:observed_session_start', 'completed:observed_native_boundary', 'completed:observed_session_start_before_checkpoint', 'completed:observed_native_boundary_before_checkpoint'))
        OR (c.status = 'superseded' AND c.last_outcome = 'superseded:compacted_after_checkpoint'))
      AND NOT EXISTS (SELECT 1 FROM context_lifecycle_cycles newer
        WHERE newer.workspace_id = c.workspace_id AND newer.binding_id = c.binding_id AND newer.agent_id = c.agent_id
          AND ((newer.status = 'completed' AND newer.last_outcome IN ('completed:observed_session_start', 'completed:observed_native_boundary', 'completed:observed_session_start_before_checkpoint', 'completed:observed_native_boundary_before_checkpoint'))
            OR (newer.status = 'superseded' AND newer.last_outcome = 'superseded:compacted_after_checkpoint'))
          AND newer.completed_at > c.completed_at)`, [workspaceId])
}

/** Reserve one operator reminder atomically without changing acknowledgement or cycle outcome. */
export async function claimOperatorReminder(deps: ContextLifecycleStoreDeps, input: {
  cycle: ContextLifecycleCycle
  nowMs: number
  intervalMs: number
  hard: boolean
}): Promise<boolean> {
  const { cycle, nowMs, intervalMs, hard } = input
  const now = new Date(nowMs).toISOString()
  const cutoff = new Date(nowMs - intervalMs).toISOString()
  return (await run(deps, `UPDATE context_lifecycle_cycles
    SET operator_reminded_at = ?, hard_notified_at = CASE WHEN ? = 1 THEN ? ELSE hard_notified_at END
    WHERE id = ? AND status = 'awaiting_operator'
      AND (COALESCE(operator_reminded_at, acknowledged_at, issued_at) <= ? OR (? = 1 AND hard_notified_at IS NULL))
      AND EXISTS (SELECT 1 FROM terminal_bindings b WHERE b.id = context_lifecycle_cycles.binding_id
        AND b.agent_id = context_lifecycle_cycles.agent_id AND b.session_id = context_lifecycle_cycles.session_id
        AND b.status IN ('live', 'stale')
        AND (context_lifecycle_cycles.tmux_pane_id IS NULL OR b.tmux_pane_id = context_lifecycle_cycles.tmux_pane_id))
      AND EXISTS (SELECT 1 FROM agent_instances a WHERE a.id = context_lifecycle_cycles.agent_id
        AND a.session_id = context_lifecycle_cycles.session_id AND a.status IN ('active', 'idle'))`, [now, hard ? 1 : 0, now, cycle.id, cutoff, hard ? 1 : 0])) === 1
}

/** Records the pending relief progress of a cycle that is still waiting and unreleased. */
export async function writeUsageReliefProgress(deps: ContextLifecycleStoreDeps, id: string, state: ContextUsageReliefState): Promise<boolean> {
  if (state.state === 'released') return false
  return (await run(deps, `UPDATE context_lifecycle_cycles SET usage_relief_json = ?, updated_at = ?
    WHERE id = ? AND status = 'awaiting_operator' AND (usage_relief_json IS NULL OR usage_relief_json NOT LIKE ?)`,
  [serializeUsageReliefState(state), new Date().toISOString(), id, `${RELEASED_USAGE_RELIEF_PREFIX}%`])) === 1
}

/**
 * Releases an awaiting cycle on sustained observed relief. The released state, not last_outcome, is
 * the record of the release and its watermark; completed_at stays NULL because no reset was seen.
 */
export async function releaseCycleForUsageRelief(deps: ContextLifecycleStoreDeps, id: string, state: ContextUsageReliefState): Promise<boolean> {
  if (state.state !== 'released') return false
  return (await run(deps, `UPDATE context_lifecycle_cycles SET status = 'superseded', last_outcome = ?, usage_relief_json = ?, updated_at = ?
    WHERE id = ? AND status = 'awaiting_operator'`,
  [USAGE_RELIEF_OUTCOME, serializeUsageReliefState(state), new Date().toISOString(), id])) === 1
}

/** Released rows inspected per exact binding and agent; later ones are older than these. */
export const USAGE_RELIEF_WATERMARK_SCAN_LIMIT = 4

/**
 * The latest valid relief watermark per exact binding and agent among the given bindings. The query
 * returns at most USAGE_RELIEF_WATERMARK_SCAN_LIMIT released rows per pair; malformed or future
 * watermarks are dropped, which leaves that pane with its verified reset fences only.
 */
export async function listUsageReliefWatermarks(deps: ContextLifecycleStoreDeps, input: {
  workspaceId: string
  bindings: ReadonlyArray<{ id: string; agentId: string }>
  nowMs: number
}): Promise<ContextLifecycleCycle[]> {
  if (input.bindings.length === 0) return []
  const wanted = new Set(input.bindings.map((binding) => `${binding.id}\u0000${binding.agentId}`))
  const bindingIds = [...new Set(input.bindings.map((binding) => binding.id))]
  const rows = await select(deps, `SELECT * FROM (
      SELECT c.*, ROW_NUMBER() OVER (PARTITION BY c.binding_id, c.agent_id ORDER BY c.issued_at DESC, c.id DESC) AS relief_rank
      FROM context_lifecycle_cycles c
      WHERE c.workspace_id = ? AND c.binding_id IN (${bindingIds.map(() => '?').join(', ')}) AND c.usage_relief_json LIKE ?
    ) ranked WHERE relief_rank <= ?`,
  [input.workspaceId, ...bindingIds, `${RELEASED_USAGE_RELIEF_PREFIX}%`, USAGE_RELIEF_WATERMARK_SCAN_LIMIT])
  const latest = new Map<string, { cycle: ContextLifecycleCycle; at: number }>()
  for (const cycle of rows) {
    const key = `${cycle.bindingId}\u0000${cycle.agentId}`
    const at = usageReliefWatermarkMs(cycle.usageRelief)
    if (!wanted.has(key) || !Number.isFinite(at) || at > input.nowMs) continue
    if ((latest.get(key)?.at ?? -Infinity) < at) latest.set(key, { cycle, at })
  }
  return [...latest.values()].map((entry) => entry.cycle)
}
