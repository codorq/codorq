// Lead continuity guard.
//
// Lead is an operational RESPONSIBILITY, not just a role string on an agent row.
// The authoritative "this session is the operator-assigned lead" signal is the
// workspace lead pointer (`workspaces.lead_agent_id` + locked/stale_locked state),
// which survives ordinary agent re-registration. After a restart or compaction an
// agent can re-register with worker-only roles (e.g. `dev`); without a guard the
// reclaimed agent row silently loses its `lead` role and the session degrades to a
// worker even though the workspace still designates it lead. These pure helpers
// detect that condition, repair the role set, and pick a role-aware automated-wake
// directive so a lead wakes into fleet-orchestration rather than worker self-resume.

// Automated-wake marker for LEAD sessions. The lead-specific semantics live in
// scheduler metadata and lead role guidance; the terminal nudge uses the documented
// codorq-wake: prefix (docs/agents/AGENT_GUIDELINES.md:164) so agents without
// conversation history can interpret it.
export const LEAD_AUTOMATED_WAKE_PROMPT = 'codorq-wake: lead'

export interface LeadIdentitySignals {
  // Roles currently resolved for the session/agent.
  roles?: readonly string[] | null
  // The agent row's own is_lead flag (may be stale/false after a downgrade).
  isLeadFlag?: boolean | null
  // The agent IS the workspace lead per the authoritative workspace pointer
  // (lead_agent_id === this agent && lead_state locked/stale_locked). Survives
  // ordinary re-registration, so it is the strongest signal.
  isWorkspaceLead?: boolean | null
}

// True when the session must behave as lead, by any authoritative signal.
export function isLeadIdentity(signals: LeadIdentitySignals): boolean {
  if (signals.isWorkspaceLead) return true
  if (signals.isLeadFlag) return true
  return Array.isArray(signals.roles) && signals.roles.includes('lead')
}

export interface RestoreLeadRolesResult {
  roles: string[]
  repaired: boolean
  reason: string | null
}

// If the session is the operator-assigned lead (by workspace pointer or a locked
// is_lead flag) but its resolved roles omit `lead`, restore `lead` at the front.
// Pure: returns the (possibly repaired) role list plus whether a repair happened.
export function restoreLeadRoles(
  roles: readonly string[] | null | undefined,
  signals: { isWorkspaceLead?: boolean | null; isLeadFlag?: boolean | null }
): RestoreLeadRolesResult {
  const current = Array.isArray(roles) ? roles.filter((r) => typeof r === 'string' && r.trim()) : []
  const mustLead = Boolean(signals.isWorkspaceLead) || Boolean(signals.isLeadFlag)
  if (!mustLead || current.includes('lead')) {
    return { roles: [...current], repaired: false, reason: null }
  }
  return {
    roles: ['lead', ...current],
    repaired: true,
    reason: signals.isWorkspaceLead
      ? 'workspace_lead_pointer_role_downgrade'
      : 'locked_is_lead_flag_role_downgrade'
  }
}

export interface LeadRoleContinuityGap {
  droppedLead: boolean
  priorAgentId: string | null
  priorRoles: string[]
  resolvedRoles: string[]
  reason: string | null
}

// Detect the case restoreLeadRoles cannot repair: a reclaimed predecessor DID hold the `lead`
// role, the resolved role set does not, and the workspace pointer no longer designates it — so
// there is no authoritative signal left to restore from.
//
// This is deliberately a DETECTOR, not a second repair path. Repairing from the predecessor's
// own row is exactly what finding a090ca0e forbids, because a stale registration record must
// not be able to resurrect lead and silently move the workspace lock. The role can only come
// back once the lock does (task acd7f7d8).
//
// Detection still matters on its own, because the failure was invisible. A successor that reads
// its own roles before re-registering — the documented way to avoid dropping roles — reads the
// ALREADY degraded value, echoes it back, and cements the loss as roleSource 'explicit',
// destroying the evidence it was ever anything else. Nothing in the surfaced data distinguishes
// "predecessor instance of me" from "different agent sharing my displayName". A pane cannot fix
// that from inside; it needs the runtime to say what it lost (task 4e2e4c1e).
export function detectLeadRoleContinuityGap(input: {
  priorAgentId?: string | null
  priorRoles?: readonly string[] | null
  resolvedRoles?: readonly string[] | null
  isWorkspaceLead?: boolean | null
}): LeadRoleContinuityGap {
  const priorRoles = (input.priorRoles ?? []).filter((r): r is string => typeof r === 'string' && !!r.trim())
  const resolvedRoles = (input.resolvedRoles ?? []).filter((r): r is string => typeof r === 'string' && !!r.trim())
  const droppedLead = priorRoles.includes('lead') &&
    !resolvedRoles.includes('lead') &&
    !input.isWorkspaceLead
  return {
    droppedLead,
    priorAgentId: input.priorAgentId ?? null,
    priorRoles: [...priorRoles],
    resolvedRoles: [...resolvedRoles],
    reason: droppedLead ? 'lead_role_lost_with_released_lock' : null
  }
}

// Pick the automated-wake directive for a session. Lead sessions get the
// orchestration-first directive; everyone else gets the provided worker prompt.
export function selectAutomatedWakePrompt(signals: LeadIdentitySignals, workerPrompt: string): string {
  return isLeadIdentity(signals) ? LEAD_AUTOMATED_WAKE_PROMPT : workerPrompt
}

// ---------------------------------------------------------------------------
// Register-time lead election — the DOCUMENTED EXCEPTION to the rule that the
// workspace lead lock changes only via workspace_claim_lead / workspace_clear_lead
// (finding 2d549352, task a090ca0e; see docs/architecture/EXECUTION_MODEL.md).
//
// agent_register may elect a lead in exactly two sanctioned cases, both decided
// here so the SQLite and Postgres register paths cannot drift:
//
// 1. reclaimed-existing-lock — a warm reclaim of the agent that ALREADY holds the
//    lead, either locked or provisional under its own id. This reflects existing
//    state; it cannot move the lock to a different agent. A provisional self-reclaim
//    confirms the lock as locked, because a provisional lead that is never confirmed
//    displaces itself on every register and loses the lock on the next heartbeat
//    lapse (only locked degrades to the recoverable stale_locked).
// 2. explicit-claim-if-missing — the request explicitly lists the 'lead' role AND
//    sets claimLeadIfMissing, no other active lead exists, the workspace is not
//    stale_locked, no foreign provisional lead is within its grace window, and the
//    operator gate is not active. After the operator gate times out unanswered,
//    the election is additionally restricted to capability tier >= 3 and is
//    recorded with the 'operator-timeout-fallback' trigger.
//
// Everything else is refused: registration never implicitly grants lead. Elections
// always land as 'provisional' (operator can still override); only case 1 retains
// 'locked'. Every election is recorded in lead_transitions by the caller.
// ---------------------------------------------------------------------------

export const LEAD_OPERATOR_GATE_TIMEOUT_MS = 5 * 60 * 1000
// A foreign provisional lead elected within this window must not be displaced.
export const PROVISIONAL_LEAD_GRACE_MS = 120_000

export type RegisterLeadElectionPath = 'reclaimed-existing-lock' | 'explicit-claim-if-missing'

export interface RegisterLeadElectionInput {
  rolesToPersist: readonly string[]
  reclaimed: { id: string; isLead: boolean; leadState: string | null } | null
  claimLeadIfMissing: boolean
  hasOtherActiveLead: boolean
  workspace: {
    leadAgentId: string | null
    leadState: string | null
    updatedAt: string
    leadGateOpenedAt: string | null
  }
  leadClaimTier: number
  nowMs: number
}

export interface RegisterLeadElectionResult {
  isLead: boolean
  leadState: 'locked' | 'provisional' | null
  electionPath: RegisterLeadElectionPath | null
  transitionTrigger: 'implicit-register' | 'operator-timeout-fallback'
  transitionReason: string
}

export function decideRegisterLeadElection(input: RegisterLeadElectionInput): RegisterLeadElectionResult {
  const reclaimedId = input.reclaimed?.id ?? null
  const isProvisionalWithinGrace =
    input.workspace.leadState === 'provisional' &&
    input.workspace.leadAgentId !== null &&
    input.workspace.leadAgentId !== reclaimedId &&
    input.nowMs - new Date(input.workspace.updatedAt).getTime() < PROVISIONAL_LEAD_GRACE_MS

  const leadGateOpenedAtMs = input.workspace.leadGateOpenedAt ? Date.parse(input.workspace.leadGateOpenedAt) : 0
  const leadGateAgeMs = leadGateOpenedAtMs > 0 ? input.nowMs - leadGateOpenedAtMs : null
  const leadGateActive = leadGateAgeMs !== null && leadGateAgeMs < LEAD_OPERATOR_GATE_TIMEOUT_MS
  const leadGateTimedOut = leadGateAgeMs !== null && leadGateAgeMs >= LEAD_OPERATOR_GATE_TIMEOUT_MS
  const leadFallbackAllowed = !leadGateActive && (!leadGateTimedOut || input.leadClaimTier >= 3)

  const reclaimedHoldsLock = input.reclaimed?.isLead === true && input.reclaimed.leadState === 'locked'
  // A provisional lead re-registering under its own id is the confirmation the provisional state
  // was waiting for, so it reclaims the lock as locked instead of being re-elected. Re-election
  // returned 'provisional' every time, so the same agent displaced itself on every register and
  // then lost the lock outright on the next heartbeat lapse — only 'locked' degrades to the
  // recoverable 'stale_locked'. This grants nothing the workspace had not already recorded for
  // this exact agent, and the operator override paths are unchanged.
  const reclaimedIsRecordedProvisionalLead =
    reclaimedId !== null &&
    input.workspace.leadAgentId === reclaimedId &&
    input.workspace.leadState === 'provisional' &&
    !input.hasOtherActiveLead
  const reclaimsOwnLead = reclaimedHoldsLock || reclaimedIsRecordedProvisionalLead
  const explicitClaimAllowed =
    input.claimLeadIfMissing &&
    !input.hasOtherActiveLead &&
    input.workspace.leadState !== 'stale_locked' &&
    !isProvisionalWithinGrace &&
    leadFallbackAllowed

  const isLead = input.rolesToPersist.includes('lead') && (reclaimsOwnLead || explicitClaimAllowed)
  const reclaimsProvisional = isLead && reclaimedIsRecordedProvisionalLead && !reclaimedHoldsLock
  const transitionTrigger = leadGateTimedOut && !reclaimsOwnLead
    ? 'operator-timeout-fallback' as const
    : 'implicit-register' as const
  const transitionReason = reclaimsProvisional
    ? 'Provisional lead confirmed its own lock on re-registration.'
    : (leadGateTimedOut && !reclaimsOwnLead
        ? 'Operator gate timed out; sufficiently capable agent claimed missing lead.'
        : (input.workspace.leadState === 'provisional'
            ? 'Provisional lead grace period expired; displaced inactive provisional during agent registration.'
            : 'No active lead was present during agent registration.'))

  return {
    isLead,
    leadState: isLead && reclaimsOwnLead ? 'locked' : (isLead ? 'provisional' : null),
    electionPath: isLead ? (reclaimsOwnLead ? 'reclaimed-existing-lock' : 'explicit-claim-if-missing') : null,
    transitionTrigger,
    transitionReason
  }
}

export interface SameSessionLeadResumeInput {
  sessionStartSource: unknown
  sessionId: string | null | undefined
  reclaimed: { id: string; sessionId?: string | null; status?: string | null; exitReason?: string | null; isLead?: boolean | null } | null
  workspaceLeadAgentId: string | null | undefined
  workspaceLeadState: string | null | undefined
  hasOtherActiveLead: boolean
  /** Newest first. */
  recentLeadTransitions: Array<{ trigger?: string | null; prevLeadAgentId?: string | null; prevLeadState?: string | null; newLeadAgentId?: string | null }>
}

// Claude Code runs SessionEnd before a resume, and that hook cannot know a resume follows, so the
// lead's clean exit clears the workspace lock seconds before the same session comes back in the
// same pane. That is continuity, not departure (task ee65963c). It is provable only when the
// SessionStart source is resume, the reclaimed row is this very session's own clean exit and still
// records itself as lead, and every lead transition since that exit is it clearing this agent, so
// nobody has held the lock since. SessionEnd unregisters more than once and each repeat records a
// missing -> missing clear, so the state to restore comes from the clear that released the lock.
// Returns the lead state to restore, or null. Anything weaker keeps the a090ca0e rule: never
// resurrect lead from a stale row.
export const LEAD_RESUME_RESTORED_REASON = 'Same-session resume restored its own lead after the clean exit that cleared it.'

export function sameSessionLeadResumeState(input: SameSessionLeadResumeInput): 'locked' | 'provisional' | null {
  const reclaimed = input.reclaimed
  const continuous = input.sessionStartSource === 'resume' &&
    !!input.sessionId &&
    !!reclaimed &&
    reclaimed.sessionId === input.sessionId &&
    reclaimed.status === 'expired' &&
    reclaimed.exitReason === 'exit' &&
    reclaimed.isLead === true &&
    !input.workspaceLeadAgentId &&
    input.workspaceLeadState === 'missing' &&
    !input.hasOtherActiveLead
  if (!continuous) return null
  if (!input.recentLeadTransitions.length) return null
  for (const transition of input.recentLeadTransitions) {
    if (transition.trigger !== 'cleared' || transition.prevLeadAgentId !== reclaimed.id || transition.newLeadAgentId) return null
    if (transition.prevLeadState && transition.prevLeadState !== 'missing') return transition.prevLeadState === 'locked' ? 'locked' : 'provisional'
  }
  return 'provisional'
}
