import { DEFAULT_AGENT_HEARTBEAT_TTL_MS } from '../config.js'

export { DEFAULT_AGENT_HEARTBEAT_TTL_MS }

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

// The strict counterpart of isProcessAlive: only ESRCH proves the process is gone.
// isProcessAlive answers "may I assume it lives?" and so reports false for every
// errno it does not recognise; that is the safe default when the answer only
// withholds a refresh, but it is the wrong default when the answer expires an
// identity early. A pid we merely failed to probe must not be treated as a corpse.
export function isProcessDefinitelyDead(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

// A runtime session belongs to its recorded agent while that session's process runs, even after
// the agent row itself expired: an expired roster row is a bookkeeping state, the live process is
// the occupant. Treating only an active/idle row as the owner let a stale warm-start revive a
// different identity onto a running lead's session (task b4772936).
export function isSessionOccupantLive(
  occupant: { status?: string | null } | null | undefined,
  session: { status?: string | null; pid?: number | null } | null | undefined
): boolean {
  if (occupant && (occupant.status === 'active' || occupant.status === 'idle')) return true
  return session?.status === 'active' && isProcessAlive(session.pid)
}

// The exit reason the TTL sweep stamps on a heartbeat-gap expiry. It exists so a late or
// in-flight heartbeat cannot flip the row back to 'active' behind the sweep's back: without it
// the expiry leaves a session that is still revivable, and the identity ends up expired for
// workspace_my_work while the rebind guard still reads it as live.
export const HEARTBEAT_TTL_EXPIRED_EXIT_REASON = 'heartbeat-ttl-expired'

// The exit reason stamped when the bounded reaper proves a bound session's process died (ESRCH)
// while its pane binding may still recover through verified pane proof (recoverableAgentRuntimeSessionAsync).
export const BOUND_SESSION_PROCESS_DEAD_EXIT_REASON = 'bound-session-process-dead'

// Expiries that retire the identity without retiring the slot. A heartbeat gap is not evidence
// that the process is gone, only that it stopped talking, so the way back is a real
// re-registration — and until the reservation window ages out, the operator callsign stays with
// the ghost. Anything not listed here (a deliberate unregister, a supersession) frees the slot.
//
// 'rotate' belongs here alongside the heartbeat-gap case, not with the other deliberate exits:
// SUPERSEDED_EXIT_REASONS (register-identity-helpers.ts) already treats a bare 'rotate' exit as
// a resumable backend-id slot (a landed contract — see agent-prior-agent-id-and-exit-reason.test.ts),
// so the callsign reservation must agree, or the reclaim keeps its id while losing its name to
// whichever same-family peer registered in between (finding fb8982e2, task 4194ddc6).
//
// 'bound-session-process-dead' also belongs here while an unreplaced terminal binding remains:
// recoverableAgentRuntimeSessionAsync explicitly supports pane-proven recovery of reaped
// identities, so excluding it let concurrent registrations reuse the reaped owner's callsign.
export const REVIVABLE_EXIT_REASON_VALUES: readonly string[] = [
  HEARTBEAT_TTL_EXPIRED_EXIT_REASON,
  'rotate',
  BOUND_SESSION_PROCESS_DEAD_EXIT_REASON
]

export interface AgentLivenessInput {
  sessionPid?: number | null
  sessionUpdatedAt?: string | null
  agentUpdatedAt?: string | null
  hasLiveTerminalBinding?: boolean
  ttlMs?: number
  now?: number
}

export function computeAgentIsLive(input: AgentLivenessInput): boolean {
  if (typeof input.sessionPid === 'number' && input.sessionPid > 0) {
    if (isProcessAlive(input.sessionPid)) return true
    return input.hasLiveTerminalBinding === true
  }
  if (!input.sessionUpdatedAt) return input.hasLiveTerminalBinding === true
  const ttl = input.ttlMs ?? DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = (input.now ?? Date.now()) - ttl
  if (new Date(input.sessionUpdatedAt).getTime() > threshold) return true
  return input.hasLiveTerminalBinding === true
}

export interface AgentIdentityLivenessInput extends AgentLivenessInput {
  /** `agent_instances.status` of the identity being judged. */
  agentStatus?: string | null
  /** `sessions.status` of the session the identity is bound to, when one is known. */
  sessionStatus?: string | null
}

/**
 * Whether an agent identity is live *as an identity*, which is a stricter question than
 * computeAgentIsLive's "is there recent evidence of a running process". An expired record is not
 * live no matter how fresh its session evidence looks, and neither is a record whose bound session
 * has been detached.
 *
 * Every consumer that decides "may this identity still be treated as running" must go through
 * this one predicate. Splitting the question — a roster read judging the record, a rebind guard
 * judging only the session — is what produced the deadlock where workspace_my_work told an agent
 * to re-register and session_start refused because the same agent was still live.
 */
export function isAgentIdentityLive(input: AgentIdentityLivenessInput): boolean {
  if (input.agentStatus === 'expired') return false
  if (input.sessionStatus && input.sessionStatus !== 'active') return false
  return computeAgentIsLive(input)
}

export function computeAgentLivenessSignal(input: AgentLivenessInput): 'pid' | 'heartbeat' | 'stale' | 'stale_binding' {
  if (typeof input.sessionPid === 'number' && input.sessionPid > 0) {
    if (isProcessAlive(input.sessionPid)) return 'pid'
    return input.hasLiveTerminalBinding ? 'stale_binding' : 'stale'
  }
  if (!input.sessionUpdatedAt) return input.hasLiveTerminalBinding ? 'stale_binding' : 'stale'
  const ttl = input.ttlMs ?? DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = (input.now ?? Date.now()) - ttl
  if (new Date(input.sessionUpdatedAt).getTime() > threshold) return 'heartbeat'
  return input.hasLiveTerminalBinding ? 'stale_binding' : 'stale'
}
