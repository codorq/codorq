import { readStringValue, parseJsonObject } from './metadata-utils.js'
import { callsignSlotSuffix } from './callsign.js'
import type { AgentRole } from '../agents.js'
import type { AgentInstanceRecord } from './agents-service.js'

export function findIdentityCompatibleAgentId(
  rows: Array<{ id: string; metadataJson: string | null }>,
  requestedMetadata: Record<string, unknown> | undefined
): string | null {
  for (const row of rows) {
    if (agentIdentityHintMatches(parseJsonObject(row.metadataJson), requestedMetadata)) {
      return row.id
    }
  }
  return null
}

export function findStrictDisplayNameMatch(
  rows: Array<{ id: string; metadataJson: string | null; displayName?: string | null }>,
  requestedDisplayName: string
): string | null {
  const matches: string[] = []
  for (const row of rows) {
    const column = readStringValue(row.displayName || undefined)
    const metadata = parseJsonObject(row.metadataJson)
    const metaDisplayName = readStringValue(metadata?.displayName)
    const metaLogicalName = readStringValue(metadata?.logicalDisplayName)
    const metaOperatorLabel = readStringValue(metadata?.operatorLabel)
    const metaOperatorCallsign = readStringValue(metadata?.operatorCallsign)
    if (
      (column && column === requestedDisplayName) ||
      (metaDisplayName && metaDisplayName === requestedDisplayName) ||
      (metaLogicalName && metaLogicalName === requestedDisplayName) ||
      (metaOperatorLabel && metaOperatorLabel === requestedDisplayName) ||
      (metaOperatorCallsign && metaOperatorCallsign === requestedDisplayName)
    ) {
      matches.push(row.id)
    }
  }
  // Ambiguous: multiple candidates share the same displayName. Refuse to reclaim.
  return matches.length === 1 ? matches[0] : null
}

export function agentIdentityHintMatches(
  existingMetadata: Record<string, unknown> | undefined,
  requestedMetadata: Record<string, unknown> | undefined
): boolean {
  const existingDisplayName = readStringValue(existingMetadata?.displayName)
  const requestedDisplayName = readStringValue(requestedMetadata?.displayName)
  return !existingDisplayName || !requestedDisplayName || existingDisplayName === requestedDisplayName
}

export interface LeadIdentitySnapshot {
  agentId: string
  operatorLabel?: string
  displayName?: string
  logicalName?: string
}

export function leadIdentityValues(identity: LeadIdentitySnapshot | null | undefined): Set<string> {
  const out = new Set<string>()
  if (!identity) return out
  for (const value of [identity.operatorLabel, identity.displayName, identity.logicalName]) {
    if (value && value.trim()) out.add(value)
  }
  return out
}

export function stripCollidingLeadIdentityHintsFromMetadata(
  metadata: Record<string, unknown>,
  identity: LeadIdentitySnapshot | null | undefined
): void {
  const values = leadIdentityValues(identity)
  if (values.size === 0) return
  for (const key of ['displayName', 'operatorCallsign', 'operatorLabel', 'logicalDisplayName']) {
    const current = readStringValue(metadata[key])
    if (current && values.has(current)) {
      delete metadata[key]
    }
  }
}

export function stripCollidingActiveOperatorHintsFromMetadata(
  metadata: Record<string, unknown>,
  activeOtherOperatorLabels: string[]
): void {
  const labels = new Set(activeOtherOperatorLabels.filter((value) => value && value.trim()))
  if (labels.size === 0) return
  // Collision is judged on the callsign suffix, not the full label: the family prefix
  // differs (cl- vs ag-) while the suffix is what the operator says out loud, so a
  // same-suffix hint from another family must clear too.
  const reservedSlots = new Set(
    Array.from(labels).map((label) => callsignSlotSuffix(label)).filter((slot): slot is string => Boolean(slot))
  )
  for (const key of ['operatorCallsign', 'operatorLabel']) {
    const current = readStringValue(metadata[key])
    if (!current) continue
    const slot = callsignSlotSuffix(current)
    if (labels.has(current) || (slot && reservedSlots.has(slot))) {
      delete metadata[key]
    }
  }
}

// `lead` is never allocated as a callsign slot (CALLSIGN_SLOTS is alpha…iota), so a `-lead`
// suffix only ever comes from the operator naming the lead's pane. It therefore designates a
// responsibility, not a slot, and must not travel with a pane or a reclaimed record: the label
// outlives the lead's process, and whoever picks that pane or slot up next is not the lead.
// A dev/reviewer agent can persist a `<prefix>-lead.<n>` label while the workspace has no lead at
// all, which is why guards keyed only on a LIVE lead are not enough.
export function isLeadReservedCallsign(value: string | undefined): boolean {
  const label = readStringValue(value)
  return Boolean(label && /-lead(?:\.[0-9]+)?$/i.test(label))
}

// A displayName that is already an operator callsign is the operator naming this agent, so it
// must seed the operator-facing label too. resolveOperatorCallsign reads only operatorCallsign /
// operatorLabel, so without this seed an explicit displayName became only the LOGICAL name while
// the operator label fell through to first-free-slot allocation — the split that later trips the
// duplicate_identity gate, which compares displayName, operatorLabel and logicalName together
// (task 506b6c9c). Seeded ahead of the reclaimed hint so a caller-supplied rename outranks the
// label the reclaimed record still carries, and ahead of the collision strip so a hint that
// genuinely collides with a live peer still clears and falls through to allocation.
export function seedExplicitOperatorCallsignHint(
  metadata: Record<string, unknown>,
  explicitDisplayName: string | undefined,
  isLead = false
): void {
  if (readStringValue(metadata.operatorCallsign) || readStringValue(metadata.operatorLabel)) return
  const explicit = readStringValue(explicitDisplayName)
  if (!isOperatorCallsignLike(explicit)) return
  // Same rule the reclaimed hint applies: `-lead` designates a responsibility, not a slot, so a
  // registration that did not ask for lead cannot name itself into it.
  if (isLeadReservedCallsign(explicit) && !isLead) return
  metadata.operatorCallsign = explicit
}

export function seedReclaimedOperatorCallsignHint(
  metadata: Record<string, unknown>,
  reclaimedAgent: AgentInstanceRecord | null,
  isLead = false
): void {
  // Callsign stickiness (task 78cb6e59): a reclaim without an explicit callsign hint
  // must inherit the reclaimed record's stored callsign; otherwise resolveOperatorCallsign
  // re-enters first-free-slot allocation and concurrent re-registers swap labels.
  // Seed BEFORE stripCollidingActiveOperatorHintsFromMetadata so genuine collisions with
  // other reserved labels still clear the hint (reclaimedId is excluded from that list).
  if (!reclaimedAgent) return
  if (readStringValue(metadata.operatorCallsign) || readStringValue(metadata.operatorLabel)) return
  // Preserve the name already surfaced by the record, including legacy numeric-to-Greek
  // backfills. Raw historical metadata can still contain a numeric logical hint.
  const stored = readStringValue(reclaimedAgent.operatorLabel)
    || readStringValue(reclaimedAgent.metadata?.operatorCallsign)
    || readStringValue(reclaimedAgent.metadata?.operatorLabel)
  if (!stored) return
  // Same rule resolveRegisterRoles applies to the lead ROLE: a warm reclaim must not resurrect
  // leadership from a stale record. Leaving the hint unseeded falls through to first-free-slot
  // allocation, so the agent gets its own callsign instead of the previous occupant's.
  if (isLeadReservedCallsign(stored) && !isLead) return
  metadata.operatorCallsign = stored
}

export function resolveRegisterRoles(requestedRoles: AgentRole[], reclaimedAgent: AgentInstanceRecord | null, replace = false): AgentRole[] {
  if (!reclaimedAgent || replace) return uniqueAgentRoles(requestedRoles)
  // Never resurrect 'lead' from a reclaimed record on warm reclaim (finding a090ca0e):
  // lead is an operator-assigned responsibility, not a worker role that should ride
  // along on re-registration. It survives a reclaim only when the incoming request
  // explicitly asks for it. Authoritative continuity for a session that IS still the
  // workspace lead is handled separately by restoreLeadRoles(isWorkspaceLead), which
  // reflects the existing lock rather than resurrecting a stale role.
  const existingRoles = reclaimedAgent.roles.filter((role) =>
    role !== 'lead' || requestedRoles.includes('lead')
  )
  return uniqueAgentRoles([...requestedRoles, ...existingRoles])
}

export function uniqueAgentRoles(roles: AgentRole[]): AgentRole[] {
  const out: AgentRole[] = []
  for (const role of roles) {
    if (!out.includes(role)) out.push(role)
  }
  return out
}

// Recency window for deciding whether an agent id's current owning session is a
// genuinely live (different) terminal, matching the warm-start liveness threshold.
export const IDENTITY_GUARD_LIVE_SESSION_MS = 30_000

// An identity retired BECAUSE a successor took over its pane is tombstoned: adopting it
// again puts two rows on one pane (the ghost 02952260 retired) and drifts task pins onto a
// dead id. Only supersession tombstones. A bare 'rotate'/'exit'/'crash'/'operator' exit is
// a resumable slot — priorAgentId reclaim of a rotated slot is a landed contract
// (tests/agent-prior-agent-id-and-exit-reason.test.ts) and clean exits feed
// clean-exit-reclaim. 'rotate' additionally keeps its operator callsign reserved via
// REVIVABLE_EXIT_REASON_VALUES (agent-liveness.ts) so the backend-id reclaim above and the
// human-facing name agree with each other (finding fb8982e2, task 4194ddc6).
export const SUPERSEDED_EXIT_REASONS: ReadonlySet<string> = new Set(['pane-rotation'])

export function isTombstonedIdentity(input: {
  status?: string | null
  exitReason?: string | null
  metadata?: Record<string, unknown> | null
}): boolean {
  if (input.status === 'active') return false
  if (input.exitReason && SUPERSEDED_EXIT_REASONS.has(input.exitReason)) return true
  return Boolean(readStringValue(input.metadata?.replacedByAgentId))
}

export interface PaneReclaimCandidate {
  id: string
  status: string
  isLead: boolean
  sessionId: string | null
  sessionStatus: string | null
  sessionUpdatedAt: string | null
  // Whether the pid recorded on the owning session is still running. `null` means the session
  // carries no pid, so only the heartbeat can speak for it.
  sessionProcessAlive?: boolean | null
  exitReason: string | null
  metadata?: Record<string, unknown> | null
}

export type PaneReclaimRefusal =
  | 'pane_candidate_tombstoned'
  | 'pane_candidate_foreign_lead'
  | 'pane_candidate_session_live'

// Adopt the identity already bound to this physical pane instead of minting a new one.
// The pane is the strongest continuity evidence available at register time: a pid change
// (Claude restart, resume, post-compact SessionStart) hands the same pane a NEW durable
// session id, so id/session/roster signals all miss and the caller would otherwise churn
// to claude-<ws>-N+1. A retired row on the pane is adoptable outright; a still-'active' row is
// adoptable as soon as its owning process is gone, which is the common case — an immediate restart
// leaves a dead pid behind a heartbeat that is still seconds fresh, so waiting out the heartbeat
// window would churn for up to IDENTITY_GUARD_LIVE_SESSION_MS. A pid that is still running, or a
// pid-less session still being touched, is a genuinely live foreign occupant and is refused.
// `adoptedDeadSessionId` reports the session the adopted candidate held and this adoption
// supersedes — a verified-dead pid, or the session a /clear rotated away from — so the downstream
// identity guard can honour the same decision instead of refusing the reclaim on the still-fresh
// heartbeat of that very session.
export function choosePaneCoordinateReclaimId(input: {
  candidates: readonly PaneReclaimCandidate[]
  requestSessionId?: string | null
  workspaceLeadAgentId?: string | null
  nowMs: number
  liveSessionMs?: number
  paneSessionRotation?: boolean
}): { agentId: string | null; refusal: PaneReclaimRefusal | null; adoptedDeadSessionId: string | null } {
  const liveThresholdMs = input.nowMs - (input.liveSessionMs ?? IDENTITY_GUARD_LIVE_SESSION_MS)
  // A /clear rotates the session id inside the SAME process on the SAME pane, so the outgoing
  // session is still 'active' with a live pid and a heartbeat seconds old. Judged as a foreign
  // occupant it refuses the pane and register mints claude-<ws>-N+1 — a duplicate identity for
  // a pane that never changed hands. The rotation flag comes from the pane's own SessionStart
  // hook, so it is only ever set by the process being cleared; it lifts the liveness refusal for
  // the NEWEST binding row alone, which keeps the pane-ordering guard that an older stale 'live'
  // row can never be adopted while a newer one exists. The production caller sets this only from
  // the process-scoped SessionStart `source=clear` hook.
  if (input.paneSessionRotation) {
    const newest = input.candidates[0]
    if (!newest) return { agentId: null, refusal: null, adoptedDeadSessionId: null }
    if (isTombstonedIdentity(newest)) return { agentId: null, refusal: 'pane_candidate_tombstoned', adoptedDeadSessionId: null }
    if (newest.isLead && newest.id !== input.workspaceLeadAgentId) {
      return { agentId: null, refusal: 'pane_candidate_foreign_lead', adoptedDeadSessionId: null }
    }
    return {
      agentId: newest.id,
      refusal: null,
      adoptedDeadSessionId: newest.sessionId && newest.sessionId !== input.requestSessionId ? newest.sessionId : null
    }
  }
  // A live foreign occupant refuses the whole pane, not just its own candidacy. Duplicate 'live'
  // terminal_bindings can put several rows on one pane; adopting an older stale row while the
  // newest one is genuinely alive would let the follow-up session_start
  // (replaceOtherSamePaneClaimsAsync) mark the live binding replaced and hijack the pane.
  for (const candidate of input.candidates) {
    if (isPaneCandidateLiveForeignOccupant(candidate, input.requestSessionId, liveThresholdMs)) {
      return { agentId: null, refusal: 'pane_candidate_session_live', adoptedDeadSessionId: null }
    }
  }
  let firstRefusal: PaneReclaimRefusal | null = null
  for (const candidate of input.candidates) {
    const refusal = refusePaneCandidate(candidate, input.requestSessionId, input.workspaceLeadAgentId, liveThresholdMs)
    if (!refusal) {
      const adoptedDeadSessionId = candidate.sessionProcessAlive === false ? candidate.sessionId : null
      return { agentId: candidate.id, refusal: null, adoptedDeadSessionId }
    }
    if (!firstRefusal) firstRefusal = refusal
  }
  return { agentId: null, refusal: firstRefusal, adoptedDeadSessionId: null }
}

function refusePaneCandidate(
  candidate: PaneReclaimCandidate,
  requestSessionId: string | null | undefined,
  workspaceLeadAgentId: string | null | undefined,
  liveThresholdMs: number
): PaneReclaimRefusal | null {
  if (isTombstonedIdentity(candidate)) return 'pane_candidate_tombstoned'
  // A lead identity is adoptable only when the authoritative workspace pointer still
  // designates it: that keeps a lead pane on its own id across a pid change instead of
  // sliding the pointer onto a fresh churn label, without ever letting an unrelated
  // register call inherit someone else's lead.
  if (candidate.isLead && candidate.id !== workspaceLeadAgentId) return 'pane_candidate_foreign_lead'
  if (isPaneCandidateLiveForeignOccupant(candidate, requestSessionId, liveThresholdMs)) {
    return 'pane_candidate_session_live'
  }
  return null
}

function isPaneCandidateLiveForeignOccupant(
  candidate: PaneReclaimCandidate,
  requestSessionId: string | null | undefined,
  liveThresholdMs: number
): boolean {
  return (
    (candidate.status === 'active' || candidate.status === 'idle') &&
    Boolean(candidate.sessionId) &&
    candidate.sessionId !== requestSessionId &&
    candidate.sessionStatus === 'active' &&
    paneCandidateProcessLooksLive(candidate, liveThresholdMs)
  )
}

// A pid that is verifiably gone outranks its own heartbeat: the heartbeat is only a proxy for the
// process, and a restart leaves the last one seconds old. Without a pid to check, the heartbeat is
// all the evidence there is.
function paneCandidateProcessLooksLive(candidate: PaneReclaimCandidate, liveThresholdMs: number): boolean {
  if (candidate.sessionProcessAlive === true) return true
  if (candidate.sessionProcessAlive === false) return false
  return Boolean(candidate.sessionUpdatedAt) && Date.parse(candidate.sessionUpdatedAt as string) > liveThresholdMs
}

export function buildAgentInstanceId(family: string, workspaceId: string, existingIds: string[]): string {
  const prefix = `${family}-${workspaceId}-`
  let maxCounter = 0
  for (const id of existingIds) {
    if (!id.startsWith(prefix)) continue
    const raw = id.slice(prefix.length)
    const counter = Number(raw)
    if (Number.isFinite(counter) && counter > maxCounter) maxCounter = counter
  }
  return `${prefix}${maxCounter + 1}`
}

export function hashAgentRegisterLockKey(workspaceId: string, family: string): number {
  return hashFnv1aInt32(`${workspaceId}:${family}`)
}

export function hashFnv1aInt32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash | 0
}

export function shortWorkspaceName(workspaceId: string): string {
  const base = workspaceId
    .replace(/-runtime$/i, '')
    .replace(/-workspace$/i, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return base || 'workspace'
}

export function displayNamePrefixFor(family: string, workspaceId: string): string {
  return `${family}-${shortWorkspaceName(workspaceId)}-`
}

export function nextLogicalDisplayName(family: string, workspaceId: string, existingDisplayNames: string[]): string {
  const prefix = displayNamePrefixFor(family, workspaceId)
  let max = 0
  for (const name of existingDisplayNames) {
    const match = name.match(/-(\d+)$/)
    if (!match) {
      if (name.trim()) max = Math.max(max, 1)
      continue
    }
    const ordinal = Number(match[1])
    if (Number.isInteger(ordinal) && ordinal > max) max = ordinal
  }
  return `${prefix}${max + 1}`
}

export function trailingOrdinal(name: string): number | null {
  const match = name.match(/-(\d+)$/)
  if (!match) return null
  const n = Number(match[1])
  return Number.isInteger(n) ? n : null
}

export function resolveLogicalAgentDisplayName(input: {
  family: string
  workspaceId: string
  explicitDisplayName?: string
  reclaimedDisplayName?: string
  warmStartDisplayName?: string
  existingDisplayNames: string[]
  activeOtherDisplayNames?: string[]
}): string {
  const preferred = input.explicitDisplayName || input.reclaimedDisplayName || input.warmStartDisplayName
  if (preferred) {
    const ordinal = trailingOrdinal(preferred)
    if (ordinal !== null) {
      // Standard name: check for ordinal conflict with other active agents
      const conflict = (input.activeOtherDisplayNames || []).some((n) => trailingOrdinal(n) === ordinal)
      if (!conflict) return preferred
    } else {
      // Custom name: check for exact match conflict with other active agents
      const conflict = (input.activeOtherDisplayNames || []).includes(preferred)
      if (!conflict) return preferred
    }
  }
  // Fallback to next available ordinal
  return nextLogicalDisplayName(input.family, input.workspaceId, input.existingDisplayNames)
}

export function operatorCallsignPrefixForFamily(family: string | undefined): string {
  const familyLower = (family || '').toLowerCase()
  if (familyLower === 'codex') return 'cx'
  if (familyLower === 'claude') return 'cl'
  if (familyLower === 'antigravity') return 'ag'
  if (familyLower === 'opencode') return 'oc'
  if (familyLower === 'human') return 'hm'
  if (familyLower === 'system') return 'sy'
  return familyLower.slice(0, 2)
}

// The trailing `.<n>` form this used to accept is exactly the shape a collision disambiguator
// composes (resolveSyncPaneDisplayName used to return `${resolved}.${shortId}`), and `resolved`
// can itself already be another agent's inherited label — accepting it here is what let
// reconcileAgentOperatorIdentityFromPaneTitleAsync (terminal-bindings.ts) adopt a stale pane
// title's disambiguated label as a durable identity (task 3b1f0317, a `<callsign>.<n>`
// label). A genuinely-earned callsign never has a dot-suffix, so no legitimate case
// is lost by rejecting it.
export function isOperatorCallsignLike(value: string | undefined): value is string {
  return Boolean(value && /^[a-z]{2}-[a-z0-9][a-z0-9-]*-[a-z0-9]+$/i.test(value.trim()))
}

// The dot-suffixed shape isOperatorCallsignLike used to accept before task 3b1f0317 tightened it.
// A displayName already carrying this shape is a known-bad, machine-produced pollution, not a
// deliberate operator rename — the heal gate below needs to keep overwriting it even though it no
// longer qualifies as a valid *write target* under the tightened regex.
function isPollutedCallsignShape(value: string | undefined): boolean {
  return Boolean(value && /^[a-z]{2}-[a-z0-9][a-z0-9-]*-[a-z0-9]+\.[a-z0-9]+$/i.test(value.trim()))
}

export function canonicalizeAgentUpdateIdentityMetadata(
  nextMetadata: Record<string, unknown>,
  requestedMetadata?: Record<string, unknown>,
  currentMetadata?: Record<string, unknown>
): void {
  // Internal callers build their request by spreading the agent's whole current metadata —
  // reconcileAgentOperatorIdentityFromPaneTitleAsync sends {...currentMetadata, operatorLabel,
  // operatorCallsign} — so an untouched field arrives looking exactly like an operator rename.
  // Only a value that differs from what the agent already carries is a rename; treating a
  // carry-over as one lets the old displayName win the chain below and revert the very field
  // the caller meant to change.
  const requestedChange = (key: string): string | undefined => {
    const requested = readStringValue(requestedMetadata?.[key])
    if (!requested) return undefined
    return requested === readStringValue(currentMetadata?.[key]) ? undefined : requested
  }

  const requestedDisplayName = requestedChange('displayName')
  const requestedLogicalName = requestedChange('logicalName') || requestedChange('logicalDisplayName')
  const requestedOperator = requestedChange('operatorCallsign') || requestedChange('operatorLabel')

  // A rename is a request against the agent's NAME (displayName or logicalName); that is what
  // has to land as one canonical write across all four fields, so a single agent_update clears
  // duplicate_identity and neither single-field direction reverts the other.
  const canonicalLabel = requestedDisplayName || requestedLogicalName
  if (canonicalLabel) {
    nextMetadata.operatorLabel = canonicalLabel
    nextMetadata.operatorCallsign = canonicalLabel
    nextMetadata.logicalDisplayName = canonicalLabel
    nextMetadata.displayName = canonicalLabel
    return
  }

  // An operator-label-only write is not a rename: it is the pane-title reconcile syncing what
  // the operator currently calls this agent. It must not touch logicalDisplayName, which is the
  // stable identity the stale_self_identity redirect resolves a restarted session against.
  if (!isOperatorCallsignLike(requestedOperator)) {
    // nextMetadata already carries the rejected candidate: callers build it by spreading their
    // whole requestedMetadata before this function runs (updateAgentInstance/Async), so a bare
    // `return` here would silently persist the very pollution being rejected. Revert to whatever
    // the agent already had instead of leaving the raw request in place.
    if (requestedOperator) {
      nextMetadata.operatorLabel = readStringValue(currentMetadata?.operatorLabel)
      nextMetadata.operatorCallsign = readStringValue(currentMetadata?.operatorCallsign)
    }
    return
  }
  nextMetadata.operatorLabel = requestedOperator
  nextMetadata.operatorCallsign = requestedOperator
  const currentDisplayName = readStringValue(nextMetadata.displayName)
  if (!currentDisplayName || isOperatorCallsignLike(currentDisplayName) || isPollutedCallsignShape(currentDisplayName)) {
    nextMetadata.displayName = requestedOperator
  }
}

export function paneTitleDisplayName(title: string): string {
  return title.trim().split(/\s+/)[0] || ''
}

// formatPaneTitle leads every pane title with the display name, and paneTitleDisplayName reads it
// back as the pane's identity token — so a stored title that still names the old label is not
// cosmetic drift, it is a wrong identity claim on that pane. Rewrite only the leading token and
// keep the role/model/work badges the last sync wrote. Returns null when there is nothing stored
// to refresh or the label already agrees.
export function relabelPaneTitle(title: string | null | undefined, displayName: string): string | null {
  const current = readStringValue(title || undefined)
  const label = readStringValue(displayName)
  if (!current || !label) return null
  const [head, ...rest] = current.split(/\s+/)
  if (head === label) return null
  return [label, ...rest].join(' ')
}

export function pathIsWithinWorkspace(currentPath: string | undefined, workspacePath: string | undefined): boolean {
  const current = currentPath?.trim()
  const root = workspacePath?.trim()
  if (!current || !root) return false
  if (current === root) return true
  const normalizedRoot = root.endsWith('/') ? root : `${root}/`
  return current.startsWith(normalizedRoot)
}
