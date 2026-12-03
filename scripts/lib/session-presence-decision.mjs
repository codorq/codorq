export const PRESENCE_DECISION_REGISTER = 'register'
export const PRESENCE_DECISION_SHORT_CIRCUIT = 'short_circuit'

const ALWAYS_REGISTER_SOURCES = new Set(['startup', 'clear'])

export function decidePresenceMode({ source, cachedState, checkLiveness, currentTmuxPane, heartbeatDaemonAlive } = {}) {
  if (typeof source === 'string' && ALWAYS_REGISTER_SOURCES.has(source)) {
    return PRESENCE_DECISION_REGISTER
  }
  if (!cachedState || typeof cachedState !== 'object') {
    return PRESENCE_DECISION_REGISTER
  }
  if (typeof cachedState.registrationId !== 'string' || !cachedState.registrationId.trim()) {
    return PRESENCE_DECISION_REGISTER
  }
  if (typeof cachedState.agentId !== 'string' || !cachedState.agentId.trim()) {
    return PRESENCE_DECISION_REGISTER
  }
  if (typeof cachedState.workspaceId !== 'string' || !cachedState.workspaceId.trim()) {
    return PRESENCE_DECISION_REGISTER
  }
  // SessionEnd writes this before capture starts. If final cleanup was interrupted and the state
  // file survived, a fresh SessionStart must never short-circuit on the still-running heartbeat
  // daemon and leave the deliberately expired identity non-dispatchable.
  if (cachedState.sessionEndClosing) {
    return PRESENCE_DECISION_REGISTER
  }
  const cachedTmuxPane = typeof cachedState.tmuxPane === 'string' && cachedState.tmuxPane.trim()
    ? cachedState.tmuxPane.trim()
    : null
  const liveTmuxPane = typeof currentTmuxPane === 'string' && currentTmuxPane.trim()
    ? currentTmuxPane.trim()
    : null
  if (cachedTmuxPane && liveTmuxPane && cachedTmuxPane !== liveTmuxPane) {
    return PRESENCE_DECISION_REGISTER
  }
  // A healthy row with a dead heartbeat daemon must NOT short-circuit: the row only
  // looks healthy because it has not aged past the TTL yet, and nothing will refresh
  // it once the agent idles. undefined means the caller did not measure (older
  // callers, tests) and keeps the previous behavior.
  if (heartbeatDaemonAlive === false) {
    return PRESENCE_DECISION_REGISTER
  }
  if (typeof checkLiveness === 'function' && !checkLiveness(cachedState)) {
    return PRESENCE_DECISION_REGISTER
  }
  return PRESENCE_DECISION_SHORT_CIRCUIT
}
