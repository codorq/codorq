import type { WorkspaceRecord, WorkspaceSummary } from '../types.js'

export function workspaceHasLiveWork(workspace: WorkspaceRecord, summary?: WorkspaceSummary): boolean {
  if (workspace.status !== 'active' || !summary || summary.agentCount === 0) return false
  const counts = summary.taskCounts
  return counts.inProgress + (counts.reviewInProgress ?? 0) + (counts.qaInProgress ?? 0) > 0
}
