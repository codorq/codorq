import type { NamespaceAgentEntry } from '../types.js'

export function reconcileAgentList(
  current: NamespaceAgentEntry[],
  updated: NamespaceAgentEntry
): NamespaceAgentEntry[] {
  return current.map((agent) => {
    if (agent.id === updated.id) return updated
    if (updated.isLead && agent.workspaceId === updated.workspaceId && agent.isLead) {
      return { ...agent, isLead: false, leadState: undefined }
    }
    return agent
  })
}

export function reconcileSelectedAgent(
  current: NamespaceAgentEntry | null,
  updated: NamespaceAgentEntry
): NamespaceAgentEntry | null {
  if (!current) return current
  if (current.id === updated.id) return updated
  if (updated.isLead && current.workspaceId === updated.workspaceId && current.isLead) {
    return { ...current, isLead: false, leadState: undefined }
  }
  return current
}
