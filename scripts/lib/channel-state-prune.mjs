// Pure helpers for reconciling terminal-pane ownership in the channel-state directory.
//
// A physical terminal pane hosts at most one live agent, and one logical agent owns at most
// one live pane. Channel-state files are keyed by `<family>-<sessionId>`, so when a pane
// is reused by a new session (restart or rotation) the previous session's file lingers
// with the same terminal endpoint, and when an agent moves panes its own prior file lingers
// with the old endpoint under the same `agentId`. Either residue makes identity inference
// project a stale id onto a live pane or treat one identity as duplicated across panes.
// These helpers identify and remove both kinds of stale claim.

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findDuplicateIdentityClaims } from './pane-identity.mjs'

export const BINDING_DIAGNOSTICS_FILE = 'binding-diagnostics.json'

// Only real presence records are claims. Mirrors isPresenceClaimFileName in
// src/core/channel-state-files.ts: daemon liveness files and the claude-model-<session>.json marker
// older model-sync builds wrote here are not presence (task b45211a8).
export function isPresenceClaimFileName(name) {
  return name.endsWith('.json') &&
    name !== BINDING_DIAGNOSTICS_FILE &&
    !name.endsWith('.live.json') &&
    !name.startsWith('claude-model-')
}

// Pure: given parsed channel-state records, return the names of files that claim
// `currentTmuxPane` but are not the current file (stale prior occupants of the pane).
export function stalePaneClaimNames(records, currentName, currentTmuxPane) {
  const currentEndpoint = terminalEndpoint({ tmuxPane: currentTmuxPane })
  if (!currentEndpoint) return []
  const out = []
  for (const record of records) {
    if (!record || record.name === currentName) continue
    if (terminalEndpoint(record) === currentEndpoint) out.push(record.name)
  }
  return out
}

// Pure: given parsed channel-state records, return the names of OTHER files that carry
// the same agentId as the current session but claim a DIFFERENT pane. One logical agent
// owns at most one live pane, so these are the writer's own stale claims on panes it has
// since left (typically an unclean prior exit). Left in place they make the agent appear
// duplicated across panes, which forces every such pane to refuse binding
// (`duplicate_identity_across_panes`). Pruning them at write time collapses the identity
// back onto its single current pane.
export function staleSelfClaimNames(records, currentName, currentAgentId, currentTmuxPane) {
  const currentEndpoint = terminalEndpoint({ tmuxPane: currentTmuxPane })
  if (!currentAgentId || !currentEndpoint) return []
  const out = []
  for (const record of records) {
    if (!record || record.name === currentName) continue
    if (record.agentId !== currentAgentId) continue
    const claimedEndpoint = terminalEndpoint(record)
    if (claimedEndpoint && claimedEndpoint !== currentEndpoint) out.push(record.name)
  }
  return out
}

export function staleTerminalClaimNames(records, currentName, currentTerminal) {
  const currentEndpoint = terminalEndpoint(currentTerminal)
  if (!currentEndpoint) return []
  const out = []
  for (const record of records) {
    if (!record || record.name === currentName) continue
    if (terminalEndpoint(record) === currentEndpoint) out.push(record.name)
  }
  return out
}

export function staleSelfTerminalClaimNames(records, currentName, currentAgentId, currentTerminal) {
  const currentEndpoint = terminalEndpoint(currentTerminal)
  if (!currentAgentId || !currentEndpoint) return []
  const out = []
  for (const record of records) {
    if (!record || record.name === currentName) continue
    if (record.agentId !== currentAgentId) continue
    const claimedEndpoint = terminalEndpoint(record)
    if (claimedEndpoint && claimedEndpoint !== currentEndpoint) out.push(record.name)
  }
  return out
}

// Read channel-state records (excluding the diagnostics artifact itself) as
// { name, agentId, tmuxPane, weztermPane, watchPid, sessionId } for reconciliation.
function readChannelStateRecords(dir) {
  let names
  try {
    names = readdirSync(dir).filter(isPresenceClaimFileName)
  } catch {
    return []
  }
  const records = []
  for (const name of names) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(join(dir, name), 'utf-8'))
    } catch {
      continue
    }
    records.push({
      name,
      agentId: parsed?.agentId,
      tmuxPane: parsed?.tmuxPane,
      weztermPane: parsed?.weztermPane,
      watchPid: normalizePid(parsed?.watchPid),
      sessionId: typeof parsed?.sessionId === 'string' ? parsed.sessionId : null
    })
  }
  return records
}

function normalizePid(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 1) return null
  return Math.floor(parsed)
}

// Pure: given parsed channel-state records, return the names of OTHER files whose
// recorded watchPid is set but no longer alive per `isAlive(pid)`. A live sibling
// (its watchPid still resolves) is always kept, and records without a watchPid are
// kept because deadness cannot be proven. This is the "no live agent process is
// present" signal that lets a pane fall back to explicitly unbound.
export function deadClaimNames(records, currentName, isAlive) {
  if (typeof isAlive !== 'function') return []
  const out = []
  for (const record of records) {
    if (!record || record.name === currentName) continue
    const pid = normalizePid(record.watchPid)
    if (!pid) continue
    let alive
    try {
      alive = isAlive(pid)
    } catch {
      alive = true
    }
    if (!alive) out.push(record.name)
  }
  return out
}

// Presence-reconciliation durable diagnostic (not emitted by the passive title helper):
// after pane binding/prune, persist the unbound/duplicate reasons so the operator and
// scheduler retain a reason after terminal scrollback is gone. Writes a stable JSON
// artifact when a logical identity still claims multiple distinct live panes; clears it
// when the directory is consistent. Best-effort; never throws. Returns the diagnostics.
export function reconcileBindingDiagnostics(dir, { at } = {}) {
  const records = readChannelStateRecords(dir)
  const duplicates = findDuplicateIdentityClaims(records).map((entry) => ({
    agentId: entry.agentId,
    panes: entry.panes,
    reason: 'duplicate_identity_across_panes',
    // Enrich the durable diagnostic with the conflicting pane ids, watch pids, and
    // session records so the lead/operator can identify exactly which live processes
    // collide on one identity — terminal scrollback alone does not retain this.
    claims: records
      .filter((record) => record.agentId === entry.agentId && record.tmuxPane)
      .map((record) => ({
        session: record.name,
        pane: record.tmuxPane,
        pid: record.watchPid ?? null,
        sessionId: record.sessionId ?? null
      }))
      .sort((a, b) => String(a.pane).localeCompare(String(b.pane)))
  }))
  const diagnosticsPath = join(dir, BINDING_DIAGNOSTICS_FILE)
  try {
    if (duplicates.length > 0) {
      writeFileSync(diagnosticsPath, JSON.stringify({ at: at || null, duplicates }, null, 2))
    } else if (existsSync(diagnosticsPath)) {
      rmSync(diagnosticsPath, { force: true })
    }
  } catch {
    // best-effort: diagnostics persistence must not break presence registration
  }
  return duplicates
}

// Side-effecting: read the channel-state dir and remove other files that are stale
// against the just-written current file: files claiming the same terminal endpoint
// (prior occupants of a reused pane/tab) and, when `currentAgentId` is given, files
// carrying the same agentId on a different endpoint (the writer's own claims on panes
// it has left). When an `isAlive`
// predicate is given, also remove any other file whose recorded watchPid is no longer a
// live process (a dead pane claim left by an unclean exit) — live sibling claims are kept.
// Best-effort; never throws. Returns the number of files pruned.
export function pruneStalePaneClaims(dir, currentStatePath, currentTmuxPane, currentAgentId, isAlive, currentWeztermPane) {
  const hasLiveness = typeof isAlive === 'function'
  const currentTerminal = { tmuxPane: currentTmuxPane, weztermPane: currentWeztermPane }
  const hasTerminalEndpoint = Boolean(terminalEndpoint(currentTerminal))
  if (!hasTerminalEndpoint && !hasLiveness) return 0
  let names
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return 0
  }
  const records = []
  for (const name of names) {
    const path = join(dir, name)
    if (path === currentStatePath) continue
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf-8'))
    } catch {
      continue
    }
    records.push({
      name,
      agentId: parsed?.agentId,
      tmuxPane: parsed?.tmuxPane,
      weztermPane: parsed?.weztermPane,
      watchPid: normalizePid(parsed?.watchPid)
    })
  }
  const currentName = currentStatePath.split('/').pop()
  const toRemove = new Set()
  if (hasTerminalEndpoint) {
    for (const name of staleTerminalClaimNames(records, currentName, currentTerminal)) toRemove.add(name)
    for (const name of staleSelfTerminalClaimNames(records, currentName, currentAgentId, currentTerminal)) {
      toRemove.add(name)
    }
  }
  if (hasLiveness) {
    for (const name of deadClaimNames(records, currentName, isAlive)) toRemove.add(name)
  }
  let pruned = 0
  for (const name of toRemove) {
    try {
      rmSync(join(dir, name), { force: true })
      pruned++
    } catch {
      // best-effort: a failed unlink must not break presence registration
    }
  }
  return pruned
}

function terminalEndpoint(record) {
  const tmuxPane = typeof record?.tmuxPane === 'string' && record.tmuxPane.trim()
    ? record.tmuxPane.trim()
    : null
  if (tmuxPane) return `tmux:${tmuxPane}`
  const weztermPane = typeof record?.weztermPane === 'string' && record.weztermPane.trim()
    ? record.weztermPane.trim()
    : null
  return weztermPane ? `wezterm:${weztermPane}` : null
}

// Side-effecting: remove channel-state files whose recorded watchPid is provably dead.
// Unlike pruneStalePaneClaims, this is safe for passive recovery helpers that do not
// have a current state file to anchor against: pid liveness is the proof.
export function pruneDeadChannelStateClaims(dir, isAlive) {
  if (typeof isAlive !== 'function') return 0
  const records = readChannelStateRecords(dir)
  const toRemove = deadClaimNames(records, null, isAlive)
  let pruned = 0
  for (const name of toRemove) {
    try {
      rmSync(join(dir, name), { force: true })
      pruned++
    } catch {
      // best-effort: a failed unlink must not break passive title recovery
    }
  }
  return pruned
}
