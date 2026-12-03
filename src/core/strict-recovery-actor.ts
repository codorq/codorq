export interface StrictRecoveryTransportService {
  getRuntimeSessionByMcpTransportIdAsync(
    transportSessionId: string
  ): Promise<{ sessionId: string; agentId: string; workspaceId: string } | null>
  getRuntimeSessionByIdAsync(
    runtimeSessionId: string
  ): Promise<{ sessionId: string; agentId: string; workspaceId: string } | null>
  getMcpTransportSessionIdForRuntimeSessionAsync(runtimeSessionId: string): Promise<string | null>
}

/**
 * Strict fail-closed transport/occupant resolver for `task_recover_source_worktree`.
 * Propagates revalidation errors and rejects unbound, missing-transport, or ambiguous bindings.
 */
export async function resolveStrictTransportLeadActorForRecovery(
  service: StrictRecoveryTransportService,
  input: {
    sessionId: string | undefined
    workspaceId: string
    boundRuntimeSessionId?: string | undefined
    claimedActorAgentId?: string | undefined
    transportRevalidationFailed?: boolean
  }
): Promise<string> {
  if (input.transportRevalidationFailed) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_TRANSPORT_REVALIDATION_FAILED')
  }
  const sessionId = input.sessionId?.trim()
  if (!sessionId) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_UNBOUND_ACTOR')
  }
  const persisted = await service.getRuntimeSessionByMcpTransportIdAsync(sessionId)
  if (!persisted?.agentId) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_UNBOUND_ACTOR')
  }
  if (input.boundRuntimeSessionId) {
    const [boundSession, currentTransport] = await Promise.all([
      service.getRuntimeSessionByIdAsync(input.boundRuntimeSessionId),
      service.getMcpTransportSessionIdForRuntimeSessionAsync(input.boundRuntimeSessionId)
    ])
    if (!currentTransport || currentTransport !== sessionId) {
      throw new Error('SOURCE_WORKTREE_RECOVERY_ACTOR_AMBIGUOUS')
    }
    if (!boundSession || boundSession.sessionId !== persisted.sessionId || boundSession.agentId !== persisted.agentId) {
      throw new Error('SOURCE_WORKTREE_RECOVERY_ACTOR_AMBIGUOUS')
    }
  }
  if (persisted.workspaceId !== input.workspaceId) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_CURRENT_LEAD_REQUIRED')
  }
  if (input.claimedActorAgentId && input.claimedActorAgentId !== persisted.agentId) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_ACTOR_MISMATCH')
  }
  return persisted.agentId
}
