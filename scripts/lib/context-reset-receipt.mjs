// One capture-log line per SessionStart reset observation (task dfc1d1b4). Only these keys are ever
// written: no transcript path, hook payload or command output, and reasons outside the known refusal
// codes collapse to `unrecognized` so free text cannot reach the log.
const RESET_REASONS = new Set([
  'caller_not_in_client_process',
  'identity_or_binding_mismatch',
  'missing_explicit_compact_boundary',
  'reset_event_not_matched_to_cycle',
  'reset_source_unreadable',
  'unsupported_native_reset',
  'missing_session_or_pane',
  'evidence_unavailable'
])

function token(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:%-]{1,128}$/.test(value) ? value : null
}

export function buildContextResetReceipt({ family, action, agentId, sessionId, tmuxPane, result, failure }) {
  const completedCount = Array.isArray(result?.completedCycleIds) ? result.completedCycleIds.length : 0
  const status = failure ? 'unavailable' : result?.ok === true ? 'observed' : 'refused'
  const reason = failure ?? (result?.ok === true ? null : result?.reason)
  return {
    trigger: 'session_start_reset',
    family: token(family),
    action: action === 'compact' || action === 'clear' ? action : null,
    status,
    reason: reason == null ? null : RESET_REASONS.has(reason) ? reason : 'unrecognized',
    completedCount,
    agentId: token(agentId),
    sessionId: token(sessionId),
    tmuxPane: token(tmuxPane)
  }
}
