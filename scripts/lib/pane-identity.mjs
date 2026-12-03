// Pure resolution of "which agent identity owns this tmux pane" from channel-state
// candidate records. Kept side-effect free so both the title helper (projection) and
// the presence reconciliation path can share one source of truth.
//
// A physical pane hosts at most one live agent, and one logical agent owns at most one
// live pane. Inputs that violate either invariant (stale prior occupant on a pane, or
// the same agentId projected onto multiple panes) resolve to a null identity with an
// explicit reason code rather than guessing.
//
// candidates: array of { agentId, workspaceId, family, tmuxPane, watchPid, mtime },
// expected pre-sorted by mtime descending (freshest first).

export const PANE_IDENTITY_REASONS = {
  MISSING: 'missing_channel_state',
  AMBIGUOUS_SAME_PANE: 'ambiguous_same_pane',
  DUPLICATE_ACROSS_PANES: 'duplicate_identity_across_panes',
  DUPLICATE_DISPLAY_LABEL: 'duplicate_display_label_across_panes',
  NO_CURRENT_STATE: 'no_current_channel_state',
  AMBIGUOUS_CANDIDATES: 'ambiguous_multiple_candidates'
}

// Detect logical identities that claim more than one DISTINCT live pane — the
// duplicate-identity-across-panes hazard. Pure: records is [{ agentId, tmuxPane }].
// Returns [{ agentId, panes: [...sorted distinct pane ids] }] for offending ids.
export function findDuplicateIdentityClaims(records) {
  if (!Array.isArray(records)) return []
  const panesByAgent = new Map()
  for (const record of records) {
    const agentId = typeof record?.agentId === 'string' && record.agentId.trim() ? record.agentId.trim() : null
    const pane = typeof record?.tmuxPane === 'string' && record.tmuxPane.trim() ? record.tmuxPane.trim() : null
    if (!agentId || !pane) continue
    const set = panesByAgent.get(agentId) || new Set()
    set.add(pane)
    panesByAgent.set(agentId, set)
  }
  const out = []
  for (const [agentId, paneSet] of panesByAgent) {
    if (paneSet.size > 1) out.push({ agentId, panes: [...paneSet].sort() })
  }
  return out.sort((a, b) => a.agentId.localeCompare(b.agentId))
}

// Detect operator-facing labels that are self-reported by more than one logical
// identity on distinct live panes. This is a dispatch/recovery hazard: even if
// agent ids differ, a title/label based recovery path cannot safely know which
// "cl-shared" pane owns the operator's intended target.
export function findDuplicateDisplayLabelClaims(records) {
  if (!Array.isArray(records)) return []
  const claimsByLabel = new Map()
  for (const record of records) {
    const agentId = typeof record?.agentId === 'string' && record.agentId.trim() ? record.agentId.trim() : null
    const pane = typeof record?.tmuxPane === 'string' && record.tmuxPane.trim() ? record.tmuxPane.trim() : null
    if (!agentId || !pane) continue
    for (const label of displayLabelsForRecord(record)) {
      const existing = claimsByLabel.get(label) || new Map()
      const panes = existing.get(agentId) || new Set()
      panes.add(pane)
      existing.set(agentId, panes)
      claimsByLabel.set(label, existing)
    }
  }

  const out = []
  for (const [label, byAgent] of claimsByLabel) {
    if (byAgent.size <= 1) continue
    const panes = new Set()
    for (const paneSet of byAgent.values()) {
      for (const pane of paneSet) panes.add(pane)
    }
    out.push({ label, agentIds: [...byAgent.keys()].sort(), panes: [...panes].sort() })
  }
  return out.sort((a, b) => a.label.localeCompare(b.label))
}

export function resolvePaneIdentity(candidates, { tmuxPane, watchPid, requireWatchPidMatch } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { identity: null, reason: PANE_IDENTITY_REASONS.MISSING }
  }

  const normalizedPane = typeof tmuxPane === 'string' && tmuxPane.trim() ? tmuxPane.trim() : null
  const duplicateLabelClaims = normalizedPane ? findDuplicateDisplayLabelClaims(candidates) : []

  if (normalizedPane) {
    const paneMatch = candidates.filter((c) => c.tmuxPane && c.tmuxPane === normalizedPane)
    if (paneMatch.length > 0) {
      const paneLabels = new Set(paneMatch.flatMap((c) => displayLabelsForRecord(c)))
      if (duplicateLabelClaims.some((claim) => paneLabels.has(claim.label))) {
        return { identity: null, reason: PANE_IDENTITY_REASONS.DUPLICATE_DISPLAY_LABEL }
      }

      // pid is definitive: a claimant whose recorded watchPid is the current process
      // is genuinely THIS pane's agent, even if stale duplicates exist elsewhere.
      const currentPidMatch = paneMatch.filter((c) => c.watchPid && c.watchPid === watchPid)
      if (currentPidMatch.length === 1) return { identity: currentPidMatch[0], reason: null }

      // Multiple DISTINCT identities claim this one pane -> stale prior occupant hazard.
      const distinctOnPane = new Set(paneMatch.map((c) => c.agentId))
      if (distinctOnPane.size > 1) return { identity: null, reason: PANE_IDENTITY_REASONS.AMBIGUOUS_SAME_PANE }

      // A single identity claims this pane, but if that SAME identity also claims a
      // DIFFERENT pane (duplicate-identity projection) and pid cannot confirm which
      // pane is current, refuse to project one identity onto multiple panes.
      const claimantId = paneMatch[0].agentId
      const claimsAnotherPane = candidates.some(
        (c) => c.agentId === claimantId && c.tmuxPane && c.tmuxPane !== normalizedPane
      )
      if (claimsAnotherPane) return { identity: null, reason: PANE_IDENTITY_REASONS.DUPLICATE_ACROSS_PANES }

      return { identity: paneMatch[0], reason: null }
    }
  }

  // No pane hint, or the pane has no channel-state claim: fall back to the watch pid.
  const matchingPid = candidates.filter((c) => c.watchPid && c.watchPid === watchPid)
  if (matchingPid.length > 0) return { identity: matchingPid[0], reason: null }
  if (requireWatchPidMatch) return { identity: null, reason: PANE_IDENTITY_REASONS.NO_CURRENT_STATE }
  if (candidates.length === 1) return { identity: candidates[0], reason: null }
  return { identity: null, reason: PANE_IDENTITY_REASONS.AMBIGUOUS_CANDIDATES }
}

function displayLabelsForRecord(record) {
  const values = [
    record?.displayName,
    record?.operatorLabel,
    record?.operatorCallsign,
    record?.logicalDisplayName
  ]
  const out = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}
