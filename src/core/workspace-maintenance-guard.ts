// Maintenance-mode admission for agent registration.
//
// `paused` and `draining` exist to stop NEW work and NEW participants entering a workspace. They
// were also stopping an existing participant from recovering its own identity, which produced a
// dead end: pausing is exactly what a lead does before it goes quiet, going quiet is what expires
// it, and a lead whose instance has expired then cannot re-register to recover while the pause it
// set is still in force. Reclaiming an identity that the workspace already knows about is not a
// new participant, so it is admitted.

export interface MaintenanceRegistrationRequest {
  workspaceStatus: string
  // Continuity signals the caller passed. Either one means "I already exist here".
  priorAgentId?: string | null
  sessionId?: string | null
}

export interface MaintenanceRegistrationDecision {
  allowed: boolean
  /** Set only when refused; names the way out instead of dead-ending. */
  error?: string
}

export function isMaintenanceStatus(status: string): boolean {
  return status === 'paused' || status === 'draining'
}

export function decideMaintenanceRegistration(
  workspaceId: string,
  request: MaintenanceRegistrationRequest
): MaintenanceRegistrationDecision {
  if (!isMaintenanceStatus(request.workspaceStatus)) return { allowed: true }
  const reclaims = Boolean(request.priorAgentId?.trim()) || Boolean(request.sessionId?.trim())
  if (reclaims) return { allowed: true }
  return {
    allowed: false,
    error:
      `Workspace ${workspaceId} is in maintenance mode (${request.workspaceStatus}). ` +
      'New agent registration is blocked. An existing agent may still recover its own identity by ' +
      'passing priorAgentId and sessionId, or by calling session_start to revive its session.'
  }
}
