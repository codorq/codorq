export function normalizeWorkspaceId(workspaceId: string | null | undefined): string | undefined {
  const trimmed = workspaceId?.trim()
  if (!trimmed || trimmed === 'all') return undefined
  return trimmed
}

export function workspaceIdFromTopic(topic: string | null | undefined): string | undefined {
  const normalized = topic?.trim()
  if (!normalized) return undefined
  const match = normalized.match(/^workspace\/([^/]+)/)
  return normalizeWorkspaceId(match?.[1])
}

export function resolveTaskSelectionWorkspaceId(
  scopeWorkspaceId: string | null | undefined,
  topic: string | null | undefined
): string | undefined {
  return normalizeWorkspaceId(scopeWorkspaceId) || workspaceIdFromTopic(topic)
}

export function resolveTaskInspectorWorkspaceId(
  selectedWorkspaceId: string | null | undefined,
  taskWorkspaceId: string | null | undefined
): string | undefined {
  return normalizeWorkspaceId(selectedWorkspaceId) || normalizeWorkspaceId(taskWorkspaceId)
}
