import { TERMINAL_AGENT_EXIT_REASONS } from './agent-end-state.js'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { pruneAgentWorktree } from '../git-worktree.js'
import { collectTaskBranches, collectTaskWorktreePaths, holdsCustody, safeRealpath } from './worktree-close-retire.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { RuntimeLogger } from '../runtime/logger.js'
import type { WorkspaceRecord } from './workspaces.js'
import type { RecordLeadTransitionInput } from './lead-state.js'
import type { StaleAgentRef } from './assignment-recovery-store.js'
import * as assignmentRecoveryStore from './assignment-recovery-store.js'
import {
  isProcessAlive,
  isProcessDefinitelyDead,
  DEFAULT_AGENT_HEARTBEAT_TTL_MS,
  HEARTBEAT_TTL_EXPIRED_EXIT_REASON,
  BOUND_SESSION_PROCESS_DEAD_EXIT_REASON
} from './agent-liveness.js'
export { BOUND_SESSION_PROCESS_DEAD_EXIT_REASON } from './agent-liveness.js'
import {
  collectAgentOccupiedPanes,
  decideTerminalPhantoms,
  TERMINAL_PHANTOM_EXIT_REASONS,
  type PanePresence,
  type TerminalBackedAgentSnapshot,
  type TerminalPhantomDecision,
  type TerminalBindingSnapshot
} from './terminal-identity-liveness.js'

export type ReaperGuardState = {
  inFlight: boolean
  lastErrorKey: string | null
  lastErrorLoggedAt: number
  consecutiveErrors: number
}

const reaperStateByDb = new WeakMap<object, ReaperGuardState>()

// A bounded expiry rests on process evidence, not on a heartbeat gap, so it needs the same
// protection a terminal phantom gets: a late or in-flight heartbeat arriving after the sweep must
// not flip the row back to 'active'. A heartbeat is not evidence that the process came back — the
// way back is agent_register/session_start, which re-establishes live evidence and clears the
// exit reason.
//
// The TTL sweep needs it for a second reason. A heartbeat-gap expiry that leaves the session
// revivable leaves the two halves of the runtime disagreeing: the agent row reads expired, so
// workspace_my_work refuses and tells the pane to re-register, while the still-active session
// keeps the rebind guard answering "already live" and refusing exactly that. Stamping the reason
// makes the expiry stick until a real registration, so the two answers cannot diverge.
const NON_REACTIVATABLE_EXIT_REASON_VALUES = [
  ...TERMINAL_PHANTOM_EXIT_REASONS,
  ...TERMINAL_AGENT_EXIT_REASONS,
  BOUND_SESSION_PROCESS_DEAD_EXIT_REASON,
  HEARTBEAT_TTL_EXPIRED_EXIT_REASON
]
const NON_REACTIVATABLE_EXIT_REASON_PLACEHOLDERS = NON_REACTIVATABLE_EXIT_REASON_VALUES.map(() => '?').join(',')

// Protecting only the agent row is not enough. A heartbeat also revives the sessions row and every
// terminal binding attached to it, so an orphan touch after a non-reactivatable expiry would leave
// live session and pane evidence behind an expired identity — exactly the state occupancy and
// session resolution read as a running agent. These predicates carry the same rule to those two
// tables: while the session still resolves to a non-reactivatable identity, nothing about it is
// revived. The guard is written as a subquery rather than a pre-read so the decision and the write
// happen in one statement.
const NON_REACTIVATABLE_SESSION_EXISTS_SQLITE = `EXISTS (
          SELECT 1 FROM agent_instances
          WHERE session_id = ? AND (exit_reason IN (${NON_REACTIVATABLE_EXIT_REASON_PLACEHOLDERS}) OR status IN ('expired', 'transport_dead'))
        )`

// The refusal above is too broad on its own: session ids are shared across identity
// generations, so an expired mis-minted sibling (exit_reason bindings-replaced /
// heartbeat-ttl-expired) poisoned the session of a LIVE agent forever -- every
// session-touch for the lead's session was a silent no-op while its heartbeat daemon
// ran perfectly, and the row expired the moment its own MCP traffic paused (task
// b4b34f36, finding 8422d5d4; measured live: sessions.updated_at frozen across a 50s
// window while daemon 96580 ticked). A session that ALSO resolves to a live active,
// non-poisoned row is not a phantom's session: revival of the session and binding
// must land. A session held ONLY by non-reactivatable rows keeps refusing -- that is
// the phantom protection this guard exists for.
const NON_REACTIVATABLE_SESSION_POISONED_SQLITE = `(
        EXISTS (
          SELECT 1 FROM agent_instances
          WHERE session_id = ? AND (exit_reason IN (${NON_REACTIVATABLE_EXIT_REASON_PLACEHOLDERS}) OR status IN ('expired', 'transport_dead'))
        )
        AND NOT EXISTS (
          SELECT 1 FROM agent_instances
          WHERE session_id = ? AND status = 'active'
            AND (exit_reason IS NULL OR exit_reason NOT IN (${NON_REACTIVATABLE_EXIT_REASON_PLACEHOLDERS}))
        )
      )`

const nonReactivatableSessionPoisonedPostgres = (sessionParam: string, reasonsParam: string) => `(
        EXISTS (
          SELECT 1 FROM agent_instances
          WHERE session_id = ${sessionParam} AND (exit_reason = ANY(${reasonsParam}::text[]) OR status IN ('expired', 'transport_dead'))
        )
        AND NOT EXISTS (
          SELECT 1 FROM agent_instances
          WHERE session_id = ${sessionParam} AND status = 'active'
            AND (exit_reason IS NULL OR exit_reason <> ALL(${reasonsParam}::text[]))
        )
      )`

const nonReactivatableSessionExistsPostgres = (sessionParam: string, reasonsParam: string) => `EXISTS (
          SELECT 1 FROM agent_instances
          WHERE session_id = ${sessionParam} AND (exit_reason = ANY(${reasonsParam}::text[]) OR status IN ('expired', 'transport_dead'))
        )`

// The last thing standing between a rebind and a wrongly cleared lead lock: re-assert at write time
// that the agent the sweep decided about is still expired.
const STILL_EXPIRED_AGENT_EXISTS_SQLITE = `EXISTS (
          SELECT 1 FROM agent_instances WHERE id = ? AND status = 'expired'
        )`

const stillExpiredAgentExistsPostgres = (agentParam: string) => `EXISTS (
          SELECT 1 FROM agent_instances WHERE id = ${agentParam} AND status = 'expired'
        )`

export function getReaperGuardState(key: object): ReaperGuardState {
  let state = reaperStateByDb.get(key)
  if (!state) {
    state = { inFlight: false, lastErrorKey: null, lastErrorLoggedAt: 0, consecutiveErrors: 0 }
    reaperStateByDb.set(key, state)
  }
  return state
}

function isPostgresDeadlock(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (code === '40P01') return true
  const message = err instanceof Error ? err.message : String((err as { message?: unknown }).message ?? '')
  return /deadlock detected/i.test(message)
}

type StaleAgentCandidate = StaleAgentRef & {
  sessionPid: number | null
  sessionId?: string | null
  hasLiveBinding?: number | boolean | null
  sessionUpdatedAt?: string | Date | null
  agentUpdatedAt?: string | Date | null
}

/** A presence daemon's channel-state claim, as `getActiveChannelStateFiles` reports it. */
export type ChannelStateClaim = {
  agentId: string
  sessionId: string | null
  watchPid: number | null
}

function timestampMs(value: string | Date | null | undefined): number | undefined {
  if (!value) return undefined
  const ms = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/**
 * True when a terminal-bound identity's own process is provably gone, so the sweep may
 * expire it now instead of waiting out the heartbeat TTL. A surviving pane is not evidence
 * either way — after the CLI exits the pane stays, and whatever runs there next (a shell,
 * vim, a stray npm) belongs to the operator, not to the identity — so the pane's current
 * command is never consulted here.
 *
 * The three guards below are what keep this from reaping live agents:
 *  - only terminal-bound identities qualify. An agent with no binding has no pane-owned
 *    process to prove anything about, and a dead stored pid there can simply mean it
 *    re-bound elsewhere; those keep the TTL rule.
 *  - any live evidence wins. A live session pid, or a live watchPid on a claim naming this
 *    exact session, ends the check immediately.
 *  - death must be proven, not assumed. `isProcessDefinitelyDead` accepts only ESRCH, and a
 *    pid-less session with no claim at all yields no evidence, so it also keeps the TTL rule.
 *    Unreadable evidence must never read as a corpse.
 */
export function boundSessionProcessIsProvenDead(
  row: StaleAgentCandidate,
  claims: readonly ChannelStateClaim[]
): boolean {
  if (!row.hasLiveBinding) return false
  const claim = row.sessionId
    ? claims.find((state) => state.agentId === row.id && state.sessionId === row.sessionId)
    : undefined
  if (isProcessAlive(row.sessionPid)) return false
  if (claim && isProcessAlive(claim.watchPid)) return false
  if (typeof row.sessionPid === 'number' && row.sessionPid > 0) return isProcessDefinitelyDead(row.sessionPid)
  return claim ? isProcessDefinitelyDead(claim.watchPid) : false
}

/**
 * Whether the TTL sweep may expire this candidate.
 *
 * `agentOccupiedPaneIds` is what resolves the presence-mode contradiction (task 07520eba).
 * `docs/agents/AGENT_GUIDELINES.md` tells an idle agent to stay registered and not to unregister,
 * while the heartbeat TTL expired it for exactly that idleness — so the agent that obeyed the
 * guidance was the one that got reaped. Measured on the live fleet: ag-codorq-zeta was expired six
 * times in roughly 25 hours with its pane alive, running its CLI, and idle. The guidance is right
 * and the TTL was wrong, so an idle-but-live pane now keeps its identity.
 *
 * The evidence is the pane's current command, never the binding's existence. A pane outlives the
 * CLI that ran in it, so binding-as-liveness would make bound agents immortal — the hazard task
 * acd7f7d8 refused to take fleet-wide, correctly. A non-shell current command is positive evidence
 * that something is running there; a pane that fell back to a bare shell has no agent and is
 * expired exactly as before.
 *
 * Order matters. Proven-dead process evidence is checked FIRST and still wins: if this identity's
 * own session process is a corpse, whatever occupies the pane now is not it.
 */
function shouldExpireStaleAgentCandidate(
  row: StaleAgentCandidate,
  staleThreshold: string,
  claims: readonly ChannelStateClaim[] = [],
  agentOccupiedPaneIds: ReadonlySet<string> = new Set()
): boolean {
  if (isProcessAlive(row.sessionPid)) return false
  if (boundSessionProcessIsProvenDead(row, claims)) return true
  if (agentOccupiedPaneIds.has(row.id)) return false
  const thresholdMs = Date.parse(staleThreshold)
  if (Number.isNaN(thresholdMs)) return true
  const sessionMs = timestampMs(row.sessionUpdatedAt)
  const heartbeatMs = sessionMs ?? timestampMs(row.agentUpdatedAt) ?? 0
  return heartbeatMs <= thresholdMs
}

// A live binding whose own session process is gone is the bounded-expiry case; the candidate
// query has to offer those rows even when the heartbeat is still fresh, or the sweep would
// never see them before the TTL elapses.
const LIVE_BINDING_EXISTS_SQL = `
  EXISTS (
    SELECT 1 FROM terminal_bindings tb
    WHERE tb.agent_id = ai.id AND tb.session_id = ai.session_id AND tb.status = 'live'
  )
`

function readChannelStateClaims(deps: AgentLivenessReaperDeps): ChannelStateClaim[] {
  try {
    return deps.getActiveChannelStateFiles?.() ?? []
  } catch {
    return []
  }
}

/** A bounded-expiry decision, pinned to the exact session the process evidence was read for. */
type BoundDeadRef = StaleAgentRef & { sessionId: string }

export interface LeadLockReleaseEvent {
  workspaceId: string
  leadAgentId: string
  previousLeadState: string | null
  newLeadState: 'stale_locked' | 'missing'
  /** true when the lock is gone and nobody holds it — the state that must never be silent. */
  leaderless: boolean
  reason: string
}

export interface ExpiredLeadLockDecision {
  leadState: 'stale_locked' | 'missing'
  /** null releases the lock; the agent's own id retains it in recoverable form. */
  leadAgentId: string | null
  reason: string
}

/**
 * What happens to the lead lock when the lead's agent row expires.
 *
 * A lead is least heartbeat-chatty exactly when it is doing its job: waiting on agents, thinking,
 * or idle between operator turns. So heartbeat cadence alone cannot separate "coordinating" from
 * "terminal died", and keying the lock on it targets the lead specifically. `bindingResolves` is
 * the better liveness signal — the pane is still there and still addressable — and it is safe to
 * trust here only because it is not self-asserted: the terminal-phantom reconciliation proves
 * panes gone from tmux independently of any heartbeat, and both proven-dead processes and
 * phantoms are excluded before this is called. A lead whose pane is genuinely gone still loses
 * the lock outright, so this cannot mint an immortal lead.
 *
 * Retaining the lock as `stale_locked` rather than clearing to `missing` is what leaves something
 * to recover FROM: `decideRegisterLeadElection`'s reclaimed-existing-lock path and
 * `restoreLeadRoles`' isWorkspaceLead check both accept `stale_locked`, so the next
 * agent_register or session_start on that identity restores the lock and the role. `missing`
 * clears lead_agent_id outright and leaves those paths nothing to match on. Only `locked` ever
 * degraded into `stale_locked` before this — a `provisional` lead went straight to `missing` and
 * could never reach it. That is the recorded incident (2026-08-17T06:03:06Z, prevLeadState
 * `provisional`): the lock vanished from a live pane and never came back.
 *
 * Recovery is NOT automatic on the next heartbeat, and this function's own path is precisely the
 * one that cannot be: the TTL sweep stamps HEARTBEAT_TTL_EXPIRED_EXIT_REASON, which is a member
 * of NON_REACTIVATABLE_EXIT_REASON_VALUES, and touchLivenessAsync's stale-locked promotion query
 * excludes those rows by design so an orphan heartbeat cannot resurrect an expired identity.
 * The promotion is real, but only for a lead that reached `stale_locked` some other way. See the
 * 'AC1+AC3 end to end' case in tests/lead-lock-binding-liveness.test.ts, which asserts a bare
 * heartbeat leaves it `stale_locked` and then recovers through re-registration.
 *
 * Promoting a retained provisional lead to `locked` on its next heartbeat grants nothing new:
 * `decideRegisterLeadElection` already confirms a provisional lead that re-registers under its
 * own id, for the same reason (an unconfirmed provisional displaces itself and loses the lock).
 */
export function decideExpiredLeadLockState(input: {
  leadAgentId: string
  previousLeadState: string | null | undefined
  bindingResolves: boolean
}): ExpiredLeadLockDecision {
  const wasLocked = input.previousLeadState === 'locked' || input.previousLeadState === 'stale_locked'
  if (wasLocked) {
    return {
      leadState: 'stale_locked',
      leadAgentId: input.leadAgentId,
      reason: 'Lead session expired, but locked status preserved.'
    }
  }
  if (input.bindingResolves) {
    return {
      leadState: 'stale_locked',
      leadAgentId: input.leadAgentId,
      reason: 'Lead heartbeat went stale while its terminal binding still resolved; lock retained for recovery.'
    }
  }
  return {
    leadState: 'missing',
    leadAgentId: null,
    reason: 'Lead session expired after stale heartbeat threshold.'
  }
}

/**
 * Announce that the lead lock moved. The lock disappearing is the one outcome an operator must
 * never have to discover by reading an unrelated tool response, which is how the 2026-08-17
 * incident was found. Failures here are swallowed: an announcement that throws must not roll back
 * the expiry sweep it is reporting on.
 */
function announceLeadLockRelease(
  deps: AgentLivenessReaperDeps,
  input: {
    workspaceId: string
    leadAgentId: string
    previousLeadState: string | null | undefined
    decision: ExpiredLeadLockDecision
  }
): void {
  try {
    deps.onLeadLockReleased?.({
      workspaceId: input.workspaceId,
      leadAgentId: input.leadAgentId,
      previousLeadState: input.previousLeadState ?? null,
      newLeadState: input.decision.leadState,
      leaderless: input.decision.leadState === 'missing',
      reason: input.decision.reason
    })
  } catch (err) {
    deps.options.runtimeLogger?.warn('memory-service', 'lead-lock-release-announce-failed', {
      workspaceId: input.workspaceId,
      leadAgentId: input.leadAgentId,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

/**
 * Ids whose lead lock may be retained: a live terminal binding, minus every identity this sweep
 * has positive evidence of death for. Binding liveness must be read from the pre-expiry candidate
 * rows, because expiring an agent retires its bindings — reading it afterwards always says "gone".
 */
function leadLockRetentionEligibleIds(
  candidates: readonly StaleAgentCandidate[],
  boundDead: readonly BoundDeadRef[],
  phantoms: readonly StaleAgentRef[]
): Set<string> {
  const provenGone = new Set<string>([...boundDead, ...phantoms].map((row) => row.id))
  const eligible = new Set<string>()
  for (const row of candidates) {
    if (!row.hasLiveBinding) continue
    if (provenGone.has(row.id)) continue
    eligible.add(row.id)
  }
  return eligible
}

type StaleAgentSelection = {
  staleAgents: StaleAgentRef[]
  boundDead: BoundDeadRef[]
}

function selectStaleAgents(
  candidates: readonly StaleAgentCandidate[],
  threshold: string,
  claims: readonly ChannelStateClaim[],
  agentOccupiedPaneIds: ReadonlySet<string> = new Set()
): StaleAgentSelection {
  const staleAgents: StaleAgentRef[] = []
  const boundDead: BoundDeadRef[] = []
  for (const row of candidates) {
    if (!shouldExpireStaleAgentCandidate(row, threshold, claims, agentOccupiedPaneIds)) continue
    const ref = { id: row.id, workspaceId: row.workspaceId, family: row.family }
    // Bounded-dead rows are expired through their own session-guarded statement rather than the
    // bulk id-only sweep, so they are kept out of the plain stale list.
    if (row.sessionId && boundSessionProcessIsProvenDead(row, claims)) boundDead.push({ ...ref, sessionId: row.sessionId })
    else staleAgents.push(ref)
  }
  return { staleAgents, boundDead }
}

// Same purpose as the terminal-phantom exit reason: name why the identity went away, so an
// operator reading the roster sees a proven-dead process rather than an unexplained expiry.
function logBoundSessionDeadExpiry(deps: AgentLivenessReaperDeps, expired: readonly StaleAgentRef[]): void {
  if (expired.length === 0) return
  deps.options.runtimeLogger?.info('memory-service', 'bound-session-processes-expired', {
    count: expired.length,
    agentIds: expired.map((row) => row.id),
    reason: BOUND_SESSION_PROCESS_DEAD_EXIT_REASON
  })
}

/**
 * Expire the bounded-dead identities, each conditional on the agent still being active and still
 * bound to the very session the death was proven for.
 *
 * The process evidence was read before this statement runs, and an agent_register/session_start
 * can rebind that same agent id to a fresh live session in the gap — a race the Postgres path
 * widens further with its awaits. An id-only UPDATE would then expire the new session on the
 * strength of the old one's corpse. Matching on `session_id` makes the decision self-invalidating:
 * a rebound row simply does not match, keeps its live session, and is re-evaluated against fresh
 * evidence on the next sweep. Rows that did not match are reported as not expired, so nothing
 * downstream (lead clearing, assignment recovery, the change count) acts on them either.
 */
export function expireBoundDeadAgentsSqlite(
  deps: AgentLivenessReaperDeps,
  boundDead: readonly BoundDeadRef[],
  now: string
): StaleAgentRef[] {
  const expired: StaleAgentRef[] = []
  for (const row of boundDead) {
    const changes = deps.db.prepare(`
      UPDATE agent_instances
      SET status = 'expired', expires_at = ?, updated_at = ?, exit_reason = ?
      WHERE id = ? AND session_id = ? AND status = 'active'
    `).run(now, now, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON, row.id, row.sessionId).changes
    if (changes === 0) continue
    deps.db.prepare(`
      UPDATE sessions
      SET agent_id = NULL, status = 'detached', updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(now, row.sessionId, row.id)
    // The pane may well still exist, but the process that owned it is gone, so the binding no
    // longer addresses a running agent. Leaving it 'live' would keep pane-level occupancy and wake
    // routing pointing at a corpse. 'transport_dead' is the status those readers already treat as
    // unusable, and it is one of the two the heartbeat path refuses to revive.
    deps.db.prepare(`
      UPDATE terminal_bindings
      SET status = 'transport_dead', updated_at = ?
      WHERE agent_id = ? AND status = 'live'
    `).run(now, row.id)
    expired.push({ id: row.id, workspaceId: row.workspaceId, family: row.family })
  }
  logBoundSessionDeadExpiry(deps, expired)
  return expired
}

async function expireBoundDeadAgentsPostgres(
  deps: AgentLivenessReaperDeps,
  boundDead: readonly BoundDeadRef[],
  now: string,
  pool: import('pg').Pool
): Promise<StaleAgentRef[]> {
  const expired: StaleAgentRef[] = []
  for (const row of boundDead) {
    const result = await pool.query(
      `
      UPDATE agent_instances
      SET status = 'expired', expires_at = $1, updated_at = $1, exit_reason = $2
      WHERE id = $3 AND session_id = $4 AND status = 'active'
      `,
      [now, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON, row.id, row.sessionId]
    )
    if ((result.rowCount ?? 0) === 0) continue
    await pool.query(
      `
      UPDATE sessions
      SET agent_id = NULL, status = 'detached', updated_at = $1
      WHERE id = $2 AND agent_id = $3
      `,
      [now, row.sessionId, row.id]
    )
    await pool.query(
      `
      UPDATE terminal_bindings
      SET status = 'transport_dead', updated_at = $1
      WHERE agent_id = $2 AND status = 'live'
      `,
      [now, row.id]
    )
    expired.push({ id: row.id, workspaceId: row.workspaceId, family: row.family })
  }
  logBoundSessionDeadExpiry(deps, expired)
  return expired
}

interface TerminalBackedAgentRow {
  id: string
  workspaceId: string
  family: string
  metadataJson: string | null
  registeredAt: string | Date | null
  bindingStatus: string | null
  bindingUpdatedAt: string | Date | null
  tmuxSessionName: string | null
  tmuxWindowIndex: number | null
  tmuxPaneIndex: number | null
  tmuxPaneId: string | null
  tmuxSocketPath: string | null
  replacedByAgentId: string | null
  primaryPaneId: string | null
}

function isNonTerminalMetadata(metadataJson: string | null): boolean {
  if (!metadataJson) return false
  try {
    const metadata = JSON.parse(metadataJson) as Record<string, unknown> | null
    if (!metadata || typeof metadata !== 'object') return false
    return (
      metadata.nonTerminal === true ||
      metadata.terminalMode === 'manual' ||
      metadata.terminalMode === 'none'
    )
  } catch {
    return false
  }
}

// One row per (agent, binding) collapses into one snapshot per agent.
function groupTerminalBackedAgents(rows: readonly TerminalBackedAgentRow[]): TerminalBackedAgentSnapshot[] {
  const byAgentId = new Map<string, TerminalBackedAgentSnapshot & { bindings: TerminalBindingSnapshot[] }>()
  for (const row of rows) {
    let agent = byAgentId.get(row.id)
    if (!agent) {
      agent = {
        id: row.id,
        workspaceId: row.workspaceId,
        family: row.family,
        nonTerminal: isNonTerminalMetadata(row.metadataJson),
        registeredAt: row.registeredAt,
        primaryPaneId: row.primaryPaneId ?? null,
        bindings: []
      }
      byAgentId.set(row.id, agent)
    }
    if (row.bindingStatus) {
      agent.bindings.push({
        status: row.bindingStatus,
        updatedAt: row.bindingUpdatedAt,
        tmuxSessionName: row.tmuxSessionName,
        tmuxWindowIndex: row.tmuxWindowIndex,
        tmuxPaneIndex: row.tmuxPaneIndex,
        tmuxPaneId: row.tmuxPaneId ?? null,
        tmuxSocketPath: row.tmuxSocketPath ?? null,
        replacedByAgentId: row.replacedByAgentId ?? null
      })
    }
  }
  return [...byAgentId.values()]
}

const TERMINAL_BACKED_AGENT_COLUMNS = `
  ai.id as id, ai.workspace_id as workspaceId, ai.family as family, ai.metadata_json as metadataJson,
  ai.registered_at as registeredAt,
  tb.status as bindingStatus, tb.updated_at as bindingUpdatedAt, tb.tmux_session_name as tmuxSessionName,
  tb.tmux_window_index as tmuxWindowIndex, tb.tmux_pane_index as tmuxPaneIndex,
  tb.tmux_pane_id as tmuxPaneId, tb.tmux_socket_path as tmuxSocketPath, tb.replaced_by_agent_id as replacedByAgentId,
  json_extract(s.metadata_json, '$.primaryPaneId') as primaryPaneId
`

/**
 * What one tmux snapshot says about the panes behind still-'active' identities, in both
 * directions: which are phantoms whose pane is gone, and which are demonstrably occupied by a
 * running agent CLI. Both are derived from the same rows and the same snapshot, so the sweep can
 * never expire an identity that its own evidence shows is at work.
 */
type TerminalPaneEvidence = {
  phantoms: TerminalPhantomDecision[]
  /** Ids whose bound pane exists and is running something other than a bare shell. */
  agentOccupiedPaneIds: Set<string>
}

function buildTerminalPaneEvidence(
  deps: AgentLivenessReaperDeps,
  agents: readonly TerminalBackedAgentSnapshot[]
): TerminalPaneEvidence {
  // One shared thunk, so the two decisions below cost a single tmux call between them.
  let loaded = false
  let presence: PanePresence | null = null
  const panePresence = () => {
    if (!loaded) {
      presence = deps.getPanePresence()
      loaded = true
    }
    return presence
  }
  return {
    phantoms: decideTerminalPhantoms({ agents, panePresence, socketPanePresence: deps.getPanePresenceForSocket }),
    agentOccupiedPaneIds: new Set(collectAgentOccupiedPanes({ agents, panePresence }).map((pane) => pane.id))
  }
}

function collectTerminalPaneEvidenceSqlite(
  deps: AgentLivenessReaperDeps,
  workspaceId: string | null
): TerminalPaneEvidence {
  const rows = deps.db.prepare(`
    SELECT ${TERMINAL_BACKED_AGENT_COLUMNS}
    FROM agent_instances ai
    JOIN terminal_bindings tb ON tb.agent_id = ai.id
    LEFT JOIN sessions s ON s.id = ai.session_id
    WHERE ai.status = 'active'${workspaceId ? ' AND ai.workspace_id = ?' : ''}
  `).all(...(workspaceId ? [workspaceId] : [])) as TerminalBackedAgentRow[]
  return buildTerminalPaneEvidence(deps, groupTerminalBackedAgents(rows))
}

async function collectTerminalPaneEvidencePostgres(
  deps: AgentLivenessReaperDeps,
  workspaceId: string | null,
  pool: import('pg').Pool
): Promise<TerminalPaneEvidence> {
  const result = await pool.query<TerminalBackedAgentRow>(
    `
    SELECT ai.id AS "id", ai.workspace_id AS "workspaceId", ai.family AS "family",
           ai.metadata_json AS "metadataJson", ai.registered_at AS "registeredAt",
           tb.status AS "bindingStatus", tb.updated_at AS "bindingUpdatedAt",
           tb.tmux_session_name AS "tmuxSessionName", tb.tmux_window_index AS "tmuxWindowIndex",
           tb.tmux_pane_index AS "tmuxPaneIndex", tb.tmux_pane_id AS "tmuxPaneId",
           tb.tmux_socket_path AS "tmuxSocketPath", tb.replaced_by_agent_id AS "replacedByAgentId",
           s.metadata_json::jsonb ->> 'primaryPaneId' AS "primaryPaneId"
    FROM agent_instances ai
    JOIN terminal_bindings tb ON tb.agent_id = ai.id
    LEFT JOIN sessions s ON s.id = ai.session_id
    WHERE ai.status = 'active'${workspaceId ? ' AND ai.workspace_id = $1' : ''}
    `,
    workspaceId ? [workspaceId] : []
  )
  return buildTerminalPaneEvidence(deps, groupTerminalBackedAgents(result.rows))
}

// Terminal phantoms join the heartbeat-stale set, so lead clearing, session detach, and assignment
// recovery all apply to them unchanged.
function mergeTerminalPhantoms(
  staleAgents: StaleAgentRef[],
  phantoms: readonly TerminalPhantomDecision[]
): StaleAgentRef[] {
  const known = new Set(staleAgents.map((agent) => agent.id))
  const merged = [...staleAgents]
  for (const phantom of phantoms) {
    if (known.has(phantom.id)) continue
    known.add(phantom.id)
    merged.push({ id: phantom.id, workspaceId: phantom.workspaceId, family: phantom.family })
  }
  return merged
}

// The exit reason is what stops the orphan heartbeat from resurrecting the row on the next tick.
function markTerminalPhantomExitReasonsSqlite(
  deps: AgentLivenessReaperDeps,
  phantoms: readonly TerminalPhantomDecision[],
  now: string
): void {
  for (const phantom of phantoms) {
    deps.db.prepare(`
      UPDATE agent_instances SET exit_reason = ?, updated_at = ? WHERE id = ? AND status = 'expired' AND exit_reason = ? AND updated_at = ?
    `).run(phantom.reason, now, phantom.id, HEARTBEAT_TTL_EXPIRED_EXIT_REASON, now)
  }
  if (phantoms.length > 0) {
    deps.options.runtimeLogger?.info('memory-service', 'terminal-phantoms-expired', {
      count: phantoms.length,
      phantoms: phantoms.map((phantom) => ({ agentId: phantom.id, reason: phantom.reason }))
    })
  }
}

async function markTerminalPhantomExitReasonsPostgres(
  deps: AgentLivenessReaperDeps,
  phantoms: readonly TerminalPhantomDecision[],
  now: string,
  pool: import('pg').Pool
): Promise<void> {
  for (const phantom of phantoms) {
    await pool.query(
      `UPDATE agent_instances SET exit_reason = $1, updated_at = $2 WHERE id = $3 AND status = 'expired' AND exit_reason = $4 AND updated_at = $2`,
      [phantom.reason, now, phantom.id, HEARTBEAT_TTL_EXPIRED_EXIT_REASON]
    )
  }
  if (phantoms.length > 0) {
    deps.options.runtimeLogger?.info('memory-service', 'terminal-phantoms-expired', {
      count: phantoms.length,
      engine: 'postgres',
      phantoms: phantoms.map((phantom) => ({ agentId: phantom.id, reason: phantom.reason }))
    })
  }
}

export interface AgentLivenessReaperDeps {
  db: any
  memDb: object
  // Current tmux panes, or null when no trustworthy snapshot is available. Returning null must
  // keep dead-pane reconciliation switched off rather than expiring a fleet tmux cannot see.
  getPanePresence(): PanePresence | null
  // A snapshot of one specific tmux server, or null when it is unreachable or uninspectable.
  getPanePresenceForSocket?(socketPath: string): PanePresence | null
  // Presence-daemon claims, used as process evidence for sessions started without a pid.
  getActiveChannelStateFiles?(): ChannelStateClaim[]
  options: {
    agentHeartbeatTtlMs?: number
    agentActivityTtlMs?: number
    schedulerDisabled?: boolean
    runtimeLogger?: RuntimeLogger
  }
  getAdapter(): StorageAdapter
  getWorkspaceById(workspaceId: string): WorkspaceRecord | null
  invalidateCaches(workspaceId?: string): void
  // Announce a lead-lock release/degrade. Optional so the reaper stays usable in tests and in
  // engines wired without a live event bus; when absent the transition row is still written.
  onLeadLockReleased?(event: LeadLockReleaseEvent): void
  recordLeadTransition(input: RecordLeadTransitionInput): string
  recordLeadTransitionAsync(input: RecordLeadTransitionInput): Promise<string>
  expireAllStaleApprovalsAsync(): Promise<number>
  maybeWakeIdleAgentsForWorkspaceAsync(workspaceId: string): Promise<void>
  expireAllStaleAgents(): Promise<number>
  expireAllStaleAgentsSqlite(): number
  expireAllStaleAgentsPostgres(pool: import('pg').Pool): Promise<number>
  expireStaleAgentsSqlite(workspaceId: string): number
  expireStaleAgentsPostgres(workspaceId: string, pool: import('pg').Pool): Promise<number>
  pruneStaleWorktrees(): void
  assignmentRecoveryStoreDeps(): assignmentRecoveryStore.AssignmentRecoveryStoreDeps
}

export async function touchLivenessAsync(deps: AgentLivenessReaperDeps, sessionId: string, heartbeatAt?: string, workActivity = false): Promise<{ sessionTouched: boolean }> {
  const now = heartbeatAt || new Date().toISOString()
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    const staleLockedLeads = db.prepare(`
      SELECT ai.id, ai.workspace_id as workspaceId
      FROM agent_instances ai
      JOIN workspaces w ON w.id = ai.workspace_id AND w.lead_agent_id = ai.id
      WHERE ai.session_id = ? AND ai.is_lead = 1 AND w.lead_state = 'stale_locked'
        AND (ai.exit_reason IS NULL OR ai.exit_reason NOT IN (${NON_REACTIVATABLE_EXIT_REASON_PLACEHOLDERS}))
    `).all(sessionId, ...NON_REACTIVATABLE_EXIT_REASON_VALUES) as Array<{ id: string; workspaceId: string }>
    const sessionWrite = db.prepare(`
      UPDATE sessions
      SET status = 'active',
          agent_id = COALESCE(
            agent_id,
            (SELECT id FROM agent_instances WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1)
          ),
          updated_at = ?,
          last_heartbeat_at = ?
      WHERE id = ?
        AND NOT ${NON_REACTIVATABLE_SESSION_POISONED_SQLITE}
    `).run(sessionId, now, now, sessionId, sessionId, ...NON_REACTIVATABLE_EXIT_REASON_VALUES, sessionId, ...NON_REACTIVATABLE_EXIT_REASON_VALUES)
    // A terminal phantom keeps heartbeating: the orphan presence process that outlived the pane is
    // usually still running, so an unguarded touch would flip the row straight back to 'active' and
    // undo the reconciliation on every tick. A heartbeat is not evidence of a pane, so it cannot
    // revive such a row at all — the way back is agent_register, which re-establishes pane
    // evidence and clears the exit reason.
    db.prepare(`
      UPDATE agent_instances
      SET updated_at = ?, status = 'active', expires_at = NULL, exit_reason = NULL,
          metadata_json = CASE WHEN ? THEN json_set(COALESCE(metadata_json, '{}'), '$.lastWorkActivityAt', ?) ELSE metadata_json END
      WHERE session_id = ? AND status IN ('active', 'idle')
        AND (exit_reason IS NULL OR exit_reason NOT IN (${NON_REACTIVATABLE_EXIT_REASON_PLACEHOLDERS}))
    `).run(now, workActivity ? 1 : 0, now, sessionId, ...NON_REACTIVATABLE_EXIT_REASON_VALUES)
    db.prepare(`
      UPDATE terminal_bindings
      SET status = 'live',
          session_id = ?,
          last_heartbeat_at = ?,
          updated_at = ?
      WHERE status NOT IN ('transport_dead', 'replaced')
        AND (
          session_id = ?
          OR agent_id IN (SELECT id FROM agent_instances WHERE session_id = ?)
        )
        -- Defence in depth, not the load-bearing protection: what actually keeps a pane from
        -- coming back is the expiry retiring the binding to 'transport_dead', which the status
        -- filter above already refuses, and idx_terminal_bindings_unique_live means the agent
        -- cannot be holding a second, still-revivable binding. Mutating this line alone breaks
        -- no test for exactly that reason. It stays so the hole does not reopen silently if the
        -- retirement is ever narrowed.
        AND NOT ${NON_REACTIVATABLE_SESSION_POISONED_SQLITE}
    `).run(sessionId, now, now, sessionId, sessionId, sessionId, ...NON_REACTIVATABLE_EXIT_REASON_VALUES, sessionId, ...NON_REACTIVATABLE_EXIT_REASON_VALUES)
    if (staleLockedLeads.length > 0) {
      db.prepare(`
        UPDATE agent_instances
        SET lead_state = 'locked', updated_at = ?
        WHERE session_id = ? AND is_lead = 1 AND lead_state = 'stale_locked'
          AND (exit_reason IS NULL OR exit_reason NOT IN (${NON_REACTIVATABLE_EXIT_REASON_PLACEHOLDERS}))
      `).run(now, sessionId, ...NON_REACTIVATABLE_EXIT_REASON_VALUES)
      for (const lead of staleLockedLeads) {
        db.prepare(`
          UPDATE workspaces
          SET lead_state = 'locked', updated_at = ?
          WHERE id = ? AND lead_agent_id = ? AND lead_state = 'stale_locked'
        `).run(now, lead.workspaceId, lead.id)
        deps.recordLeadTransition({
          workspaceId: lead.workspaceId,
          prevLeadAgentId: lead.id,
          newLeadAgentId: lead.id,
          trigger: 'manual',
          reason: 'Live lead runtime session restored stale locked lead.',
          actorAgentId: lead.id,
          prevLeadState: 'stale_locked',
          newLeadState: 'locked'
        })
        deps.invalidateCaches(lead.workspaceId)
      }
    }
    return { sessionTouched: (sessionWrite?.changes ?? 0) > 0 }
  } else {
    const pool = adapter.requirePostgres()
    const staleLockedLeads = await pool.query<{ id: string; workspaceId: string }>(
      `
      SELECT ai.id, ai.workspace_id as "workspaceId"
      FROM agent_instances ai
      JOIN workspaces w ON w.id = ai.workspace_id AND w.lead_agent_id = ai.id
      WHERE ai.session_id = $1 AND ai.is_lead = 1 AND w.lead_state = 'stale_locked'
        AND (ai.exit_reason IS NULL OR ai.exit_reason <> ALL($2::text[]))
      `,
      [sessionId, NON_REACTIVATABLE_EXIT_REASON_VALUES]
    )
    const sessionWrite = await pool.query(
      `
      UPDATE sessions
      SET status = 'active',
          agent_id = COALESCE(
            agent_id,
            (SELECT id FROM agent_instances WHERE session_id = $1 ORDER BY updated_at DESC LIMIT 1)
          ),
          updated_at = $2,
          last_heartbeat_at = $3
      WHERE id = $1
        AND NOT ${nonReactivatableSessionPoisonedPostgres('$1', '$4')}
      `,
      [sessionId, now, now, NON_REACTIVATABLE_EXIT_REASON_VALUES]
    )
    await pool.query(
      `
      UPDATE agent_instances
      SET updated_at = $1, status = 'active', expires_at = NULL, exit_reason = NULL,
          metadata_json = CASE WHEN $4 THEN jsonb_set(COALESCE(metadata_json::jsonb, '{}'::jsonb), '{lastWorkActivityAt}', to_jsonb($5::text))::text ELSE metadata_json END
      WHERE session_id = $2 AND status IN ('active', 'idle')
        AND (exit_reason IS NULL OR exit_reason <> ALL($3::text[]))
      `,
      [now, sessionId, NON_REACTIVATABLE_EXIT_REASON_VALUES, workActivity, now]
    )
    await pool.query(
      `
      UPDATE terminal_bindings
      SET status = 'live',
          session_id = $1,
          last_heartbeat_at = $2,
          updated_at = $3
      WHERE status NOT IN ('transport_dead', 'replaced')
        AND (
          session_id = $1
          OR agent_id IN (SELECT id FROM agent_instances WHERE session_id = $1)
        )
        AND NOT ${nonReactivatableSessionPoisonedPostgres('$1', '$4')}
      `,
      [sessionId, now, now, NON_REACTIVATABLE_EXIT_REASON_VALUES]
    )
    if (staleLockedLeads.rows.length > 0) {
      await pool.query(
        `
        UPDATE agent_instances
        SET lead_state = 'locked', updated_at = $1
        WHERE session_id = $2 AND is_lead = 1 AND lead_state = 'stale_locked'
          AND (exit_reason IS NULL OR exit_reason <> ALL($3::text[]))
        `,
        [now, sessionId, NON_REACTIVATABLE_EXIT_REASON_VALUES]
      )
      for (const lead of staleLockedLeads.rows) {
        await pool.query(
          `
          UPDATE workspaces
          SET lead_state = 'locked', updated_at = $1
          WHERE id = $2 AND lead_agent_id = $3 AND lead_state = 'stale_locked'
          `,
          [now, lead.workspaceId, lead.id]
        )
        await deps.recordLeadTransitionAsync({
          workspaceId: lead.workspaceId,
          prevLeadAgentId: lead.id,
          newLeadAgentId: lead.id,
          trigger: 'manual',
          reason: 'Live lead runtime session restored stale locked lead.',
          actorAgentId: lead.id,
          prevLeadState: 'stale_locked',
          newLeadState: 'locked'
        })
        deps.invalidateCaches(lead.workspaceId)
      }
    }
    return { sessionTouched: (sessionWrite?.rowCount ?? 0) > 0 }
  }
}

export async function markAgentTransportDeadAsync(deps: AgentLivenessReaperDeps, sessionId: string): Promise<void> {
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    db.prepare(`
      UPDATE agent_instances
      SET status = 'transport_dead', exit_reason = COALESCE(exit_reason, 'unknown'), updated_at = ?
      WHERE session_id = ? AND status IN ('active', 'idle')
    `).run(now, sessionId)
    db.prepare(`
      UPDATE sessions SET agent_id = NULL, status = 'detached', updated_at = ? WHERE id = ?
    `).run(now, sessionId)
  } else {
    const pool = adapter.requirePostgres()
    await pool.query(`
      UPDATE agent_instances
      SET status = 'transport_dead', exit_reason = COALESCE(exit_reason, 'unknown'), updated_at = $1
      WHERE session_id = $2 AND status IN ('active', 'idle')
    `, [now, sessionId])
    await pool.query(`
      UPDATE sessions SET agent_id = NULL, status = 'detached', updated_at = $1 WHERE id = $2
    `, [now, sessionId])
  }
}

export function touchSession(deps: AgentLivenessReaperDeps, sessionId: string): boolean {
  if (deps.getAdapter().engine === 'postgres') {
    deps.options.runtimeLogger?.warn('memory-service', 'touch-session-skipped-postgres', { sessionId })
    return false
  }
  const now = new Date().toISOString()
  const changes = deps.db
    .prepare('UPDATE sessions SET updated_at = ? WHERE id = ?')
    .run(now, sessionId).changes
  return changes > 0
}

export async function expireAllStaleAgents(deps: AgentLivenessReaperDeps): Promise<number> {
  const adapter = deps.getAdapter()
  let changes: number
  if (adapter.engine === 'postgres') {
    changes = await deps.expireAllStaleAgentsPostgres(adapter.requirePostgres())
  } else {
    changes = deps.expireAllStaleAgentsSqlite()
  }
  changes += await deps.expireAllStaleApprovalsAsync()
  if (changes > 0) {
    deps.pruneStaleWorktrees()
  }
  return changes
}

export async function expireAllStaleAgentsWithRetry(deps: AgentLivenessReaperDeps): Promise<number> {
  const maxAttempts = 3
  let lastErr: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await deps.expireAllStaleAgents()
    } catch (err) {
      lastErr = err
      if (!isPostgresDeadlock(err) || attempt === maxAttempts) {
        throw err
      }
      const backoffMs = 50 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 25)
      await new Promise<void>((resolve) => setTimeout(resolve, backoffMs))
    }
  }
  throw lastErr
}

export function logReaperTickError(deps: AgentLivenessReaperDeps, err: unknown, state?: ReaperGuardState): void {
  const guard = state ?? getReaperGuardState(deps.memDb)
  const message = err instanceof Error ? err.message : String(err)
  const key = isPostgresDeadlock(err) ? 'deadlock' : message
  guard.consecutiveErrors += 1
  const now = Date.now()
  const sameAsLast = key === guard.lastErrorKey
  const suppressionWindowMs = 5 * 60_000
  if (sameAsLast && now - guard.lastErrorLoggedAt < suppressionWindowMs) {
    return
  }
  guard.lastErrorKey = key
  guard.lastErrorLoggedAt = now
  deps.options.runtimeLogger?.warn('memory-service', 'reaper-tick-failed', {
    engine: deps.getAdapter().engine,
    error: message,
    consecutiveErrors: guard.consecutiveErrors,
    suppressedForMs: suppressionWindowMs
  })
}

export function pruneStaleWorktrees(deps: AgentLivenessReaperDeps): void {
  try {
    const adapter = deps.getAdapter()
    let rows: Array<{ id: string; workspaceId: string | null; metadataJson: string | null }>
    if (adapter.engine === 'postgres') {
      return
    }
    const db = adapter.requireSqlite()
    rows = db.prepare(
      `SELECT id, workspace_id as workspaceId, metadata_json as metadataJson FROM agent_instances
       WHERE status = 'expired' AND metadata_json LIKE '%worktreePath%'`
    ).all() as Array<{ id: string; workspaceId: string | null; metadataJson: string | null }>
    if (rows.length === 0) return

    // A checkout stays while any task holds custody of it: an open task, or a closed one whose
    // worktreeRetention has not expired. Paths are compared canonically, so a task that records the
    // checkout relative to its workspace root still protects it (finding b494f1d5).
    const nowMs = Date.now()
    const primaryPaths = new Map((db.prepare(`SELECT id, primary_path as primaryPath FROM workspaces`).all() as Array<{ id: string; primaryPath: string | null }>)
      .map((w) => [w.id, w.primaryPath]))
    const custodians = (db.prepare(
      `SELECT id, list_id as listId, status, metadata_json as metadataJson FROM tasks WHERE metadata_json IS NOT NULL`
    ).all() as Array<{ id: string; listId: string; status: string; metadataJson: string }>).flatMap((t) => {
      let metadata: Record<string, unknown> | undefined
      try { metadata = JSON.parse(t.metadataJson) } catch { metadata = undefined }
      const task = { id: t.id, status: t.status, metadata }
      if (!holdsCustody(task, null, nowMs)) return []
      const workspaceId = /::workspace-(.+)$/.exec(t.listId)?.[1]
      const open = t.status !== 'done' && t.status !== 'cancelled'
      return [{ metadataJson: t.metadataJson, metadata, open, root: workspaceId ? primaryPaths.get(workspaceId) ?? null : null }]
    })

    // A branch name only identifies work inside one repository: another repository may use the same
    // name for unrelated work (finding 278659e1). Repositories are compared by git common directory,
    // and only the task's own workspace root proves its repository: a pathless workspace proves none.
    const repositoryByPath = new Map<string, string | null>()
    const repositoryOf = (path: string): string | null => {
      if (!repositoryByPath.has(path)) {
        const result = spawnSync('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: 'pipe' })
        repositoryByPath.set(path, result.status === 0 && result.stdout.trim() ? safeRealpath(result.stdout.trim()) : null)
      }
      return repositoryByPath.get(path) ?? null
    }

    for (const row of rows) {
      const metadata = row.metadataJson ? (() => { try { return JSON.parse(row.metadataJson) } catch { return null } })() : null
      const worktreePath = typeof metadata?.worktreePath === 'string' ? metadata.worktreePath : null
      if (!worktreePath) continue
      const worktreeReal = safeRealpath(worktreePath)
      const worktreeRepository = repositoryOf(worktreePath)
      const agentRoot = row.workspaceId ? primaryPaths.get(row.workspaceId) ?? null : null
      const branchResult = spawnSync('git', ['-C', worktreePath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' })
      const worktreeBranch = branchResult.status === 0 ? branchResult.stdout.trim() : ''
      const heldByTask = custodians.some((t) => {
        const root = t.root ?? agentRoot
        return t.metadataJson.includes(worktreePath) ||
          (root !== null && collectTaskWorktreePaths(t.metadata, root).some((p) => safeRealpath(p) === worktreeReal)) ||
          (t.open && worktreeBranch !== '' && t.root !== null && worktreeRepository !== null &&
            repositoryOf(t.root) === worktreeRepository && collectTaskBranches(t.metadata).includes(worktreeBranch))
      })
      if (heldByTask) continue

      const result = pruneAgentWorktree(worktreePath)
      if (result.pruned) {
        db.prepare(`UPDATE agent_instances SET metadata_json = json_remove(metadata_json, '$.worktreePath')
          WHERE id = ? AND status = 'expired' AND json_extract(metadata_json, '$.worktreePath') = ?`)
          .run(row.id, worktreePath)
        deps.options.runtimeLogger?.info('memory-service', 'worktree-pruned', { agentId: row.id, worktreePath })
      }
    }
  } catch (err) {
    deps.options.runtimeLogger?.warn('memory-service', 'prune-stale-worktrees-error', {
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

export function expireAllStaleAgentsSqlite(deps: AgentLivenessReaperDeps): number {
  const now = new Date().toISOString()
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = new Date(Date.now() - ttlMs).toISOString()
  const activityThreshold = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

  const staleCandidates = deps.db.prepare(`
    SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.session_id as sessionId,
           ai.updated_at as agentUpdatedAt, s.pid as sessionPid, s.updated_at as sessionUpdatedAt,
           ${LIVE_BINDING_EXISTS_SQL} as hasLiveBinding
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id
    WHERE ai.status = 'active'
  AND (s.status IS NULL OR s.status != 'planned_offline')
  AND (
    (ai.session_id IS NOT NULL AND ai.session_id IN (SELECT id FROM sessions WHERE updated_at < ?))
    OR
    (ai.updated_at < ? AND (ai.session_id IS NULL OR ai.session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')))
    OR s.pid IS NOT NULL
    OR ${LIVE_BINDING_EXISTS_SQL}
  )
  `).all(threshold, activityThreshold) as StaleAgentCandidate[]

  const { phantoms, agentOccupiedPaneIds } = collectTerminalPaneEvidenceSqlite(deps, null)
  const { staleAgents: expirable, boundDead } = selectStaleAgents(
    staleCandidates,
    threshold,
    readChannelStateClaims(deps),
    agentOccupiedPaneIds
  )
  const boundDeadExpired = expireBoundDeadAgentsSqlite(deps, boundDead, now)
  const ttlStaleAgents: StaleAgentRef[] = mergeTerminalPhantoms(expirable, phantoms)
  const staleAgents: StaleAgentRef[] = [...ttlStaleAgents, ...boundDeadExpired]
  if (staleAgents.length === 0) {
    assignmentRecoveryStore.sweepStaleBlockedTasksSqlite(deps.assignmentRecoveryStoreDeps(), now)
    return 0
  }
  const ttlStaleIds = ttlStaleAgents.map((row) => row.id)
  const placeholders = ttlStaleIds.map(() => '?').join(',')
  let changes = boundDeadExpired.length
  if (ttlStaleIds.length > 0) {
    changes += deps.db.prepare(`
      UPDATE agent_instances
      SET status = 'expired', expires_at = ?, updated_at = ?, exit_reason = ?
      WHERE id IN (${placeholders}) AND status = 'active'
    `).run(now, now, HEARTBEAT_TTL_EXPIRED_EXIT_REASON, ...ttlStaleIds).changes

    deps.db.prepare(`
      UPDATE sessions
      SET agent_id = NULL, status = 'detached', updated_at = ?
      WHERE agent_id IN (${placeholders})
    `).run(now, ...ttlStaleIds)
  }

  markTerminalPhantomExitReasonsSqlite(deps, phantoms, now)

  // Read the lead set only after the expiry writes and only for identities that are still expired.
  // A session_start/agent_register can rebind a swept agent id to a fresh live session in the gap
  // between reading the process evidence and the side effects that follow it — a window the async
  // Postgres path widens with every await. Selecting on the post-write state means a resurrected
  // agent simply is not in this set and keeps its lead lock.
  const leadIds = staleAgents.map((row) => row.id)
  const leadPlaceholders = leadIds.map(() => '?').join(',')
  const staleLeads = deps.db.prepare(`
    SELECT ai.id, ai.workspace_id as workspaceId FROM agent_instances ai
    WHERE ai.is_lead = 1 AND ai.status = 'expired' AND ai.id IN (${leadPlaceholders})
  `).all(...leadIds) as Array<{ id: string; workspaceId: string }>

  // Clear lead state for stale leads
  const retentionEligible = leadLockRetentionEligibleIds(staleCandidates, boundDead, phantoms)
  for (const item of staleLeads) {
    const before = deps.getWorkspaceById(item.workspaceId)

    // Fix Finding fa66bee4: Preserve operator intent on locked leads
    const decision = decideExpiredLeadLockState({
      leadAgentId: item.id,
      previousLeadState: before?.leadState,
      bindingResolves: retentionEligible.has(item.id)
    })

    const updated = deps.db.prepare(`
      UPDATE workspaces
      SET lead_agent_id = ?, lead_state = ?, lead_gate_opened_at = ?, updated_at = ?
      WHERE id = ? AND lead_agent_id = ?
        AND ${STILL_EXPIRED_AGENT_EXISTS_SQLITE}
    `).run(decision.leadAgentId, decision.leadState, now, now, item.workspaceId, item.id, item.id)

    if (updated.changes > 0) {
      deps.invalidateCaches(item.workspaceId)
      deps.recordLeadTransition({
        workspaceId: item.workspaceId,
        prevLeadAgentId: item.id,
        newLeadAgentId: decision.leadAgentId || undefined,
        trigger: 'stale-expiry',
        reason: decision.reason,
        actorAgentId: 'system',
        prevLeadState: before?.leadState,
        newLeadState: decision.leadState
      })
      announceLeadLockRelease(deps, {
        workspaceId: item.workspaceId,
        leadAgentId: item.id,
        previousLeadState: before?.leadState,
        decision
      })
    }
  }

  if (staleAgents.length > 0) {
    const grouped = new Map<string, StaleAgentRef[]>()
    for (const agent of staleAgents) {
      const bucket = grouped.get(agent.workspaceId) || []
      bucket.push(agent)
      grouped.set(agent.workspaceId, bucket)
    }
    for (const [staleWorkspaceId, refs] of grouped.entries()) {
      assignmentRecoveryStore.recoverTasksFromStaleAssignmentsSqlite(deps.assignmentRecoveryStoreDeps(), staleWorkspaceId, refs, now)
    }
    assignmentRecoveryStore.sweepStaleBlockedTasksSqlite(deps.assignmentRecoveryStoreDeps(), now)
  }

  if (changes > 0) {
    deps.options.runtimeLogger?.info('memory-service', 'expire-all-stale-agents', { changes })
  }

  return changes
}

export async function expireAllStaleAgentsPostgres(deps: AgentLivenessReaperDeps, pool: import('pg').Pool): Promise<number> {
  const now = new Date().toISOString()
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = new Date(Date.now() - ttlMs).toISOString()
  const activityThreshold = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

  const staleCandidatesResult = await pool.query<StaleAgentCandidate>(
    `
    SELECT ai.id, ai.workspace_id AS "workspaceId", ai.family, ai.session_id AS "sessionId",
           ai.updated_at AS "agentUpdatedAt", s.pid AS "sessionPid", s.updated_at AS "sessionUpdatedAt",
           ${LIVE_BINDING_EXISTS_SQL} AS "hasLiveBinding"
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id
    WHERE ai.status = 'active'
    AND (s.status IS NULL OR s.status != 'planned_offline')
    AND (
      (ai.session_id IS NOT NULL AND ai.session_id IN (SELECT id FROM sessions WHERE updated_at < $1))
      OR
      (ai.updated_at < $2 AND (ai.session_id IS NULL OR ai.session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')))
      OR s.pid IS NOT NULL
      OR ${LIVE_BINDING_EXISTS_SQL}
    )
    `,
    [threshold, activityThreshold]
  )
  const { phantoms, agentOccupiedPaneIds } = await collectTerminalPaneEvidencePostgres(deps, null, pool)
  const { staleAgents: expirable, boundDead } = selectStaleAgents(
    staleCandidatesResult.rows,
    threshold,
    readChannelStateClaims(deps),
    agentOccupiedPaneIds
  )
  const boundDeadExpired = await expireBoundDeadAgentsPostgres(deps, boundDead, now, pool)
  const ttlStaleAgents: StaleAgentRef[] = mergeTerminalPhantoms(expirable, phantoms)
  const staleAgents: StaleAgentRef[] = [...ttlStaleAgents, ...boundDeadExpired]
  if (staleAgents.length === 0) {
    await assignmentRecoveryStore.sweepStaleBlockedTasksPostgres(deps.assignmentRecoveryStoreDeps(), now, pool)
    return 0
  }
  const ttlStaleIds = ttlStaleAgents.map((row) => row.id)

  let changes = boundDeadExpired.length
  if (ttlStaleIds.length > 0) {
    const updateResult = await pool.query(
      `
      UPDATE agent_instances
      SET status = 'expired', expires_at = $1, updated_at = $1, exit_reason = $2
      WHERE id = ANY($3::text[]) AND status = 'active'
      `,
      [now, HEARTBEAT_TTL_EXPIRED_EXIT_REASON, ttlStaleIds]
    )
    changes += updateResult.rowCount ?? 0

    await pool.query(
      `
      UPDATE sessions
      SET agent_id = NULL, status = 'detached', updated_at = $1
      WHERE agent_id = ANY($2::text[])
      `,
      [now, ttlStaleIds]
    )
  }

  await markTerminalPhantomExitReasonsPostgres(deps, phantoms, now, pool)

  // Post-write lead selection: see the SQLite twin. Every await above is a window in which a
  // rebind can bring one of these ids back to life, so the set is read from the state that exists
  // now rather than from the pre-expiry decision.
  const staleLeadsResult = await pool.query<{ id: string; workspace_id?: string; workspaceId?: string }>(
    `
    SELECT id, workspace_id FROM agent_instances
    WHERE is_lead = 1 AND status = 'expired' AND id = ANY($1::text[])
    `,
    [staleAgents.map((row) => row.id)]
  )
  const staleLeads = staleLeadsResult.rows.map((row) => ({
    id: row.id,
    workspaceId: row.workspaceId || row.workspace_id || ''
  }))

  const retentionEligible = leadLockRetentionEligibleIds(staleCandidatesResult.rows, boundDead, phantoms)
  for (const item of staleLeads) {
    const workspaceResult = await pool.query<{ lead_state: string | null }>(
      `SELECT lead_state FROM workspaces WHERE id = $1`,
      [item.workspaceId]
    )
    const prevLeadState = workspaceResult.rows[0]?.lead_state ?? null

    // Fix Finding fa66bee4: Preserve operator intent on locked leads
    const decision = decideExpiredLeadLockState({
      leadAgentId: item.id,
      previousLeadState: prevLeadState,
      bindingResolves: retentionEligible.has(item.id)
    })

    const clearResult = await pool.query(
      `
      UPDATE workspaces
      SET lead_agent_id = $1, lead_state = $2, lead_gate_opened_at = $3, updated_at = $4
      WHERE id = $5 AND lead_agent_id = $6
        AND ${stillExpiredAgentExistsPostgres('$6')}
      `,
      [decision.leadAgentId, decision.leadState, now, now, item.workspaceId, item.id]
    )
    if ((clearResult.rowCount ?? 0) > 0) {
      deps.invalidateCaches(item.workspaceId)
      await pool.query(
        `
        INSERT INTO lead_transitions (
          id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, reason,
          actor_agent_id, prev_lead_state, new_lead_state, created_at, metadata_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        `,
        [
          randomUUID(),
          item.workspaceId,
          item.id,
          decision.leadAgentId,
          'stale-expiry',
          decision.reason,
          'system',
          prevLeadState,
          decision.leadState,
          now,
          null
        ]
      )
      announceLeadLockRelease(deps, {
        workspaceId: item.workspaceId,
        leadAgentId: item.id,
        previousLeadState: prevLeadState,
        decision
      })
    }
  }

  if (staleAgents.length > 0) {
    const grouped = new Map<string, StaleAgentRef[]>()
    for (const agent of staleAgents) {
      const bucket = grouped.get(agent.workspaceId) || []
      bucket.push(agent)
      grouped.set(agent.workspaceId, bucket)
    }
    for (const [staleWorkspaceId, refs] of grouped.entries()) {
      await assignmentRecoveryStore.recoverTasksFromStaleAssignmentsPostgres(deps.assignmentRecoveryStoreDeps(), staleWorkspaceId, refs, now, pool)
    }
    await assignmentRecoveryStore.sweepStaleBlockedTasksPostgres(deps.assignmentRecoveryStoreDeps(), now, pool)
  }

  if (changes > 0) {
    deps.options.runtimeLogger?.info('memory-service', 'expire-all-stale-agents', { changes, engine: 'postgres' })
  }

  return changes
}

export async function expireStaleAgents(deps: AgentLivenessReaperDeps, workspaceId: string): Promise<number> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'postgres') {
    return deps.expireStaleAgentsPostgres(workspaceId, adapter.requirePostgres())
  }
  const changes = deps.expireStaleAgentsSqlite(workspaceId)
  if (changes > 0 && !deps.options.schedulerDisabled) {
    deps.invalidateCaches(workspaceId)
    await deps.maybeWakeIdleAgentsForWorkspaceAsync(workspaceId)
  }
  return changes
}

export function expireStaleAgentsSqlite(deps: AgentLivenessReaperDeps, workspaceId: string): number {
  const now = new Date().toISOString()
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = new Date(Date.now() - ttlMs).toISOString()
  const activityThreshold = new Date(Date.now() - (deps.options.agentActivityTtlMs || 24 * 60 * 60 * 1000)).toISOString()

  const staleCandidates = deps.db.prepare(`
    SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.session_id as sessionId,
           ai.updated_at as agentUpdatedAt, s.pid as sessionPid, s.updated_at as sessionUpdatedAt,
           ${LIVE_BINDING_EXISTS_SQL} as hasLiveBinding
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id
    WHERE ai.workspace_id = ? AND ai.status = 'active'
    AND (s.status IS NULL OR s.status != 'planned_offline')
    AND (
      (ai.session_id IS NOT NULL AND ai.session_id IN (SELECT id FROM sessions WHERE updated_at < ?))
      OR
      (ai.updated_at < ? AND (ai.session_id IS NULL OR ai.session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')))
      OR s.pid IS NOT NULL
      OR ${LIVE_BINDING_EXISTS_SQL}
    )
  `).all(workspaceId, threshold, activityThreshold) as StaleAgentCandidate[]

  const { phantoms, agentOccupiedPaneIds } = collectTerminalPaneEvidenceSqlite(deps, workspaceId)
  const { staleAgents: expirable, boundDead } = selectStaleAgents(
    staleCandidates,
    threshold,
    readChannelStateClaims(deps),
    agentOccupiedPaneIds
  )
  const boundDeadExpired = expireBoundDeadAgentsSqlite(deps, boundDead, now)
  const ttlStaleAgents: StaleAgentRef[] = mergeTerminalPhantoms(expirable, phantoms)
  const staleAgents: StaleAgentRef[] = [...ttlStaleAgents, ...boundDeadExpired]
  if (staleAgents.length === 0) {
    assignmentRecoveryStore.sweepStaleBlockedTasksSqlite(deps.assignmentRecoveryStoreDeps(), now)
    return 0
  }
  const ttlStaleIds = ttlStaleAgents.map((row) => row.id)
  const placeholders = ttlStaleIds.map(() => '?').join(',')
  let changes = boundDeadExpired.length
  if (ttlStaleIds.length > 0) {
    changes += deps.db.prepare(`
      UPDATE agent_instances
      SET status = 'expired', expires_at = ?, updated_at = ?, exit_reason = ?
      WHERE id IN (${placeholders}) AND status = 'active'
    `).run(now, now, HEARTBEAT_TTL_EXPIRED_EXIT_REASON, ...ttlStaleIds).changes

    deps.db.prepare(`
      UPDATE sessions
      SET agent_id = NULL, status = 'detached', updated_at = ?
      WHERE agent_id IN (${placeholders})
    `).run(now, ...ttlStaleIds)
  }

  markTerminalPhantomExitReasonsSqlite(deps, phantoms, now)

  // Post-write lead selection: see expireAllStaleAgentsSqlite.
  const leadIds = staleAgents.map((row) => row.id)
  const leadPlaceholders = leadIds.map(() => '?').join(',')
  const staleLeads = deps.db.prepare(`
    SELECT id FROM agent_instances
    WHERE is_lead = 1 AND status = 'expired' AND id IN (${leadPlaceholders})
  `).all(...leadIds) as Array<{ id: string }>

  // Clear lead state for stale leads.
  // Fix: port PG path behaviour (Finding fa66bee4) to SQLite — locked leads
  // degrade to stale_locked (not missing) so the agent can reclaim the lock on
  // its next session_start rather than requiring an operator gate or full
  // re-election. Only genuinely non-locked leads go to missing.
  const retentionEligible = leadLockRetentionEligibleIds(staleCandidates, boundDead, phantoms)
  for (const item of staleLeads) {
    const before = deps.getWorkspaceById(workspaceId)
    const decision = decideExpiredLeadLockState({
      leadAgentId: item.id,
      previousLeadState: before?.leadState,
      bindingResolves: retentionEligible.has(item.id)
    })
    const updated = deps.db.prepare(`
      UPDATE workspaces
      SET lead_agent_id = ?, lead_state = ?, lead_gate_opened_at = ?, updated_at = ?
      WHERE id = ? AND lead_agent_id = ?
        AND ${STILL_EXPIRED_AGENT_EXISTS_SQLITE}
    `).run(decision.leadAgentId, decision.leadState, now, now, workspaceId, item.id, item.id)
    if (updated.changes > 0) {
      deps.invalidateCaches(workspaceId)
      deps.recordLeadTransition({
        workspaceId,
        prevLeadAgentId: item.id,
        newLeadAgentId: decision.leadAgentId || undefined,
        trigger: 'stale-expiry',
        reason: decision.reason,
        actorAgentId: 'system',
        prevLeadState: before?.leadState,
        newLeadState: decision.leadState
      })
      announceLeadLockRelease(deps, {
        workspaceId,
        leadAgentId: item.id,
        previousLeadState: before?.leadState,
        decision
      })
    }
  }


  if (staleAgents.length > 0) {
    assignmentRecoveryStore.recoverTasksFromStaleAssignmentsSqlite(deps.assignmentRecoveryStoreDeps(), workspaceId, staleAgents, now)
    assignmentRecoveryStore.sweepStaleBlockedTasksSqlite(deps.assignmentRecoveryStoreDeps(), now)
  }

  if (changes > 0) {
    deps.options.runtimeLogger?.info('memory-service', 'expire-stale-agents', { workspaceId, changes })
  }

  return changes
}

export async function expireStaleAgentsPostgres(deps: AgentLivenessReaperDeps, workspaceId: string, pool: import('pg').Pool): Promise<number> {
  const now = new Date().toISOString()
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = new Date(Date.now() - ttlMs).toISOString()
  const activityThreshold = new Date(Date.now() - (deps.options.agentActivityTtlMs || 24 * 60 * 60 * 1000)).toISOString()

  const staleCandidatesResult = await pool.query<StaleAgentCandidate>(
    `
    SELECT ai.id, ai.workspace_id AS "workspaceId", ai.family, ai.session_id AS "sessionId",
           ai.updated_at AS "agentUpdatedAt", s.pid AS "sessionPid", s.updated_at AS "sessionUpdatedAt",
           ${LIVE_BINDING_EXISTS_SQL} AS "hasLiveBinding"
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id
    WHERE ai.workspace_id = $1 AND ai.status = 'active'
    AND (s.status IS NULL OR s.status != 'planned_offline')
    AND (
      (ai.session_id IS NOT NULL AND ai.session_id IN (SELECT id FROM sessions WHERE updated_at < $2))
      OR
      (ai.updated_at < $3 AND (ai.session_id IS NULL OR ai.session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')))
      OR s.pid IS NOT NULL
      OR ${LIVE_BINDING_EXISTS_SQL}
    )
    `,
    [workspaceId, threshold, activityThreshold]
  )
  const { phantoms, agentOccupiedPaneIds } = await collectTerminalPaneEvidencePostgres(deps, workspaceId, pool)
  const { staleAgents: expirable, boundDead } = selectStaleAgents(
    staleCandidatesResult.rows,
    threshold,
    readChannelStateClaims(deps),
    agentOccupiedPaneIds
  )
  const boundDeadExpired = await expireBoundDeadAgentsPostgres(deps, boundDead, now, pool)
  const ttlStaleAgents: StaleAgentRef[] = mergeTerminalPhantoms(expirable, phantoms)
  const staleAgents: StaleAgentRef[] = [...ttlStaleAgents, ...boundDeadExpired]
  if (staleAgents.length === 0) {
    await assignmentRecoveryStore.sweepStaleBlockedTasksPostgres(deps.assignmentRecoveryStoreDeps(), now, pool)
    return 0
  }
  const ttlStaleIds = ttlStaleAgents.map((row) => row.id)

  let changes = boundDeadExpired.length
  if (ttlStaleIds.length > 0) {
    const updateResult = await pool.query(
      `
      UPDATE agent_instances
      SET status = 'expired', expires_at = $1, updated_at = $1, exit_reason = $2
      WHERE id = ANY($3::text[]) AND status = 'active'
      `,
      [now, HEARTBEAT_TTL_EXPIRED_EXIT_REASON, ttlStaleIds]
    )
    changes += updateResult.rowCount ?? 0

    await pool.query(
      `
      UPDATE sessions
      SET agent_id = NULL, status = 'detached', updated_at = $1
      WHERE agent_id = ANY($2::text[])
      `,
      [now, ttlStaleIds]
    )
  }

  await markTerminalPhantomExitReasonsPostgres(deps, phantoms, now, pool)

  // Post-write lead selection: see expireAllStaleAgentsPostgres.
  const staleLeadsResult = await pool.query<{ id: string }>(
    `
    SELECT id FROM agent_instances
    WHERE is_lead = 1 AND status = 'expired' AND id = ANY($1::text[])
    `,
    [staleAgents.map((row) => row.id)]
  )
  const staleLeads = staleLeadsResult.rows

  const retentionEligible = leadLockRetentionEligibleIds(staleCandidatesResult.rows, boundDead, phantoms)
  for (const item of staleLeads) {
    const workspaceResult = await pool.query<{ lead_state: string | null }>(
      `SELECT lead_state FROM workspaces WHERE id = $1`,
      [workspaceId]
    )
    const prevLeadState = workspaceResult.rows[0]?.lead_state ?? null

    // Fix Finding fa66bee4: Preserve operator intent on locked leads
    const decision = decideExpiredLeadLockState({
      leadAgentId: item.id,
      previousLeadState: prevLeadState,
      bindingResolves: retentionEligible.has(item.id)
    })

    const clearResult = await pool.query(
      `
      UPDATE workspaces
      SET lead_agent_id = $1, lead_state = $2, lead_gate_opened_at = $3, updated_at = $4
      WHERE id = $5 AND lead_agent_id = $6
        AND ${stillExpiredAgentExistsPostgres('$6')}
      `,
      [decision.leadAgentId, decision.leadState, now, now, workspaceId, item.id]
    )
    if ((clearResult.rowCount ?? 0) > 0) {
      deps.invalidateCaches(workspaceId)
      await pool.query(
        `
        INSERT INTO lead_transitions (
          id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, reason,
          actor_agent_id, prev_lead_state, new_lead_state, created_at, metadata_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        `,
        [
          randomUUID(),
          workspaceId,
          item.id,
          decision.leadAgentId,
          'stale-expiry',
          decision.reason,
          'system',
          prevLeadState,
          decision.leadState,
          now,
          null
        ]
      )
      announceLeadLockRelease(deps, {
        workspaceId,
        leadAgentId: item.id,
        previousLeadState: prevLeadState,
        decision
      })
    }
  }

  if (staleAgents.length > 0) {
    await assignmentRecoveryStore.recoverTasksFromStaleAssignmentsPostgres(deps.assignmentRecoveryStoreDeps(), workspaceId, staleAgents, now, pool)
    await assignmentRecoveryStore.sweepStaleBlockedTasksPostgres(deps.assignmentRecoveryStoreDeps(), now, pool)
  }

  if (changes > 0) {
    deps.options.runtimeLogger?.info('memory-service', 'expire-stale-agents', { workspaceId, changes, engine: 'postgres' })
  }

  return changes
}
