import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  agentSatisfiesRequiredRoles,
  type AgentRole
} from '../agents.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { AgentCapabilityRow } from '../db/capability.js'
import type { RuntimeLogger } from '../runtime/logger.js'
import { isPresenceClaimFileName } from './channel-state-files.js'
import {
  collectTerminalTranscriptAuditSnapshot,
  renderTerminalTranscriptSupportReport,
  type TranscriptBindingInput
} from '../runtime/terminal-transcript-audit.js'
import {
  listAllPaneSnapshots,
  listIdentityPaneSnapshots,
  processRunsInsidePane,
  tmuxSocketPathForPane,
  type PaneProcessLister,
  setPaneTitleById,
  type TmuxPaneSnapshot,
  type TmuxRunner
} from '../terminal/tmux-orchestrator.js'
import {
  agentOperatorIdentityValues,
  buildPaneCoordinateTarget,
  normalizePaneEvidenceText,
  parseTmuxPaneIndex,
  SHELL_PANE_COMMANDS
} from './scheduler-assignment.js'
import { callsignSlotSuffix, reservedCallsignSlots } from './callsign.js'
import {
  isLeadReservedCallsign,
  isOperatorCallsignLike,
  operatorCallsignPrefixForFamily,
  paneTitleDisplayName,
  relabelPaneTitle
} from './register-identity-helpers.js'
import {
  TerminalBindingCreateInputSchema,
  isPaneCoordinateShapedSessionId,
  toTerminalBindingRecord,
  type TerminalBindingCreateInput
} from './sessions.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS, isProcessAlive } from './agent-liveness.js'
import type { AgentInstanceRecord } from './agents-service.js'
import {
  capabilityTierMapFrom,
  resolveAgentTierFromMap
} from './capability-router.js'
import { readStringValue } from './metadata-utils.js'
import type { TaskRecord } from './task-record-types.js'
import type {
  PaneAgentResolution,
  RuntimeSessionRecord,
  TerminalBindingRecord,
  TerminalTranscriptAuditInput,
  TerminalTranscriptAuditResult
} from './terminal-binding-types.js'
import type { WorkspaceRecord } from './workspaces.js'

export interface TerminalBindingsDeps {
  db: any
  options: {
    namespace: string
    dataDir?: string
    agentHeartbeatTtlMs?: number
    schedulerDisabled?: boolean
    runtimeLogger?: RuntimeLogger
    tmuxRunner?: TmuxRunner
    processLister?: PaneProcessLister
  }
  getAdapter(): StorageAdapter
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  listActiveAgentInstancesAsync(
    workspaceId: string,
    options?: { includeHistoricalRoster?: boolean }
  ): Promise<AgentInstanceRecord[]>
  // Every row regardless of status. listActiveAgentInstancesAsync hardcodes status = 'active'
  // (agents-service.ts:159) and includeHistoricalRoster only relaxes the liveness join, so an
  // EXPIRED agent is invisible to it — which is precisely the row that still owns a callsign a
  // stale pane title is trying to hand to someone else (task 308d658a).
  listAgentInstancesAsync(workspaceId: string): Promise<AgentInstanceRecord[]>
  listActiveOperatorLabelsAsync(workspaceId: string, excludeAgentId?: string | null): Promise<string[]>
  updateAgentInstanceAsync(input: unknown): Promise<AgentInstanceRecord>
  listCapabilityMatrixAsync(): Promise<AgentCapabilityRow[]>
  createTaskAsync(input: unknown): Promise<TaskRecord>
  startRuntimeSessionAsync(input: unknown): Promise<RuntimeSessionRecord>
  getRuntimeSessionByIdAsync(sessionId: string): Promise<RuntimeSessionRecord | null>
  listWorkspacesAsync(options?: { includeArchived?: boolean }): Promise<WorkspaceRecord[]>
}

export async function resolveTmuxPaneByIdAsync(deps: TerminalBindingsDeps, primaryPaneId: string): Promise<{ tmuxSessionName: string; tmuxWindowIndex?: number; tmuxPaneIndex: number; paneTitle?: string } | null> {
  if (!primaryPaneId) return null
  let panes: TmuxPaneSnapshot[]
  try {
    panes = listAllPaneSnapshots(deps.options.tmuxRunner)
  } catch {
    return null
  }
  const match = panes.find((pane) => pane.paneId === primaryPaneId)
  if (!match || typeof match.paneIndex !== 'number') return null
  return {
    tmuxSessionName: match.sessionName,
    tmuxWindowIndex: match.windowIndex,
    tmuxPaneIndex: match.paneIndex,
    paneTitle: match.paneTitle
  }
}

/** Resolve a title destination from live physical evidence, across every workspace/family.
 * Coordinates are discovery only: writes always address the resulting stable pane id.
 * A recorded stable id must never fall back to a reused coordinate when it is missing.
 */
export async function resolveOwnedPaneTitleTargetAsync(deps: TerminalBindingsDeps, input: {
  agentId: string
  workspaceId: string
  tmuxPaneId?: string | null
  tmuxSessionName?: string | null
  tmuxWindowIndex?: number | null
  tmuxPaneIndex?: number | null
}): Promise<string | null> {
  try {
    const panes = listIdentityPaneSnapshots(deps.options.tmuxRunner)
    const stableId = input.tmuxPaneId?.trim()
    const matches = panes.filter((pane) => !pane.dead && (stableId
      ? /^%\d+$/.test(stableId) && pane.paneId === stableId
      : pane.sessionName === input.tmuxSessionName && pane.paneIndex === input.tmuxPaneIndex &&
        (input.tmuxWindowIndex == null || pane.windowIndex === input.tmuxWindowIndex)))
    if (matches.length !== 1) return null
    const paneId = matches[0].paneId
    // Do not scope by the writer or include potentially stale coordinates in the owner query.
    const owner = await resolveAgentForPaneEvidenceAsync(deps, { tmuxPane: paneId })
    return owner.ok && owner.agentId === input.agentId && owner.workspaceId === input.workspaceId ? paneId : null
  } catch {
    return null
  }
}

// "Is this row the same pane as the claimant?" A row that recorded its stable tmux pane id is the
// same pane only when the ids agree: coordinates are a position, and a pane close, insert or swap
// moves a different pane onto them without moving any process. A row written before the id existed
// can only be matched positionally, which keeps callers without a pane id working as before.
// A pane id is local to one tmux server, so two rows that both name their server match on the id
// only when the server is the same (task 9ae1a432).
const SQLITE_SAME_PANE_PREDICATE = `(
        (tmux_pane_id IS NOT NULL AND ? IS NOT NULL AND tmux_pane_id = ?
          AND (tmux_socket_path IS NULL OR ? IS NULL OR tmux_socket_path = ?))
        OR (
          tmux_pane_id IS NULL
          AND tmux_session_name = ?
          AND ((tmux_window_index IS NULL AND ? IS NULL) OR tmux_window_index = ?)
          AND tmux_pane_index = ?
        )
      )`

function sqliteSamePaneParams(input: {
  tmuxPaneId?: string | null
  tmuxSessionName: string
  tmuxWindowIndex?: number | null
  tmuxPaneIndex: number
  tmuxSocketPath?: string | null
}): unknown[] {
  const paneId = input.tmuxPaneId ?? null
  const socketPath = input.tmuxSocketPath ?? null
  const windowIndex = input.tmuxWindowIndex ?? null
  return [paneId, paneId, socketPath, socketPath, input.tmuxSessionName, windowIndex, windowIndex, input.tmuxPaneIndex]
}

// Postgres twin; `first` is the 1-based index of the first of its five parameters
// (paneId, sessionName, windowIndex, paneIndex, socketPath), see postgresSamePaneParams.
function postgresSamePanePredicate(first: number): string {
  return `(
        (tmux_pane_id IS NOT NULL AND $${first}::text IS NOT NULL AND tmux_pane_id = $${first}::text
          AND (tmux_socket_path IS NULL OR $${first + 4}::text IS NULL OR tmux_socket_path = $${first + 4}::text))
        OR (
          tmux_pane_id IS NULL
          AND tmux_session_name = $${first + 1}
          AND tmux_window_index IS NOT DISTINCT FROM $${first + 2}
          AND tmux_pane_index = $${first + 3}
        )
      )`
}

function postgresSamePaneParams(input: {
  tmuxPaneId?: string | null
  tmuxSessionName: string
  tmuxWindowIndex?: number | null
  tmuxPaneIndex: number
  tmuxSocketPath?: string | null
}): unknown[] {
  return [input.tmuxPaneId ?? null, input.tmuxSessionName, input.tmuxWindowIndex ?? null, input.tmuxPaneIndex, input.tmuxSocketPath ?? null]
}

// The stable id for a pane the caller only knows by position. Registration paths that read
// $TMUX_PANE pass the id directly; everything else (launch plans, operator manual bind, older
// callers) can still be upgraded from the live pane list when tmux is reachable.
export function resolvePaneIdFromCoordinates(deps: TerminalBindingsDeps, input: {
  tmuxSessionName: string
  tmuxWindowIndex?: number | null
  tmuxPaneIndex: number
}): string | undefined {
  // A disabled scheduler is the operator's hard boundary against Codorq touching tmux. Keep the
  // coordinate-only binding as a documented legacy fallback instead of probing the tmux server
  // merely to enrich it with a stable pane id.
  if (deps.options.schedulerDisabled) return undefined
  let panes: TmuxPaneSnapshot[]
  try {
    panes = listAllPaneSnapshots(deps.options.tmuxRunner)
  } catch {
    return undefined
  }
  const match = panes.find((pane) =>
    pane.sessionName === input.tmuxSessionName
    && pane.paneIndex === input.tmuxPaneIndex
    && (pane.windowIndex ?? 0) === (input.tmuxWindowIndex ?? 0)
  )
  return match?.paneId || undefined
}

// A pane that moved keeps its id and changes its coordinates. Re-resolve the row from the id and
// rewrite the address in place so wake delivery follows the pane; returns the refreshed record when
// something changed, null when the row was already current or the pane cannot be located.
export async function healTerminalBindingFromStablePaneAsync(
  deps: TerminalBindingsDeps,
  binding: TerminalBindingRecord
): Promise<TerminalBindingRecord | null> {
  if (!binding.tmuxPaneId) return null
  const resolved = await resolveTmuxPaneByIdAsync(deps, binding.tmuxPaneId)
  if (!resolved) return null
  if (
    binding.tmuxSessionName === resolved.tmuxSessionName
    && (binding.tmuxWindowIndex ?? null) === (resolved.tmuxWindowIndex ?? null)
    && binding.tmuxPaneIndex === resolved.tmuxPaneIndex
  ) return null
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    deps.db.prepare(`
      UPDATE terminal_bindings
      SET tmux_session_name = ?, tmux_window_index = ?, tmux_pane_index = ?, updated_at = ?
      WHERE id = ?
    `).run(resolved.tmuxSessionName, resolved.tmuxWindowIndex ?? null, resolved.tmuxPaneIndex, now, binding.id)
  } else {
    await adapter.requirePostgres().query(
      `
      UPDATE terminal_bindings
      SET tmux_session_name = $1, tmux_window_index = $2, tmux_pane_index = $3, updated_at = $4
      WHERE id = $5
      `,
      [resolved.tmuxSessionName, resolved.tmuxWindowIndex ?? null, resolved.tmuxPaneIndex, now, binding.id]
    )
  }
  deps.options.runtimeLogger?.info('memory-service', 'terminal-binding-coordinates-healed', {
    workspaceId: binding.workspaceId,
    agentId: binding.agentId,
    tmuxPaneId: binding.tmuxPaneId,
    from: `${binding.tmuxSessionName}:${binding.tmuxWindowIndex ?? 0}.${binding.tmuxPaneIndex}`,
    to: `${resolved.tmuxSessionName}:${resolved.tmuxWindowIndex ?? 0}.${resolved.tmuxPaneIndex}`
  })
  return {
    ...binding,
    tmuxSessionName: resolved.tmuxSessionName,
    tmuxWindowIndex: resolved.tmuxWindowIndex,
    tmuxPaneIndex: resolved.tmuxPaneIndex,
    updatedAt: now
  }
}

// ensureTerminalBindingFromPaneEvidenceAsync calls replaceOtherSamePaneClaimsAsync, which reassigns
// a pane away from whoever held it. That is correct for the common case — pane reuse after a
// restart, where the previous occupant's process is gone but its agent row has not expired yet, so
// first-hand pane evidence must beat the stale record. But it also silently absorbs a mis-resolved
// pane id: an agent that read its pane from `tmux display-message` (which returns the attached
// client's ACTIVE pane, not the caller's) steals the focused agent's binding without a trace.
//
// This warns instead of throwing, deliberately. The two cases are indistinguishable from the DB and
// from tmux — both present as "a different live-looking agent holds the pane I claim to be in" — and
// rejecting would strand every post-restart rebind for a full heartbeat TTL, breaking wake routing
// fleet-wide to prevent the rarer mis-bind. The hard refusal stays on createTerminalBinding
// (task 7d605c63), where the caller asserts coordinates rather than reporting its own pane.
// Shared by the register-time collision warning above and the wake-delivery conflict guard
// below: both need "which OTHER live agent, if any, is bound to these exact tmux coordinates
// right now" (task 308d658a's AC4 needs this at wake time, not only at register time).
export async function findOtherLiveAgentAtPaneCoordinatesAsync(deps: TerminalBindingsDeps, input: {
  agentId: string
  sessionId?: string
  tmuxPaneId?: string
  tmuxSessionName: string
  tmuxWindowIndex?: number
  tmuxPaneIndex: number
  /**
   * The caller's own binding creation time. When supplied, a candidate row created AFTER this
   * timestamp is skipped: it is the newcomer at these coordinates, not the caller, so it is the
   * one whose own wake should be refused later, not the caller's. Without a tiebreaker, two
   * bindings that both legitimately name the same coordinates (one stale/transitional, one live)
   * refuse each other's wake symmetrically -- neither ever gets delivered.
   */
  ownBindingCreatedAt?: string
}): Promise<AgentInstanceRecord | null> {
  const adapter = deps.getAdapter()
  let rows: Array<{ agent_id: string; session_id: string | null; created_at: string }>
  if (adapter.engine === 'sqlite') {
    rows = deps.db.prepare(`
      SELECT agent_id, session_id, created_at FROM terminal_bindings
      WHERE ${SQLITE_SAME_PANE_PREDICATE}
        AND status <> 'replaced'
    `).all(...sqliteSamePaneParams(input)) as Array<{ agent_id: string; session_id: string | null; created_at: string }>
  } else {
    const pool = adapter.requirePostgres()
    const res = await pool.query(`
      SELECT agent_id, session_id, created_at FROM terminal_bindings
      WHERE ${postgresSamePanePredicate(1)}
        AND status <> 'replaced'
    `, postgresSamePaneParams(input))
    rows = res.rows
  }
  for (const row of rows) {
    if (row.agent_id === input.agentId) continue
    // Same session on the pane is the same process re-reporting itself, not a collision.
    if (input.sessionId && row.session_id === input.sessionId) continue
    if (input.ownBindingCreatedAt && new Date(row.created_at).getTime() > new Date(input.ownBindingCreatedAt).getTime()) continue
    const oldAgent = await deps.getAgentInstanceByIdAsync(row.agent_id)
    if (!oldAgent || (oldAgent.status !== 'active' && oldAgent.status !== 'idle')) continue
    return oldAgent
  }
  return null
}

// A live same-workspace holder is displaced rather than refused (see paneReplacementRefused), but
// never silently: the takeover is logged as a warning and stamped on the claimant's metadata so the
// roster and idle report can show whose identity it superseded. Shared by the coordinate-asserting
// bind (createTerminalBinding) and the pane-evidence bind (session_start / presence hook), which
// used to log only, and only when a logger was configured.
async function stampLiveTakeoverAsync(deps: TerminalBindingsDeps, input: {
  workspaceId: string
  claimingAgentId: string
  oldAgent: AgentInstanceRecord
  newAgent: AgentInstanceRecord | null
  tmuxPaneId?: string | null
  tmuxSessionName?: string | null
  tmuxWindowIndex?: number | null
  tmuxPaneIndex?: number | null
  now: string
}): Promise<void> {
  const { oldAgent, newAgent } = input
  if (oldAgent.status !== 'active' && oldAgent.status !== 'idle') return
  if (oldAgent.workspaceId !== input.workspaceId) return
  const takeover = {
    at: input.now,
    replacedAgentId: oldAgent.id,
    replacedDisplayName: oldAgent.displayName,
    tmuxPaneId: input.tmuxPaneId ?? null,
    tmuxSessionName: input.tmuxSessionName ?? null,
    tmuxWindowIndex: input.tmuxWindowIndex ?? null,
    tmuxPaneIndex: input.tmuxPaneIndex ?? null
  }
  const paneLabel = input.tmuxPaneId ?? `${input.tmuxSessionName}:${input.tmuxWindowIndex ?? 0}.${input.tmuxPaneIndex}`
  deps.options.runtimeLogger?.warn('memory-service', 'terminal-binding-live-takeover', {
    workspaceId: input.workspaceId,
    claimingAgentId: input.claimingAgentId,
    claimingDisplayName: newAgent?.displayName,
    ...takeover
  }, `pane ${paneLabel} claimed by '${input.claimingAgentId}' was bound to live agent '${oldAgent.id}' (${oldAgent.displayName}); its binding is now replaced`)
  if (!newAgent) return
  try {
    await deps.updateAgentInstanceAsync({
      agentId: newAgent.id,
      metadata: { ...(newAgent.metadata || {}), paneTakeover: takeover },
      canonicalizeIdentityLabels: false
    })
  } catch {
    // The warning above is the durable log signal; a failed metadata stamp must not fail the bind.
  }
}

async function warnOnPaneHeldByDifferentLiveAgentAsync(deps: TerminalBindingsDeps, input: {
  workspaceId: string
  agentId: string
  sessionId?: string
  primaryPaneId?: string
  tmuxSessionName: string
  tmuxWindowIndex?: number
  tmuxPaneIndex: number
}): Promise<void> {
  const logger = deps.options.runtimeLogger
  const newAgent = await deps.getAgentInstanceByIdAsync(input.agentId)
  const oldAgent = await findOtherLiveAgentAtPaneCoordinatesAsync(deps, { ...input, tmuxPaneId: input.primaryPaneId })
  if (oldAgent) {
    if (isSameAgentRebind(oldAgent, newAgent)) return
    // The displacement itself is recorded on the claimant whether or not a logger exists; this is
    // the session_start / presence-hook path the register-path stamp did not cover.
    await stampLiveTakeoverAsync(deps, {
      workspaceId: input.workspaceId,
      claimingAgentId: input.agentId,
      oldAgent,
      newAgent,
      tmuxPaneId: input.primaryPaneId,
      tmuxSessionName: input.tmuxSessionName,
      tmuxWindowIndex: input.tmuxWindowIndex,
      tmuxPaneIndex: input.tmuxPaneIndex,
      now: new Date().toISOString()
    })
    if (!logger) return
    logger.warn(
      'memory-service',
      'terminal-binding-pane-collision',
      {
        workspaceId: input.workspaceId,
        claimingAgentId: input.agentId,
        claimingDisplayName: newAgent?.displayName,
        claimingSessionId: input.sessionId,
        heldByAgentId: oldAgent.id,
        heldByDisplayName: oldAgent.displayName,
        heldByWorkspaceId: oldAgent.workspaceId,
        heldBySessionId: oldAgent.sessionId,
        primaryPaneId: input.primaryPaneId,
        tmuxSessionName: input.tmuxSessionName,
        tmuxWindowIndex: input.tmuxWindowIndex,
        tmuxPaneIndex: input.tmuxPaneIndex
      },
      `pane claimed by '${input.agentId}' is still bound to live agent '${oldAgent.id}'; taking it over on pane evidence — verify the claimer read $TMUX_PANE and not \`tmux display-message\``
    )
  }
}

export async function ensureTerminalBindingFromPaneEvidenceAsync(deps: TerminalBindingsDeps, input: {
  workspaceId: string
  agentId: string
  sessionId?: string
  primaryPaneId?: string
  tmuxSessionName?: string
  tmuxWindowIndex?: number
  tmuxPaneIndex?: number
}): Promise<TerminalBindingRecord | null> {
  if (!input.primaryPaneId) return null
  const existing = await getTerminalBinding(deps, input.agentId, input.workspaceId)
  // Resolve the current pane's coords first. session_start's primaryPaneId is authoritative
  // for where the agent is NOW; an existing binding may point at a stale pane after a reclaim,
  // or lack tmux coordinates entirely. Either way the wake path must end up at the current pane.
  let bindSessionName = input.tmuxSessionName
  let bindWindowIndex = input.tmuxWindowIndex
  let bindPaneIndex: number | undefined = input.tmuxPaneIndex
  let bindPaneTitle: string | undefined
  // The live tmux lookup always wins over a caller-supplied tmuxSessionName/tmuxWindowIndex/
  // tmuxPaneIndex: those can be stale (e.g. a baked-in env var from a session that has since
  // been renamed), while `resolved` reflects the pane's actual current tmux coordinates.
  const resolved = await resolveTmuxPaneByIdAsync(deps, input.primaryPaneId)
  if (resolved) {
    bindSessionName = resolved.tmuxSessionName || bindSessionName
    bindWindowIndex = typeof resolved.tmuxWindowIndex === 'number' ? resolved.tmuxWindowIndex : bindWindowIndex
    bindPaneIndex = resolved.tmuxPaneIndex
    bindPaneTitle = resolved.paneTitle
  }
  // The live lookup by primaryPaneId failed (no tmux, unknown pane id, or a transient listing
  // miss) AND the caller supplied no coordinate fallback either: there is nothing to reconcile
  // against, so keep the best existing binding rather than fabricate or destroy one. This is the
  // one case this function cannot "fail loudly" on its own -- task 308d658a's caller (agent_register
  // in mcp/server.ts) independently re-verifies the resulting binding against primaryPaneId and
  // surfaces a paneBindingWarning when this path was taken and drift is still possible.
  if (!bindSessionName || typeof bindPaneIndex !== 'number') {
    return existing && existing.status === 'live' ? existing : null
  }
  await warnOnPaneHeldByDifferentLiveAgentAsync(deps, {
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    sessionId: input.sessionId,
    primaryPaneId: input.primaryPaneId,
    tmuxSessionName: bindSessionName,
    tmuxWindowIndex: bindWindowIndex,
    tmuxPaneIndex: bindPaneIndex
  })
  await replaceOtherSamePaneClaimsAsync(deps, {
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    sessionId: input.sessionId,
    primaryPaneId: input.primaryPaneId,
    tmuxSessionName: bindSessionName,
    tmuxWindowIndex: bindWindowIndex,
    tmuxPaneIndex: bindPaneIndex
  })
  await reconcileAgentOperatorIdentityFromPaneTitleAsync(deps, {
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    paneTitle: bindPaneTitle
  })
  // Preserve a committed callsign reallocation (for example when pane-title reconciliation refused
  // a stale/colliding pre-expiry label) by normalizing any callsign-shaped native pane title before
  // persisting terminal_bindings.pane_title.
  if (bindPaneTitle && isOperatorCallsignLike(paneTitleDisplayName(bindPaneTitle))) {
    const currentAgent = await deps.getAgentInstanceByIdAsync(input.agentId)
    const committedLabel =
      readStringValue(currentAgent?.operatorLabel) || readStringValue(currentAgent?.displayName)
    if (committedLabel && paneTitleDisplayName(bindPaneTitle) !== committedLabel) {
      bindPaneTitle = relabelPaneTitle(bindPaneTitle, committedLabel) ?? bindPaneTitle
    }
  }
  const socketPath = await provenRuntimeSocketPath(deps, input.primaryPaneId, input.sessionId)
  // Existing live binding already targets the current pane: nothing to reconcile.
  if (
    existing &&
    existing.status === 'live' &&
    existing.tmuxPaneId === input.primaryPaneId &&
    (!socketPath || existing.tmuxSocketPath === socketPath) &&
    existing.tmuxSessionName === bindSessionName &&
    (existing.tmuxWindowIndex ?? null) === (bindWindowIndex ?? null) &&
    existing.tmuxPaneIndex === bindPaneIndex
  ) {
    return existing
  }
  // Existing binding is stale (points at another pane) or coordinate-less or not live: repair/reactivate it in
  // place to the current pane. createTerminalBinding would INSERT a new row (its same-agent
  // rebind path only matches rows already at the target pane coords), which collides with the
  // one-non-replaced-binding-per-agent unique index.
  if (existing) {
    const now = new Date().toISOString()
    const adapter = deps.getAdapter()
    if (adapter.engine === 'sqlite') {
      // last_heartbeat_at is refreshed with the repair, not left at whatever the previous session
      // died on: toTerminalBindingRecord DERIVES the record status from that timestamp's age, so a
      // row updated to status='live' with a stale heartbeat still reads back as stale or
      // transport_dead — which is what made agent_register report a binding it had just written as
      // "missing" (task 10947f8a). First-hand pane evidence is a heartbeat: the agent proved it is
      // at this pane right now.
      deps.db.prepare(`
        UPDATE terminal_bindings
        SET tmux_session_name = ?, tmux_window_index = ?, tmux_pane_index = ?, tmux_pane_id = ?, tmux_socket_path = COALESCE(?, tmux_socket_path),
            session_id = COALESCE(?, session_id), pane_title = COALESCE(?, pane_title),
            status = 'live', last_heartbeat_at = ?, updated_at = ?
        WHERE id = ?
      `).run(bindSessionName, bindWindowIndex ?? null, bindPaneIndex, input.primaryPaneId, socketPath ?? null, input.sessionId ?? null, bindPaneTitle ?? null, now, now, existing.id)
    } else {
      const pool = adapter.requirePostgres()
      await pool.query(
        `
        UPDATE terminal_bindings
        SET tmux_session_name = $1, tmux_window_index = $2, tmux_pane_index = $3, tmux_pane_id = $4, tmux_socket_path = COALESCE($9, tmux_socket_path),
            session_id = COALESCE($5, session_id), pane_title = COALESCE($6, pane_title),
            status = 'live', last_heartbeat_at = $7, updated_at = $7
        WHERE id = $8
        `,
        [bindSessionName, bindWindowIndex ?? null, bindPaneIndex, input.primaryPaneId, input.sessionId ?? null, bindPaneTitle ?? null, now, existing.id, socketPath ?? null]
      )
    }
    return getTerminalBinding(deps, input.agentId, input.workspaceId)
  }
  return createTerminalBinding(deps, {
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    sessionId: input.sessionId,
    tmuxSessionName: bindSessionName,
    tmuxWindowIndex: bindWindowIndex,
    tmuxPaneIndex: bindPaneIndex,
    tmuxPaneId: input.primaryPaneId,
    paneTitle: bindPaneTitle || undefined
  })
}

export async function reconcileAgentOperatorIdentityFromPaneTitleAsync(deps: TerminalBindingsDeps, input: {
  workspaceId: string
  agentId: string
  paneTitle?: string
}): Promise<void> {
  const paneLabel = paneTitleDisplayName(input.paneTitle || '')
  if (!isOperatorCallsignLike(paneLabel)) return
  const agent = await deps.getAgentInstanceByIdAsync(input.agentId)
  if (!agent || agent.workspaceId !== input.workspaceId) return
  // An explicit Cockpit save takes precedence over a native title left by an earlier turn.
  if (agent.metadata?.cockpitDisplayName === agent.displayName) return
  const expectedPrefix = operatorCallsignPrefixForFamily(agent.family)
  if (expectedPrefix && !paneLabel.startsWith(`${expectedPrefix}-`)) return
  // A pane title is not evidence of leadership. The lead's title survives its process, so the
  // next agent to bind that pane would adopt the lead's callsign as its own durable identity.
  // Liveness of the previous owner is deliberately not the test: the conflicting-live-owner
  // check below is exactly what failed to fire in the incident, because there was no live lead.
  if (isLeadReservedCallsign(paneLabel) && !agent.isLead && !agent.roles.includes('lead')) return
  // A pane title outlives the process that wrote it, so it is display state, not identity
  // evidence. The ownership test below is deliberately NOT a liveness test.
  //
  // Live repro on task 308d658a: Epsilon rebound its own %940, whose title still read
  // `ag-codorq-zeta` from a previous occupant. Zeta's roster row had expired, so a liveness-based
  // check found no conflicting owner and Epsilon adopted Zeta's callsign as its durable identity —
  // after which normal title sync rendered Zeta on both panes. A manual repaint only masked it;
  // the corrupted identity survived and would recur on the next sync.
  //
  // An expired or idle row still owns its callsign. Task 3b1f0317 tightened which pane-title
  // SHAPES are adoptable and this class came back anyway, because the test was still "is the
  // previous owner alive right now". Reusing a retired agent's callsign also mints a duplicate
  // identity across the roster's history, which is what makes two panes render the same name.
  //
  // Adoption itself is preserved: a label no roster row has ever held is still adopted, which is
  // the deliberate-operator-rename case this function exists for.
  const rosterAgents = await deps.listAgentInstancesAsync(input.workspaceId)
  const exactConflict = rosterAgents.find((other) => {
    if (other.id === agent.id) return false
    return agentOperatorIdentityValues(other).has(paneLabel)
  })
  if (exactConflict) return

  // Spoken callsign suffixes stay blocked only against currently reserved operator labels
  // (active or within the revivable reservation window), so a released suffix can still be
  // deliberately adopted via pane title under another prefix while exact historical labels
  // remain reserved forever.
  const paneSlotSuffix = callsignSlotSuffix(paneLabel)
  if (paneSlotSuffix) {
    const reservedLabels = await deps.listActiveOperatorLabelsAsync(input.workspaceId, agent.id)
    if (reservedCallsignSlots(reservedLabels).has(paneSlotSuffix)) return
  }

  const currentMetadata = agent.metadata || {}
  const metadata: Record<string, unknown> = {
    ...currentMetadata,
    operatorLabel: paneLabel,
    operatorCallsign: paneLabel
  }
  const metadataDisplayName = readStringValue(currentMetadata.displayName)
  if (
    !metadataDisplayName ||
    isOperatorCallsignLike(metadataDisplayName) ||
    metadataDisplayName === agent.displayName ||
    metadataDisplayName === agent.operatorLabel
  ) {
    metadata.displayName = paneLabel
  }
  // This caller decides every identity field itself and spreads the agent's current metadata into
  // the request, so the canonical-rename write must not run over it: it would rewrite
  // logicalDisplayName, the stable identity the stale_self_identity redirect resolves a restarted
  // session against, to whatever the operator currently has in the pane title.
  // A rename or session change can land while the roster and its reservations are read.
  try {
    await deps.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata,
      canonicalizeIdentityLabels: false,
      expectedState: agent.sessionId
        ? { sessionId: agent.sessionId, metadataJson: JSON.stringify(currentMetadata) }
        : undefined
    })
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'Agent observation superseded') throw error
  }
}

export async function replaceOtherSamePaneClaimsAsync(deps: TerminalBindingsDeps, input: {
  workspaceId: string
  agentId: string
  sessionId?: string
  primaryPaneId: string
  tmuxSessionName: string
  tmuxWindowIndex?: number
  tmuxPaneIndex: number
}): Promise<void> {
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    deps.db.prepare(`
      UPDATE terminal_bindings
      SET status = 'replaced', replaced_by_agent_id = ?, updated_at = ?
      WHERE workspace_id = ?
        AND agent_id <> ?
        AND status <> 'replaced'
        AND ${SQLITE_SAME_PANE_PREDICATE}
    `).run(
      input.agentId,
      now,
      input.workspaceId,
      input.agentId,
      ...sqliteSamePaneParams({ ...input, tmuxPaneId: input.primaryPaneId })
    )
    deps.db.prepare(`
      UPDATE sessions
      SET status = 'detached', agent_id = NULL, updated_at = ?
      WHERE workspace_id = ?
        AND agent_id <> ?
        AND status = 'active'
        AND json_extract(metadata_json, '$.tmuxSessionName') = ?
        AND (
          (json_type(metadata_json, '$.primaryWindowIndex') IS NULL AND ? IS NULL)
          OR json_extract(metadata_json, '$.primaryWindowIndex') = ?
        )
        AND json_extract(metadata_json, '$.primaryPaneId') = ?
        AND id <> COALESCE(?, '')
    `).run(
      now,
      input.workspaceId,
      input.agentId,
      input.tmuxSessionName,
      input.tmuxWindowIndex ?? null,
      input.tmuxWindowIndex ?? null,
      input.primaryPaneId,
      input.sessionId ?? null
    )
    return
  }

  const pool = adapter.requirePostgres()
  await pool.query(
    `
    UPDATE terminal_bindings
    SET status = 'replaced', replaced_by_agent_id = $1, updated_at = $2
    WHERE workspace_id = $3
      AND agent_id <> $4
      AND status <> 'replaced'
      AND ${postgresSamePanePredicate(5)}
    `,
    [
      input.agentId,
      now,
      input.workspaceId,
      input.agentId,
      ...postgresSamePaneParams({ ...input, tmuxPaneId: input.primaryPaneId })
    ]
  )
  await pool.query(
    `
    UPDATE sessions
    SET status = 'detached', agent_id = NULL, updated_at = $1
    WHERE workspace_id = $2
      AND agent_id <> $3
      AND status = 'active'
      AND metadata_json::jsonb ->> 'tmuxSessionName' = $4
      AND (
        (metadata_json::jsonb ->> 'primaryWindowIndex' IS NULL AND $5::text IS NULL)
        OR metadata_json::jsonb ->> 'primaryWindowIndex' = $5::text
      )
      AND metadata_json::jsonb ->> 'primaryPaneId' = $6
      AND id <> COALESCE($7, '')
    `,
    [
      now,
      input.workspaceId,
      input.agentId,
      input.tmuxSessionName,
      input.tmuxWindowIndex !== undefined ? String(input.tmuxWindowIndex) : null,
      input.primaryPaneId,
      input.sessionId ?? null
    ]
  )
}

export async function collapseDuplicateLiveTerminalBindingsAsync(deps: TerminalBindingsDeps): Promise<number> {
  const adapter = deps.getAdapter()
  const now = new Date().toISOString()
  if (adapter.engine === 'sqlite') {
    const info = deps.db.prepare(`
      UPDATE terminal_bindings
      SET status = 'replaced', updated_at = ?
      WHERE status = 'live'
        AND tmux_session_name IS NOT NULL
        AND tmux_pane_index IS NOT NULL
        AND id NOT IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY workspace_id,
                COALESCE(tmux_pane_id, tmux_session_name || ':' || COALESCE(tmux_window_index, 0) || '.' || tmux_pane_index)
              ORDER BY updated_at DESC, id DESC
            ) AS rn
            FROM terminal_bindings
            WHERE status = 'live' AND tmux_session_name IS NOT NULL AND tmux_pane_index IS NOT NULL
          ) WHERE rn = 1
        )
    `).run(now)
    return info.changes ?? 0
  }
  const pool = adapter.requirePostgres()
  const res = await pool.query(
    `
    UPDATE terminal_bindings t
    SET status = 'replaced', updated_at = $1
    FROM (
      SELECT id, ROW_NUMBER() OVER (
        PARTITION BY workspace_id,
          COALESCE(tmux_pane_id, tmux_session_name || ':' || COALESCE(tmux_window_index, 0)::text || '.' || tmux_pane_index::text)
        ORDER BY updated_at DESC, id DESC
      ) AS rn
      FROM terminal_bindings
      WHERE status = 'live' AND tmux_session_name IS NOT NULL AND tmux_pane_index IS NOT NULL
    ) ranked
    WHERE t.id = ranked.id AND ranked.rn > 1
    `,
    [now]
  )
  return res.rowCount ?? 0
}


// A rebind counts as "the same agent" only within one workspace: displayName, logicalName and
// operatorLabel are per-workspace labels (`claude-1`, `cl-<ws>-alpha`), so two workspaces can
// carry the same label for unrelated agents. Without the workspace check, that collision would
// be a cross-workspace pane takeover through the reattach path.
function isSameAgentRebind(
  oldAgent: AgentInstanceRecord | null,
  newAgent: AgentInstanceRecord | null
): boolean {
  if (!oldAgent || !newAgent) return false
  if (oldAgent.workspaceId !== newAgent.workspaceId) return false
  return oldAgent.displayName === newAgent.displayName
    || oldAgent.logicalName === newAgent.logicalName
    || oldAgent.operatorLabel === newAgent.operatorLabel
}

// Refusal splits by workspace, because the two cases are not the same risk. The 7d605c63 hijack was
// a foreign workspace, and a test suite, writing coordinates they never occupied; a foreign
// workspace has no legitimate claim on a pane this one holds, so that refusal is unchanged.
//
// Inside one workspace the claimant reports the pane it resolved from its own process, so it is the
// pane's actual occupant and the holder row is what is out of date — after a restart, a `/clear`, or
// a pane reuse. Refusing there left the true occupant unable to correct the record, which is what
// stranded the fleet. Holder liveness is deliberately not the discriminator: a pid that probes alive
// still reads `stale` once the session row leaves status 'active', so keying on it would refuse
// exactly the recoveries this restores. The displacement is made explicit instead — the old binding
// is marked `replaced` and logged with the holder's liveness signal.
function paneReplacementRefused(holder: AgentInstanceRecord, claimingWorkspaceId: string): boolean {
  if (holder.status !== 'active' && holder.status !== 'idle') return false
  return holder.workspaceId !== claimingWorkspaceId
}

async function provenRuntimeSocketPath(deps: TerminalBindingsDeps, tmuxPaneId: string | undefined, sessionId: string | undefined): Promise<string | undefined> {
  if (!tmuxPaneId || !sessionId || deps.options.schedulerDisabled) return undefined
  const pid = (await deps.getRuntimeSessionByIdAsync(sessionId))?.pid
  if (!pid || !processRunsInsidePane(pid, tmuxPaneId, deps.options.tmuxRunner, deps.options.processLister)) return undefined
  return tmuxSocketPathForPane(tmuxPaneId, deps.options.tmuxRunner) ?? undefined
}

export async function createTerminalBinding(deps: TerminalBindingsDeps, input: TerminalBindingCreateInput): Promise<TerminalBindingRecord> {
  const parsed = TerminalBindingCreateInputSchema.parse(input)
  const id = randomUUID()
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  const hasPaneCoords =
    typeof parsed.tmuxSessionName === 'string'
    && parsed.tmuxSessionName.length > 0
    && typeof parsed.tmuxPaneIndex === 'number'
  const tmuxPaneId = parsed.tmuxPaneId
    ?? (hasPaneCoords
      ? resolvePaneIdFromCoordinates(deps, {
          tmuxSessionName: parsed.tmuxSessionName as string,
          tmuxWindowIndex: parsed.tmuxWindowIndex,
          tmuxPaneIndex: parsed.tmuxPaneIndex as number
        })
      : undefined)
  // Which tmux server the pane lives on. The caller's own $TMUX socket wins when it reports one;
  // otherwise the runtime's server is recorded only when the binding's session process provably runs
  // in that pane there. A %id is local to one server, so the same id merely existing on the runtime's
  // server proves nothing (finding d8ebc372); without proof the row has no server and is unverifiable.
  const tmuxSocketPath = parsed.tmuxSocketPath ?? await provenRuntimeSocketPath(deps, tmuxPaneId, parsed.sessionId)
  const samePane = hasPaneCoords
    ? {
        tmuxPaneId,
        tmuxSocketPath,
        tmuxSessionName: parsed.tmuxSessionName as string,
        tmuxWindowIndex: parsed.tmuxWindowIndex,
        tmuxPaneIndex: parsed.tmuxPaneIndex as number
      }
    : null
  // The claimant is the pane's actual occupant, so a live holder in the same workspace is displaced
  // rather than refused (see paneReplacementRefused) — but never silently. The takeover is stamped
  // on the claimant so the roster and idle report can show whose identity it superseded.
  const recordLiveTakeoverAsync = (oldAgent: AgentInstanceRecord, newAgent: AgentInstanceRecord | null) =>
    stampLiveTakeoverAsync(deps, {
      workspaceId: parsed.workspaceId,
      claimingAgentId: parsed.agentId,
      oldAgent,
      newAgent,
      tmuxPaneId,
      tmuxSessionName: parsed.tmuxSessionName,
      tmuxWindowIndex: parsed.tmuxWindowIndex,
      tmuxPaneIndex: parsed.tmuxPaneIndex,
      now
    })

  if (adapter.engine === 'sqlite') {
    let sameAgentRebindId: string | null = null
    if (samePane) {
      const existingRows = deps.db.prepare(`
        SELECT * FROM terminal_bindings
        WHERE ${SQLITE_SAME_PANE_PREDICATE}
          AND status <> 'replaced'
        ORDER BY updated_at DESC
      `).all(...sqliteSamePaneParams(samePane)) as any[]

      for (const existing of existingRows) {
        if (existing.agent_id === parsed.agentId) {
          if (!sameAgentRebindId) {
            sameAgentRebindId = existing.id
            deps.db.prepare(`
              UPDATE terminal_bindings
              SET session_id = ?, status = 'live', pane_title = COALESCE(?, pane_title), last_heartbeat_at = ?, updated_at = ?,
                  tmux_session_name = ?, tmux_window_index = ?, tmux_pane_index = ?, tmux_pane_id = COALESCE(?, tmux_pane_id), tmux_socket_path = COALESCE(?, tmux_socket_path)
              WHERE id = ?
            `).run(parsed.sessionId ?? null, parsed.paneTitle ?? null, now, now,
              samePane.tmuxSessionName, samePane.tmuxWindowIndex ?? null, samePane.tmuxPaneIndex, tmuxPaneId ?? null, tmuxSocketPath ?? null, existing.id)
          }
          continue
        }

        const oldAgent = await deps.getAgentInstanceByIdAsync(existing.agent_id)
        const newAgent = await deps.getAgentInstanceByIdAsync(parsed.agentId)
        const sameAgent = isSameAgentRebind(oldAgent, newAgent)

        if (!sameAgent && oldAgent && paneReplacementRefused(oldAgent, parsed.workspaceId)) {
          const workspaceHint = oldAgent.workspaceId !== parsed.workspaceId
            ? ` of a different workspace '${oldAgent.workspaceId}'`
            : ''
          throw new Error(`binding rejected: pane is already bound to live agent '${oldAgent.id}'${workspaceHint}`)
        }

        if (sameAgent && !sameAgentRebindId) {
          sameAgentRebindId = existing.id
          deps.db.prepare(`
            UPDATE terminal_bindings
            SET agent_id = ?, session_id = ?, status = 'live', pane_title = COALESCE(?, pane_title), last_heartbeat_at = ?, updated_at = ?,
                tmux_session_name = ?, tmux_window_index = ?, tmux_pane_index = ?, tmux_pane_id = COALESCE(?, tmux_pane_id), tmux_socket_path = COALESCE(?, tmux_socket_path)
            WHERE id = ?
          `).run(parsed.agentId, parsed.sessionId ?? null, parsed.paneTitle ?? null, now, now,
            samePane.tmuxSessionName, samePane.tmuxWindowIndex ?? null, samePane.tmuxPaneIndex, tmuxPaneId ?? null, tmuxSocketPath ?? null, existing.id)

          deps.options.runtimeLogger?.info('memory-service', 'terminal-binding-reattached-same-agent', {
            workspaceId: parsed.workspaceId,
            agentId: parsed.agentId,
            displayName: newAgent?.displayName,
            bindingId: existing.id
          })
        } else {
          deps.db.prepare(`
            UPDATE terminal_bindings
            SET status = 'replaced', replaced_by_agent_id = ?, updated_at = ?
            WHERE id = ?
          `).run(parsed.agentId, now, existing.id)

          deps.options.runtimeLogger?.info('memory-service', 'terminal-binding-replaced', {
            workspaceId: parsed.workspaceId,
            oldAgentId: existing.agent_id,
            oldAgentLiveness: oldAgent?.livenessSignal,
            newAgentId: parsed.agentId,
            tmuxPaneId: tmuxPaneId ?? null,
            tmuxPaneIndex: parsed.tmuxPaneIndex
          })
          if (oldAgent) await recordLiveTakeoverAsync(oldAgent, newAgent)
        }
      }
    }

    if (sameAgentRebindId) {
      const row = deps.db.prepare(`
        SELECT id, workspace_id AS workspaceId, agent_id AS agentId, session_id AS sessionId,
               tmux_session_name AS tmuxSessionName, tmux_window_index AS tmuxWindowIndex,
               tmux_pane_index AS tmuxPaneIndex, tmux_pane_id AS tmuxPaneId, tmux_socket_path AS tmuxSocketPath, wezterm_window_id AS weztermWindowId,
               pane_title AS paneTitle, last_heartbeat_at AS lastHeartbeatAt,
               status, replaced_by_agent_id AS replacedByAgentId, context_usage_json AS contextUsageJson, created_at AS createdAt, updated_at AS updatedAt
        FROM terminal_bindings WHERE id = ?
      `).get(sameAgentRebindId)
      return toTerminalBindingRecord(row)
    }

    deps.db.prepare(`
      INSERT INTO terminal_bindings (
        id, workspace_id, agent_id, session_id,
        tmux_session_name, tmux_window_index, tmux_pane_index, tmux_pane_id, tmux_socket_path,
        wezterm_window_id, pane_title, last_heartbeat_at, status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)
    `).run(
      id,
      parsed.workspaceId,
      parsed.agentId,
      parsed.sessionId ?? null,
      parsed.tmuxSessionName ?? null,
      parsed.tmuxWindowIndex ?? null,
      parsed.tmuxPaneIndex ?? null,
      tmuxPaneId ?? null,
      tmuxSocketPath ?? null,
      parsed.weztermWindowId ?? null,
      parsed.paneTitle ?? null,
      now,
      now,
      now
    )
    const row = deps.db.prepare(`
      SELECT id, workspace_id AS workspaceId, agent_id AS agentId, session_id AS sessionId,
             tmux_session_name AS tmuxSessionName, tmux_window_index AS tmuxWindowIndex,
             tmux_pane_index AS tmuxPaneIndex, tmux_pane_id AS tmuxPaneId, tmux_socket_path AS tmuxSocketPath, wezterm_window_id AS weztermWindowId,
             pane_title AS paneTitle, last_heartbeat_at AS lastHeartbeatAt,
             status, replaced_by_agent_id AS replacedByAgentId, context_usage_json AS contextUsageJson, created_at AS createdAt, updated_at AS updatedAt
      FROM terminal_bindings WHERE id = ?
    `).get(id)
    return toTerminalBindingRecord(row)
  }

  const pool = adapter.requirePostgres()
  let sameAgentRebindId: string | null = null
  if (samePane) {
    const res = await pool.query(
      `
      SELECT * FROM terminal_bindings
      WHERE ${postgresSamePanePredicate(1)}
        AND status <> 'replaced'
      ORDER BY updated_at DESC
      `,
      postgresSamePaneParams(samePane)
    )
    const existingRows = res.rows

    for (const existing of existingRows) {
      if (existing.agent_id === parsed.agentId) {
        if (!sameAgentRebindId) {
          sameAgentRebindId = existing.id
          await pool.query(
            `
            UPDATE terminal_bindings
            SET session_id = $1, status = 'live', pane_title = COALESCE($2, pane_title), last_heartbeat_at = $3, updated_at = $4,
                tmux_session_name = $5, tmux_window_index = $6, tmux_pane_index = $7, tmux_pane_id = COALESCE($8, tmux_pane_id), tmux_socket_path = COALESCE($9, tmux_socket_path)
            WHERE id = $10
            `,
            [parsed.sessionId ?? null, parsed.paneTitle ?? null, now, now,
              samePane.tmuxSessionName, samePane.tmuxWindowIndex ?? null, samePane.tmuxPaneIndex, tmuxPaneId ?? null, tmuxSocketPath ?? null, existing.id]
          )
        }
        continue
      }

      const oldAgent = await deps.getAgentInstanceByIdAsync(existing.agent_id)
      const newAgent = await deps.getAgentInstanceByIdAsync(parsed.agentId)
      const sameAgent = isSameAgentRebind(oldAgent, newAgent)

      if (!sameAgent && oldAgent && paneReplacementRefused(oldAgent, parsed.workspaceId)) {
        const workspaceHint = oldAgent.workspaceId !== parsed.workspaceId
          ? ` of a different workspace '${oldAgent.workspaceId}'`
          : ''
        throw new Error(`binding rejected: pane is already bound to live agent '${oldAgent.id}'${workspaceHint}`)
      }

      if (sameAgent && !sameAgentRebindId) {
        sameAgentRebindId = existing.id
        await pool.query(
          `
            UPDATE terminal_bindings
            SET agent_id = $1, session_id = $2, status = 'live', pane_title = COALESCE($3, pane_title), last_heartbeat_at = $4, updated_at = $5,
                tmux_session_name = $6, tmux_window_index = $7, tmux_pane_index = $8, tmux_pane_id = COALESCE($9, tmux_pane_id), tmux_socket_path = COALESCE($10, tmux_socket_path)
            WHERE id = $11
          `,
          [parsed.agentId, parsed.sessionId ?? null, parsed.paneTitle ?? null, now, now,
            samePane.tmuxSessionName, samePane.tmuxWindowIndex ?? null, samePane.tmuxPaneIndex, tmuxPaneId ?? null, tmuxSocketPath ?? null, existing.id]
        )

        deps.options.runtimeLogger?.info('memory-service', 'terminal-binding-reattached-same-agent', {
          workspaceId: parsed.workspaceId,
          agentId: parsed.agentId,
          displayName: newAgent?.displayName,
          bindingId: existing.id
        })
      } else {
        await pool.query(
          `
          UPDATE terminal_bindings
          SET status = 'replaced', replaced_by_agent_id = $1, updated_at = $2
          WHERE id = $3
          `,
          [parsed.agentId, now, existing.id]
        )

        deps.options.runtimeLogger?.info('memory-service', 'terminal-binding-replaced', {
          workspaceId: parsed.workspaceId,
          oldAgentId: existing.agent_id,
          oldAgentLiveness: oldAgent?.livenessSignal,
          newAgentId: parsed.agentId,
          tmuxPaneId: tmuxPaneId ?? null,
          tmuxPaneIndex: parsed.tmuxPaneIndex
        })
        if (oldAgent) await recordLiveTakeoverAsync(oldAgent, newAgent)
      }
    }
  }

  if (sameAgentRebindId) {
    const result = await pool.query(
      `
      SELECT id, workspace_id AS "workspaceId", agent_id AS "agentId", session_id AS "sessionId",
             tmux_session_name AS "tmuxSessionName", tmux_window_index AS "tmuxWindowIndex",
             tmux_pane_index AS "tmuxPaneIndex", tmux_pane_id AS "tmuxPaneId", tmux_socket_path AS "tmuxSocketPath", wezterm_window_id AS "weztermWindowId",
             pane_title AS "paneTitle", last_heartbeat_at AS "lastHeartbeatAt",
             status, replaced_by_agent_id AS "replacedByAgentId", context_usage_json AS "contextUsageJson", created_at AS "createdAt", updated_at AS "updatedAt"
      FROM terminal_bindings WHERE id = $1
      `,
      [sameAgentRebindId]
    )
    return toTerminalBindingRecord(result.rows[0])
  }

  await pool.query(
    `
    INSERT INTO terminal_bindings (
      id, workspace_id, agent_id, session_id,
      tmux_session_name, tmux_window_index, tmux_pane_index, tmux_pane_id, tmux_socket_path,
      wezterm_window_id, pane_title, last_heartbeat_at, status,
      created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'live', $13, $14)
    `,
    [
      id,
      parsed.workspaceId,
      parsed.agentId,
      parsed.sessionId ?? null,
      parsed.tmuxSessionName ?? null,
      parsed.tmuxWindowIndex ?? null,
      parsed.tmuxPaneIndex ?? null,
      tmuxPaneId ?? null,
      tmuxSocketPath ?? null,
      parsed.weztermWindowId ?? null,
      parsed.paneTitle ?? null,
      now,
      now,
      now
    ]
  )
  const result = await pool.query(
    `
    SELECT id, workspace_id AS "workspaceId", agent_id AS "agentId", session_id AS "sessionId",
           tmux_session_name AS "tmuxSessionName", tmux_window_index AS "tmuxWindowIndex",
           tmux_pane_index AS "tmuxPaneIndex", tmux_pane_id AS "tmuxPaneId", tmux_socket_path AS "tmuxSocketPath", wezterm_window_id AS "weztermWindowId",
           pane_title AS "paneTitle", last_heartbeat_at AS "lastHeartbeatAt",
           status, replaced_by_agent_id AS "replacedByAgentId", context_usage_json AS "contextUsageJson", created_at AS "createdAt", updated_at AS "updatedAt"
    FROM terminal_bindings WHERE id = $1
    `,
    [id]
  )
  return toTerminalBindingRecord(result.rows[0])
}

export async function updateTerminalBindingPaneTitle(deps: TerminalBindingsDeps, agentId: string, workspaceId: string, paneTitle: string): Promise<void> {
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    deps.db.prepare(`
      UPDATE terminal_bindings
      SET pane_title = ?, updated_at = ?
      WHERE agent_id = ? AND workspace_id = ?
    `).run(paneTitle, now, agentId, workspaceId)
    return
  }
  const pool = adapter.requirePostgres()
  await pool.query(
    `
    UPDATE terminal_bindings
    SET pane_title = $1, updated_at = $2
    WHERE agent_id = $3 AND workspace_id = $4
    `,
    [paneTitle, now, agentId, workspaceId]
  )
}

// The stored pane title is only rewritten by a successful tmux sync, so a rename left every
// binding of the renamed agent naming its old label until the next sync — and forever when the
// sync cannot reach the pane (out-of-scope tmux session, foreign pane owner, no tmux at all).
// A rename therefore refreshes the stored titles directly.
export function relabelTerminalBindingPaneTitlesSqlite(
  deps: TerminalBindingsDeps,
  agentId: string,
  workspaceId: string,
  displayName: string
): void {
  const rows = deps.db.prepare(`
    SELECT id, pane_title AS paneTitle FROM terminal_bindings
    WHERE agent_id = ? AND workspace_id = ?
  `).all(agentId, workspaceId) as Array<{ id: string; paneTitle: string | null }>
  const now = new Date().toISOString()
  for (const row of rows) {
    const next = relabelPaneTitle(row.paneTitle, displayName)
    if (!next) continue
    deps.db.prepare(`
      UPDATE terminal_bindings SET pane_title = ?, updated_at = ? WHERE id = ?
    `).run(next, now, row.id)
  }
}

export async function relabelTerminalBindingPaneTitlesAsync(
  deps: TerminalBindingsDeps,
  agentId: string,
  workspaceId: string,
  displayName: string
): Promise<void> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    relabelTerminalBindingPaneTitlesSqlite(deps, agentId, workspaceId, displayName)
    return
  }
  const pool = adapter.requirePostgres()
  const result = await pool.query(
    `SELECT id, pane_title AS "paneTitle" FROM terminal_bindings WHERE agent_id = $1 AND workspace_id = $2`,
    [agentId, workspaceId]
  )
  const now = new Date().toISOString()
  for (const row of result.rows as Array<{ id: string; paneTitle: string | null }>) {
    const next = relabelPaneTitle(row.paneTitle, displayName)
    if (!next) continue
    await pool.query(
      `UPDATE terminal_bindings SET pane_title = $1, updated_at = $2 WHERE id = $3`,
      [next, now, row.id]
    )
  }
}

export function refreshTerminalBindingHeartbeat(deps: TerminalBindingsDeps, agentId: string, workspaceId: string): void {
  const now = new Date().toISOString()
  deps.db.prepare(`
    UPDATE terminal_bindings
    SET last_heartbeat_at = ?, updated_at = ?,
        status = CASE WHEN status = 'stale' THEN 'live' ELSE status END
    WHERE agent_id = ? AND workspace_id = ? AND status <> 'replaced'
  `).run(now, now, agentId, workspaceId)
}

export async function refreshTerminalBindingHeartbeatAsync(deps: TerminalBindingsDeps, agentId: string, workspaceId: string): Promise<void> {
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    refreshTerminalBindingHeartbeat(deps, agentId, workspaceId)
    return
  }
  const pool = adapter.requirePostgres()
  await pool.query(
    `
    UPDATE terminal_bindings
    SET last_heartbeat_at = $1, updated_at = $2,
        status = CASE WHEN status = 'stale' THEN 'live' ELSE status END
    WHERE agent_id = $3 AND workspace_id = $4 AND status <> 'replaced'
    `,
    [now, now, agentId, workspaceId]
  )
}

// Renew only age-derived staleness. A lifecycle transition or concurrent change defeats the
// write instead of transferring previously verified evidence to a different binding generation.
export async function refreshProvenReviewerBindingAsync(
  deps: TerminalBindingsDeps, binding: TerminalBindingRecord, session: RuntimeSessionRecord
): Promise<TerminalBindingRecord | null> {
  const now = new Date().toISOString()
  const adapter = deps.getAdapter()
  const sql = `
    UPDATE terminal_bindings
    SET last_heartbeat_at = $1, updated_at = $1
    WHERE id = $2 AND workspace_id = $3 AND agent_id = $4 AND session_id = $5
      AND tmux_pane_id = $6 AND last_heartbeat_at = $7 AND updated_at = $8
      AND status = 'live' AND replaced_by_agent_id IS NULL
      AND EXISTS (
        SELECT 1 FROM sessions s
        JOIN agent_instances a ON a.id = s.agent_id AND a.session_id = s.id AND a.workspace_id = s.workspace_id
        WHERE s.id = $5 AND s.agent_id = $4 AND s.workspace_id = $3 AND s.status = 'active'
          AND s.pid = $9 AND s.process_start_time = $10 AND s.updated_at = $11
          AND a.status IN ('active', 'idle') AND (a.expires_at IS NULL OR a.expires_at > $1)
      )
      AND NOT EXISTS (
        SELECT 1 FROM terminal_bindings peer
        WHERE peer.id <> $2 AND peer.status <> 'replaced' AND peer.tmux_pane_id = $6
          AND (peer.tmux_socket_path IS NULL OR $12 = '' OR peer.tmux_socket_path = $12)
      )
  `
  const params = [now, binding.id, binding.workspaceId, binding.agentId, binding.sessionId, binding.tmuxPaneId,
    binding.lastHeartbeatAt, binding.updatedAt, session.pid, session.processStartTime, session.updatedAt, binding.tmuxSocketPath ?? '']
  const changes = adapter.engine === 'sqlite'
    ? adapter.requireSqlite().prepare(sql.replace(/\$(\d+)/g, (_, index) => '@p' + index))
      .run(Object.fromEntries(params.map((value, index) => ['p' + (index + 1), value ?? null]))).changes
    : (await adapter.requirePostgres().query(sql, params)).rowCount
  if (changes !== 1) return null
  return (await listTerminalBindings(deps, binding.workspaceId)).find(current =>
    current.id === binding.id && current.agentId === binding.agentId && current.sessionId === binding.sessionId &&
    current.tmuxPaneId === binding.tmuxPaneId && current.status === 'live' && !current.replacedByAgentId &&
    current.tmuxSessionName === binding.tmuxSessionName && current.tmuxWindowIndex === binding.tmuxWindowIndex &&
    current.tmuxPaneIndex === binding.tmuxPaneIndex && current.tmuxSocketPath === binding.tmuxSocketPath) ?? null
}

export async function getTerminalBinding(deps: TerminalBindingsDeps, agentId: string, workspaceId: string): Promise<TerminalBindingRecord | null> {
  const adapter = deps.getAdapter()
  let row: any = null
  if (adapter.engine === 'sqlite') {
    row = deps.db.prepare(`
      SELECT id, workspace_id AS workspaceId, agent_id AS agentId, session_id AS sessionId,
             tmux_session_name AS tmuxSessionName, tmux_window_index AS tmuxWindowIndex,
             tmux_pane_index AS tmuxPaneIndex, tmux_pane_id AS tmuxPaneId, tmux_socket_path AS tmuxSocketPath, wezterm_window_id AS weztermWindowId,
             pane_title AS paneTitle, last_heartbeat_at AS lastHeartbeatAt,
             status, replaced_by_agent_id AS replacedByAgentId, context_usage_json AS contextUsageJson, created_at AS createdAt, updated_at AS updatedAt
      FROM terminal_bindings WHERE agent_id = ? AND workspace_id = ? AND status <> 'replaced'
      ORDER BY last_heartbeat_at DESC, updated_at DESC LIMIT 1
    `).get(agentId, workspaceId)
  } else {
    const pool = adapter.requirePostgres()
    const result = await pool.query(
      `
      SELECT id, workspace_id AS "workspaceId", agent_id AS "agentId", session_id AS "sessionId",
             tmux_session_name AS "tmuxSessionName", tmux_window_index AS "tmuxWindowIndex",
             tmux_pane_index AS "tmuxPaneIndex", tmux_pane_id AS "tmuxPaneId", tmux_socket_path AS "tmuxSocketPath", wezterm_window_id AS "weztermWindowId",
             pane_title AS "paneTitle", last_heartbeat_at AS "lastHeartbeatAt",
             status, replaced_by_agent_id AS "replacedByAgentId", context_usage_json AS "contextUsageJson", created_at AS "createdAt", updated_at AS "updatedAt"
      FROM terminal_bindings WHERE agent_id = $1 AND workspace_id = $2 AND status <> 'replaced'
      ORDER BY last_heartbeat_at DESC, updated_at DESC LIMIT 1
      `,
      [agentId, workspaceId]
    )
    row = result.rows[0]
  }

  if (row) {
    return toTerminalBindingRecord(row)
  }

  // Dynamic Fallback / Repair Semantics:
  // If not found by direct agentId, check if another binding exists in this workspace
  // for the same operator-facing display name, and repair it.
  const agent = await deps.getAgentInstanceByIdAsync(agentId)
  if (agent && (agent.status === 'active' || agent.status === 'idle')) {
    const now = new Date().toISOString()
    if (adapter.engine === 'sqlite') {
      const candidates = deps.db.prepare(`
        SELECT tb.* FROM terminal_bindings tb
        JOIN agent_instances ai ON ai.id = tb.agent_id
        WHERE tb.workspace_id = ?
          AND tb.status <> 'replaced'
          AND (ai.display_name = ? OR ai.display_name = ? OR ai.display_name = ?)
      `).all(workspaceId, agent.displayName, agent.logicalName, agent.operatorLabel) as any[]

      if (candidates.length > 1) {
        deps.options.runtimeLogger?.warn('memory-service', 'terminal-binding-ambiguity-detected', {
          workspaceId,
          agentId,
          displayName: agent.displayName,
          candidateCount: candidates.length
        })
        const ambiguousRecord: TerminalBindingRecord = {
          id: 'ambiguous',
          workspaceId,
          agentId,
          status: 'live',
          createdAt: now,
          updatedAt: now
        }
        ;(ambiguousRecord as any).isAmbiguous = true
        return ambiguousRecord
      }

      const fallbackRow = candidates[0]
      if (fallbackRow && await bindingRepairBlockedByLiveHolderAsync(deps, fallbackRow, agentId, workspaceId)) {
        return null
      }
      if (fallbackRow) {
        deps.db.prepare(`
          UPDATE terminal_bindings
          SET agent_id = ?, session_id = ?, status = 'live', last_heartbeat_at = ?, updated_at = ?
          WHERE id = ?
        `).run(agentId, agent.sessionId ?? null, now, now, fallbackRow.id)

        row = deps.db.prepare(`
          SELECT id, workspace_id AS workspaceId, agent_id AS agentId, session_id AS sessionId,
                 tmux_session_name AS tmuxSessionName, tmux_window_index AS tmuxWindowIndex,
                 tmux_pane_index AS tmuxPaneIndex, tmux_pane_id AS tmuxPaneId, tmux_socket_path AS tmuxSocketPath, wezterm_window_id AS weztermWindowId,
                 pane_title AS paneTitle, last_heartbeat_at AS lastHeartbeatAt,
                 status, replaced_by_agent_id AS replacedByAgentId, context_usage_json AS contextUsageJson, created_at AS createdAt, updated_at AS updatedAt
          FROM terminal_bindings WHERE id = ?
        `).get(fallbackRow.id)
      }
    } else {
      const pool = adapter.requirePostgres()
      const res = await pool.query(`
        SELECT tb.* FROM terminal_bindings tb
        JOIN agent_instances ai ON ai.id = tb.agent_id
        WHERE tb.workspace_id = $1
          AND tb.status <> 'replaced'
          AND (ai.display_name = $2 OR ai.display_name = $3 OR ai.display_name = $4)
      `, [workspaceId, agent.displayName, agent.logicalName, agent.operatorLabel])
      const candidates = res.rows

      if (candidates.length > 1) {
        deps.options.runtimeLogger?.warn('memory-service', 'terminal-binding-ambiguity-detected', {
          workspaceId,
          agentId,
          displayName: agent.displayName,
          candidateCount: candidates.length
        })
        const ambiguousRecord: TerminalBindingRecord = {
          id: 'ambiguous',
          workspaceId,
          agentId,
          status: 'live',
          createdAt: now,
          updatedAt: now
        }
        ;(ambiguousRecord as any).isAmbiguous = true
        return ambiguousRecord
      }

      const fallbackRow = candidates[0]
      if (fallbackRow && await bindingRepairBlockedByLiveHolderAsync(deps, fallbackRow, agentId, workspaceId)) {
        return null
      }
      if (fallbackRow) {
        await pool.query(`
          UPDATE terminal_bindings
          SET agent_id = $1, session_id = $2, status = 'live', last_heartbeat_at = $3, updated_at = $4
          WHERE id = $5
          `,
          [agentId, agent.sessionId ?? null, now, now, fallbackRow.id]
        )

        const refetch = await pool.query(`
          SELECT id, workspace_id AS "workspaceId", agent_id AS "agentId", session_id AS "sessionId",
                 tmux_session_name AS "tmuxSessionName", tmux_window_index AS "tmuxWindowIndex",
                 tmux_pane_index AS "tmuxPaneIndex", tmux_pane_id AS "tmuxPaneId", tmux_socket_path AS "tmuxSocketPath", wezterm_window_id AS "weztermWindowId",
                 pane_title AS "paneTitle", last_heartbeat_at AS "lastHeartbeatAt",
                 status, replaced_by_agent_id AS "replacedByAgentId", context_usage_json AS "contextUsageJson", created_at AS "createdAt", updated_at AS "updatedAt"
          FROM terminal_bindings WHERE id = $1
          `,
          [fallbackRow.id]
        )
        row = refetch.rows[0]
      }
    }

    if (row) {
      deps.options.runtimeLogger?.info('memory-service', 'terminal-binding-repaired-fallback', {
        workspaceId,
        agentId,
        displayName: agent.displayName,
        bindingId: row.id
      })
      return toTerminalBindingRecord(row)
    }
  }

  return null
}

export async function bindingRepairBlockedByLiveHolderAsync(
deps: TerminalBindingsDeps,
row: { agent_id?: unknown; agentId?: unknown },
targetAgentId: string,
workspaceId: string
): Promise<boolean> {
  const holderId = readStringValue(row.agent_id ?? row.agentId)
  if (!holderId || holderId === targetAgentId) return false
  const holder = await deps.getAgentInstanceByIdAsync(holderId)
  if (!holder || (holder.status !== 'active' && holder.status !== 'idle')) return false
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const holderIsFresh = Boolean(holder.lastHeartbeatAt && Date.now() - Date.parse(holder.lastHeartbeatAt) <= ttlMs)
  if (!holderIsFresh) return false
  deps.options.runtimeLogger?.warn('memory-service', 'terminal-binding-repair-blocked-live-holder', {
    workspaceId,
    targetAgentId,
    holderAgentId: holderId
  })
  return true
}

export function listTerminalBindingsSync(deps: TerminalBindingsDeps, workspaceId: string): TerminalBindingRecord[] {
  if (deps.getAdapter().engine !== 'sqlite') {
    throw new Error('listTerminalBindingsSync called on Postgres engine. Use listTerminalBindings instead.')
  }
  const rows = deps.db.prepare(`
    SELECT id, workspace_id AS workspaceId, agent_id AS agentId, session_id AS sessionId,
           tmux_session_name AS tmuxSessionName, tmux_window_index AS tmuxWindowIndex,
           tmux_pane_index AS tmuxPaneIndex, tmux_pane_id AS tmuxPaneId, tmux_socket_path AS tmuxSocketPath, wezterm_window_id AS weztermWindowId,
           pane_title AS paneTitle, last_heartbeat_at AS lastHeartbeatAt,
           status, replaced_by_agent_id AS replacedByAgentId, context_usage_json AS contextUsageJson, created_at AS createdAt, updated_at AS updatedAt
    FROM terminal_bindings WHERE workspace_id = ?
    ORDER BY created_at ASC
  `).all(workspaceId) as any[]
  return rows.map(toTerminalBindingRecord)
}

export async function listTerminalBindings(deps: TerminalBindingsDeps, workspaceId: string): Promise<TerminalBindingRecord[]> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    return listTerminalBindingsSync(deps, workspaceId)
  }
  const pool = adapter.requirePostgres()
  const result = await pool.query(
    `
    SELECT id, workspace_id AS "workspaceId", agent_id AS "agentId", session_id AS "sessionId",
           tmux_session_name AS "tmuxSessionName", tmux_window_index AS "tmuxWindowIndex",
           tmux_pane_index AS "tmuxPaneIndex", tmux_pane_id AS "tmuxPaneId", tmux_socket_path AS "tmuxSocketPath", wezterm_window_id AS "weztermWindowId",
           pane_title AS "paneTitle", last_heartbeat_at AS "lastHeartbeatAt",
           status, replaced_by_agent_id AS "replacedByAgentId", context_usage_json AS "contextUsageJson", created_at AS "createdAt", updated_at AS "updatedAt"
    FROM terminal_bindings WHERE workspace_id = $1
    ORDER BY created_at ASC
    `,
    [workspaceId]
  )
  return result.rows.map(toTerminalBindingRecord)
}

export async function createTerminalTranscriptAuditAsync(deps: TerminalBindingsDeps, input: TerminalTranscriptAuditInput): Promise<TerminalTranscriptAuditResult> {
  const workspaceId = input.workspaceId.trim()
  if (!workspaceId) throw new Error('workspaceId is required')
  const [bindings, activeAgents, capabilities] = await Promise.all([
    listTerminalBindings(deps, workspaceId),
    deps.listActiveAgentInstancesAsync(workspaceId, { includeHistoricalRoster: true }),
    deps.listCapabilityMatrixAsync()
  ])
  const agentsById = new Map(activeAgents.map((agent) => [agent.id, agent]))
  const transcriptBindings: TranscriptBindingInput[] = bindings.map((binding) => {
    const agent = agentsById.get(binding.agentId)
    return {
      agentId: binding.agentId,
      sessionId: binding.sessionId,
      displayName: agent?.displayName || binding.agentId,
      family: agent?.family,
      roles: agent?.roles || [],
      status: binding.status,
      tmuxSessionName: binding.tmuxSessionName,
      tmuxWindowIndex: binding.tmuxWindowIndex,
      tmuxPaneIndex: binding.tmuxPaneIndex,
      paneTitle: binding.paneTitle,
      lastHeartbeatAt: binding.lastHeartbeatAt
    }
  })
  const snapshot = collectTerminalTranscriptAuditSnapshot(
    transcriptBindings,
    {
      workspaceId,
      lookbackMinutes: input.lookbackMinutes,
      maxPanes: input.maxPanes,
      maxLinesPerPane: input.maxLinesPerPane,
      maxBytesPerPane: input.maxBytesPerPane,
      targetAgentId: input.targetAgentId,
      targetSessionId: input.targetSessionId
    },
    deps.options.tmuxRunner
  )
  const supportReportMarkdown = renderTerminalTranscriptSupportReport(snapshot)
  if (input.createTask === false) {
    return { snapshot, supportReportMarkdown }
  }

  const subjectAgentIds = new Set(snapshot.excerpts.map((excerpt) => excerpt.agentId))
  const analyzer = selectTerminalAuditAnalyzer(deps, activeAgents, capabilities, subjectAgentIds)
  const targetLabel = input.targetAgentId
    ? `selected agent ${input.targetAgentId}`
    : input.targetSessionId
      ? `selected session ${input.targetSessionId}`
      : 'workspace'
  const capturedCount = snapshot.excerpts.filter((excerpt) => excerpt.captureStatus === 'captured').length
  const task = await deps.createTaskAsync({
    listId: `${deps.options.namespace}::workspace-${workspaceId}`,
    title: `Analyze recent terminal activity for ${targetLabel}`,
    description: [
      `Operator-triggered terminal transcript audit for ${targetLabel}.`,
      '',
      `Captured ${capturedCount}/${snapshot.excerpts.length} bounded/redacted tmux excerpt(s) with a ${snapshot.lookbackMinutes} minute requested lookback.`,
      'Use the redacted excerpts only as advisory evidence. MCP task, review, QA, channel, and session state remains the source of truth.',
      '',
      'Expected output: create structured review findings for stuck/no progress, excessive noise, permission-flow defects, wrong role behavior, stale identity, inefficient dispatch, test/build failures, unclear operator feedback, or suspected tooling outage. Route any concrete implementation work through normal Codorq tasks.'
    ].join('\n'),
    status: 'ready',
    priority: 1,
    complexity: 4,
    ownerAgent: 'codex',
    actorAgentId: input.actorAgentId,
    metadata: {
      workspaceId,
      kind: 'terminal_transcript_analysis',
      requiredRoles: ['dev'],
      assignedAgentId: analyzer?.id,
      acceptanceCriteria: [
        'Review the bounded/redacted transcript excerpts together with MCP workspace/task/session state.',
        'Record structured findings for workflow inefficiency, stuck panes, terminal/control-plane defects, or suspected tooling outages.',
        'Do not treat terminal transcript text as durable task truth; verify concrete outcomes through MCP state before routing follow-up work.',
        'Preserve privacy: do not expand the transcript capture or request raw full terminal history without explicit operator opt-in.'
      ],
      testPlan: [
        'Inspect the redacted excerpts and omitted-content notes.',
        'Compare observations against workspace_my_work, task graph, findings, QA results, session state, and channel attention.',
        'Create structured review findings or a no-issue pass finding with evidence.'
      ],
      terminalTranscriptAudit: {
        snapshot,
        supportReportMarkdown,
        selectedAnalyzerAgentId: analyzer?.id,
        selectedAnalyzerDisplayName: analyzer?.displayName,
        subjectAgentIds: Array.from(subjectAgentIds),
        routingPolicy: 'Prefer live dev-capable agents at complexity tier >= 4; avoid assigning to a subject agent when another capable agent is available. Leave unassigned when no sufficiently capable live dev agent exists.'
      }
    }
  })
  return { snapshot, supportReportMarkdown, task, selectedAnalyzerAgentId: analyzer?.id }
}

export function selectTerminalAuditAnalyzer(
deps: TerminalBindingsDeps,
agents: AgentInstanceRecord[],
capabilities: AgentCapabilityRow[],
subjectAgentIds: Set<string>
): AgentInstanceRecord | undefined {
  const tiers = capabilityTierMapFrom(capabilities)
  const requiredRoles: AgentRole[] = ['dev']
  const candidates = agents
    .filter((agent) => agent.status === 'active')
    .filter((agent) => agent.isLive)
    .filter((agent) => agentSatisfiesRequiredRoles(agent.roles, requiredRoles))
    .map((agent) => ({
      agent,
      tier: resolveAgentTierFromMap(agent, tiers),
      isSubject: subjectAgentIds.has(agent.id)
    }))
    .sort((left, right) => {
      if (left.isSubject !== right.isSubject) return left.isSubject ? 1 : -1
      if (right.tier !== left.tier) return right.tier - left.tier
      return left.agent.displayName.localeCompare(right.agent.displayName)
    })
  return candidates.find((candidate) => !candidate.isSubject && candidate.tier >= 4)?.agent ||
    candidates.find((candidate) => candidate.tier >= 4)?.agent
}

export async function deleteTerminalBinding(deps: TerminalBindingsDeps, id: string): Promise<void> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    deps.db.prepare('DELETE FROM terminal_bindings WHERE id = ?').run(id)
    return
  }
  const pool = adapter.requirePostgres()
  await pool.query('DELETE FROM terminal_bindings WHERE id = $1', [id])
}

export function releaseAgentTerminalBindingsSqlite(deps: TerminalBindingsDeps, agent: AgentInstanceRecord, now: string, replacedByAgentId?: string, closedAt?: string): void {
  const bindings = deps.db.prepare(`
    SELECT id, tmux_session_name AS tmuxSessionName, tmux_window_index AS tmuxWindowIndex,
           tmux_pane_index AS tmuxPaneIndex, tmux_pane_id AS tmuxPaneId, status
    FROM terminal_bindings
    WHERE workspace_id = ? AND agent_id = ? AND status <> 'replaced'
      ${closedAt ? "AND EXISTS (SELECT 1 FROM agent_instances WHERE id = terminal_bindings.agent_id AND status = 'expired' AND updated_at = ?)" : ''}
  `).all(agent.workspaceId, agent.id, ...(closedAt ? [closedAt] : [])) as Array<{
    id: string
    tmuxSessionName?: string | null
    tmuxWindowIndex?: number | null
    tmuxPaneIndex?: number | null
    status?: string | null
  }>
  for (const binding of bindings) {
    if (
      binding.status === 'live' &&
      binding.tmuxSessionName &&
      typeof binding.tmuxPaneIndex === 'number'
    ) {
      repaintReleasedPaneTitle(deps, binding.tmuxSessionName, binding.tmuxWindowIndex ?? undefined, binding.tmuxPaneIndex)
    }
  }
  deps.db.prepare(`
    UPDATE terminal_bindings
    SET status = 'replaced', replaced_by_agent_id = ?, session_id = NULL, updated_at = ?
    WHERE workspace_id = ? AND agent_id = ? AND status <> 'replaced'
      ${closedAt ? "AND EXISTS (SELECT 1 FROM agent_instances WHERE id = terminal_bindings.agent_id AND status = 'expired' AND updated_at = ?)" : ''}
  `).run(replacedByAgentId ?? null, now, agent.workspaceId, agent.id, ...(closedAt ? [closedAt] : []))
}

export async function releaseAgentTerminalBindingsPostgres(deps: TerminalBindingsDeps, agent: AgentInstanceRecord, now: string, replacedByAgentId?: string, closedAt?: string): Promise<void> {
  const pool = deps.getAdapter().requirePostgres()
  const result = await pool.query<{
    id: string
    tmuxSessionName?: string | null
    tmuxWindowIndex?: number | null
    tmuxPaneIndex?: number | null
    status?: string | null
  }>(
    `
    SELECT id, tmux_session_name AS "tmuxSessionName", tmux_window_index AS "tmuxWindowIndex",
           tmux_pane_index AS "tmuxPaneIndex", tmux_pane_id AS "tmuxPaneId", status
    FROM terminal_bindings
    WHERE workspace_id = $1 AND agent_id = $2 AND status <> 'replaced'
      ${closedAt ? "AND EXISTS (SELECT 1 FROM agent_instances WHERE id = terminal_bindings.agent_id AND status = 'expired' AND updated_at = $3)" : ''}
    `,
    [agent.workspaceId, agent.id, ...(closedAt ? [closedAt] : [])]
  )
  for (const binding of result.rows) {
    if (
      binding.status === 'live' &&
      binding.tmuxSessionName &&
      typeof binding.tmuxPaneIndex === 'number'
    ) {
      repaintReleasedPaneTitle(deps, binding.tmuxSessionName, binding.tmuxWindowIndex ?? undefined, binding.tmuxPaneIndex)
    }
  }
  await pool.query(
    `
    UPDATE terminal_bindings
    SET status = 'replaced', replaced_by_agent_id = $1, session_id = NULL, updated_at = $2
    WHERE workspace_id = $3 AND agent_id = $4 AND status <> 'replaced'
      ${closedAt ? "AND EXISTS (SELECT 1 FROM agent_instances WHERE id = terminal_bindings.agent_id AND status = 'expired' AND updated_at = $5)" : ''}
    `,
    [replacedByAgentId ?? null, now, agent.workspaceId, agent.id, ...(closedAt ? [closedAt] : [])]
  )
}

/**
 * Degrade the title of a live-bound pane whose CLI has exited to the explicit
 * unbound marker, so a lead reading pane titles is not told an agent exists on a
 * bare shell (finding a50d34d3 / task 857d99a3 AC6; panes %600 and %621 were the
 * live reproduction). Deliberately conservative: a pane running a plain shell is
 * only repainted when the advertised agent is genuinely gone (row no longer
 * active) or demonstrably elsewhere (a fresher live binding on another pane).
 * A live agent's only pane is never repainted, because pane_current_command can
 * flip to a shell transiently while the agent runs a subprocess.
 */
export async function degradeStaleShellPaneTitlesAsync(deps: TerminalBindingsDeps, workspaceId: string): Promise<number> {
  // Bindings first: reading tmux at all is unnecessary when nothing is live-bound,
  // and stray tmux reads from a background sweep are what tests rightly count.
  const bindings = (await listTerminalBindings(deps, workspaceId)).filter(
    (binding) => binding.status === 'live' && binding.tmuxSessionName && typeof binding.tmuxPaneIndex === 'number'
  )
  if (bindings.length === 0) return 0

  let panes: TmuxPaneSnapshot[]
  try {
    panes = listAllPaneSnapshots(deps.options.tmuxRunner)
  } catch {
    return 0
  }
  if (panes.length === 0) return 0

  const UNBOUND_TITLE = '[free] run c'
  let degraded = 0
  for (const binding of bindings) {
    const pane = panes.find((candidate) =>
      candidate.sessionName === binding.tmuxSessionName &&
      (binding.tmuxWindowIndex === undefined || candidate.windowIndex === binding.tmuxWindowIndex) &&
      candidate.paneIndex === binding.tmuxPaneIndex
    )
    if (!pane?.currentCommand || !SHELL_PANE_COMMANDS.has(pane.currentCommand)) continue
    if (pane.paneTitle === UNBOUND_TITLE) continue

    let agentGone = true
    if (binding.agentId) {
      const agent = await deps.getAgentInstanceByIdAsync(binding.agentId)
      agentGone = !agent || agent.status !== 'active'
      if (!agentGone) {
        const thisHeartbeat = binding.lastHeartbeatAt ? Date.parse(binding.lastHeartbeatAt) : 0
        const fresherElsewhere = bindings.some((other) =>
          other.id !== binding.id &&
          other.agentId === binding.agentId &&
          buildPaneCoordinateTarget(other.tmuxSessionName!, other.tmuxWindowIndex, other.tmuxPaneIndex!) !==
            buildPaneCoordinateTarget(binding.tmuxSessionName!, binding.tmuxWindowIndex, binding.tmuxPaneIndex!) &&
          (other.lastHeartbeatAt ? Date.parse(other.lastHeartbeatAt) : 0) > thisHeartbeat
        )
        if (!fresherElsewhere) continue
      }
    }

    repaintReleasedPaneTitle(deps, binding.tmuxSessionName!, binding.tmuxWindowIndex ?? undefined, binding.tmuxPaneIndex!)
    deps.options.runtimeLogger?.info('memory-service', 'stale-shell-pane-title-degraded', {
      workspaceId,
      agentId: binding.agentId,
      bindingId: binding.id,
      paneId: pane.paneId,
      previousTitle: pane.paneTitle
    })
    degraded++
  }
  return degraded
}

export function repaintReleasedPaneTitle(deps: TerminalBindingsDeps, tmuxSessionName: string, tmuxWindowIndex: number | undefined, tmuxPaneIndex: number): void {
  try {
    setPaneTitleById(
      buildPaneCoordinateTarget(tmuxSessionName, tmuxWindowIndex, tmuxPaneIndex),
      '[free] run c',
      deps.options.tmuxRunner
    )
  } catch {
    // Best effort only: unregister must never fail because tmux is gone.
  }
}

export async function rehydrateRuntimeSessionsFromTerminalBindingsAsync(deps: TerminalBindingsDeps, workspaceId: string): Promise<number> {
  const bindings = await listTerminalBindings(deps, workspaceId)
  const freshThresholdMs = 3 * 60 * 1000
  const now = Date.now()
  let recovered = 0
  const adapter = deps.getAdapter()

  for (const binding of bindings) {
    if (!binding.agentId) continue
    const heartbeat = binding.lastHeartbeatAt ? new Date(binding.lastHeartbeatAt).getTime() : 0
    if (now - heartbeat > freshThresholdMs) continue

    const agent = await deps.getAgentInstanceByIdAsync(binding.agentId)
    if (!agent || agent.status !== 'active' || !agent.sessionId) continue
    // This copies agent.sessionId straight into terminal_bindings.session_id below, so a pane
    // coordinate that reached the agent row (unvalidated caller input) would be laundered into
    // the binding column and look authoritative. Refuse to propagate it (task 07dd15d8 AC1).
    if (isPaneCoordinateShapedSessionId(agent.sessionId)) continue

    const session = await deps.getRuntimeSessionByIdAsync(agent.sessionId)
    if (session?.status === 'active') continue

    await deps.startRuntimeSessionAsync({ workspaceId, agentId: binding.agentId, sessionId: agent.sessionId })

    const updatedAt = new Date().toISOString()
    if (adapter.engine === 'sqlite') {
      deps.db.prepare('UPDATE terminal_bindings SET session_id = ?, updated_at = ? WHERE id = ?')
        .run(agent.sessionId, updatedAt, binding.id)
    } else {
      const pool = adapter.requirePostgres()
      await pool.query('UPDATE terminal_bindings SET session_id = $1, updated_at = $2 WHERE id = $3',
        [agent.sessionId, updatedAt, binding.id])
    }

    recovered++
  }
  return recovered
}

async function resolvePaneCoordinateTargetAsync(deps: TerminalBindingsDeps, paneId: string): Promise<string | null> {
  const pane = await resolveTmuxPaneByIdAsync(deps, paneId)
  if (!pane) return null
  return buildPaneCoordinateTarget(pane.tmuxSessionName, pane.tmuxWindowIndex, pane.tmuxPaneIndex)
}

export async function resolveAgentForPaneEvidenceAsync(deps: TerminalBindingsDeps, input: unknown): Promise<PaneAgentResolution> {
  const parsed = z.object({
    workspaceId: z.string().min(1).optional(),
    family: z.string().min(1).optional(),
    tmuxPane: z.string().min(1).optional(),
    tmuxSessionName: z.string().min(1).optional(),
    tmuxWindowIndex: z.number().int().nonnegative().optional(),
    tmuxPaneIndex: z.number().int().nonnegative().optional()
  }).parse(input)
  const workspaceId = parsed.workspaceId
  const paneId = normalizePaneEvidenceText(parsed.tmuxPane)
  const coordinateTarget = parsed.tmuxSessionName && typeof parsed.tmuxPaneIndex === 'number'
    ? buildPaneCoordinateTarget(parsed.tmuxSessionName, parsed.tmuxWindowIndex, parsed.tmuxPaneIndex)
    : null
  if (!paneId && !coordinateTarget) {
    return { ok: false, workspaceId: workspaceId || '', reason: 'missing_pane_evidence' }
  }

  const workspaceIds = workspaceId
    ? [workspaceId]
    : (await deps.listWorkspacesAsync({ includeArchived: false })).map((workspace) => workspace.id)
  const agentsByWorkspace = await Promise.all(workspaceIds.map(async (id) =>
    (await deps.listActiveAgentInstancesAsync(id, { includeHistoricalRoster: true }))
      .filter((agent) =>
        (agent.status === 'active' || agent.status === 'idle') &&
        (!parsed.family || agent.family === parsed.family)
      )
  ))
  const agents = agentsByWorkspace.flat()
  const agentById = new Map(agents.map((agent) => [agent.id, agent]))
  const candidates = new Map<string, { agent: AgentInstanceRecord; sessionId?: string; evidence: Set<string> }>()
  const addCandidate = (agentId: string, sessionId: string | undefined, evidence: string) => {
    const agent = agentById.get(agentId)
    if (!agent) return
    const existing = candidates.get(agentId) || { agent, sessionId, evidence: new Set<string>() }
    if (!existing.sessionId && sessionId) existing.sessionId = sessionId
    existing.evidence.add(evidence)
    candidates.set(agentId, existing)
  }

  const heartbeatTtlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const isFresh = (timestamp?: string | null): boolean =>
    !!timestamp && (Date.now() - Date.parse(timestamp) <= heartbeatTtlMs)
  for (const agent of agents) {
    if (!agent.sessionId) continue
    const session = await deps.getRuntimeSessionByIdAsync(agent.sessionId)
    if (!session || session.status !== 'active' || session.workspaceId !== agent.workspaceId) continue
    if (session.agentId !== agent.id) continue
    // Skip ghost agents: a status='active' agent with no remaining sign of life must not win a live
    // pane via runtime_session.primaryPaneId, or a stale runtime_session for an un-expired ghost
    // (last heartbeat days ago) confidently resolves a pane a fresh occupant now owns.
    //
    // Heartbeat freshness alone was too narrow a test for that. An agent in a long turn stops
    // heartbeating while its process keeps running, and it then failed pane resolution entirely —
    // observed live as `unbound (no_matching_pane_evidence)` and `[free]` on panes whose occupants
    // were mid-task. An alive session pid is decisive evidence a ghost cannot fake (the same rule
    // computeAgentIsLive applies), and session-row activity is the freshness signal every durable
    // write refreshes through touchActorLiveness, so either one keeps the candidate.
    if (!isProcessAlive(session.pid) && !isFresh(agent.lastHeartbeatAt) && !isFresh(session.updatedAt)) continue
    if (paneId && normalizePaneEvidenceText(session.primaryPaneId) === paneId) {
      addCandidate(agent.id, session.sessionId, 'runtime_session.primaryPaneId')
    }
    if (coordinateTarget && session.tmuxSessionName) {
      const sessionPaneIndex = parseTmuxPaneIndex(session.primaryPaneId)
      if (typeof sessionPaneIndex === 'number') {
        const candidateTarget = buildPaneCoordinateTarget(session.tmuxSessionName, session.primaryWindowIndex, sessionPaneIndex)
        if (candidateTarget === coordinateTarget) {
          addCandidate(agent.id, session.sessionId, 'runtime_session.tmuxCoordinate')
        }
      }
    }
  }

  // A binding row records coordinates, never a %paneId, so matching it against a caller who knows
  // only $TMUX_PANE requires translating that pane id into coordinates first. Without this the live
  // binding — the one record that exists precisely to state who owns the pane — was invisible on
  // every resolution by pane id, because callers rarely have the CODORQ_TMUX_* coordinate env set.
  // The lookup is a read-only `list-panes`, and a coordinate match means the same physical pane.
  const bindingCoordinateTarget = coordinateTarget ||
    (paneId ? await resolvePaneCoordinateTargetAsync(deps, paneId) : null)
  if (bindingCoordinateTarget) {
    const bindings = (await Promise.all(workspaceIds.map((id) => listTerminalBindings(deps, id)))).flat()
    for (const binding of bindings) {
      if (binding.status !== 'live') continue
      if (!agentById.has(binding.agentId)) continue
      if (!binding.tmuxSessionName || typeof binding.tmuxPaneIndex !== 'number') continue
      const bindingTarget = buildPaneCoordinateTarget(binding.tmuxSessionName, binding.tmuxWindowIndex, binding.tmuxPaneIndex)
      if (bindingTarget === bindingCoordinateTarget) {
        addCandidate(binding.agentId, binding.sessionId, 'terminal_bindings.tmuxCoordinate')
      }
    }
  }

  const stateDir = process.env.CODORQ_CHANNEL_STATE_DIR || join(deps.options.dataDir || process.env.CODORQ_DIR || join(homedir(), '.codorq'), 'channel-state')
  try {
    if (existsSync(stateDir)) {
      const names = readdirSync(stateDir).filter(isPresenceClaimFileName)
      for (const name of names) {
        let parsedState: Record<string, unknown> | null = null
        try {
          parsedState = JSON.parse(readFileSync(join(stateDir, name), 'utf-8'))
        } catch {
          parsedState = null
        }
        const stateAgentId = readStringValue(parsedState?.agentId)
        const stateWorkspaceId = readStringValue(parsedState?.workspaceId) || workspaceId
        const statePane = normalizePaneEvidenceText(readStringValue(parsedState?.tmuxPane))
        if (!stateAgentId || (workspaceId && stateWorkspaceId !== workspaceId) || !statePane) continue
        if (paneId && statePane === paneId) {
          addCandidate(stateAgentId, readStringValue(parsedState?.sessionId) || undefined, 'channel_state.self_report')
        } else if (coordinateTarget && statePane === coordinateTarget) {
          addCandidate(stateAgentId, readStringValue(parsedState?.sessionId) || undefined, 'channel_state.self_report')
        }
      }
    }
  } catch {
    // Pane self-report is authoritative when present, but absence/read failure must
    // not break normal runtime-session or terminal-binding recovery.
  }

  const resolved = [...candidates.values()]
  if (resolved.length === 0) {
    return { ok: false, workspaceId: workspaceId || '', reason: 'no_matching_pane_evidence' }
  }
  const runtimeBacked = resolved.filter((candidate) =>
    [...candidate.evidence].some((evidence) => evidence.startsWith('runtime_session.'))
  )
  if (runtimeBacked.length === 1) {
    const match = runtimeBacked[0]
    return {
      ok: true,
      workspaceId: match.agent.workspaceId,
      agentId: match.agent.id,
      sessionId: match.sessionId || match.agent.sessionId,
      family: match.agent.family,
      displayName: match.agent.displayName,
      evidence: [...match.evidence].sort()
    }
  }
  if (resolved.length > 1) {
    return {
      ok: false,
      workspaceId: workspaceId || '',
      reason: 'ambiguous_pane_evidence',
      ambiguousAgentIds: resolved.map((candidate) => candidate.agent.id).sort()
    }
  }
  const match = resolved[0]
  return {
    ok: true,
    workspaceId: match.agent.workspaceId,
    agentId: match.agent.id,
    sessionId: match.sessionId || match.agent.sessionId,
    family: match.agent.family,
    displayName: match.agent.displayName,
    evidence: [...match.evidence].sort()
  }
}
