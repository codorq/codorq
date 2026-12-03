export interface TaskEventActorIdentity {
  displayName?: string | null
  roles?: readonly string[] | null
}

export function formatTaskEventActorLabel(
  actor: TaskEventActorIdentity | null | undefined,
  actorAgent?: string | null,
  actorAgentId?: string | null
): string {
  const displayName = actor?.displayName?.trim() || ''
  if (displayName) {
    const roles = (actor?.roles ?? []).filter((value): value is string => typeof value === 'string' && value.length > 0)
    return roles.length > 0 ? `${displayName} [${roles.join(', ')}]` : displayName
  }
  if (actorAgentId) return actorAgentId
  if (actorAgent) return actorAgent
  return 'system'
}
