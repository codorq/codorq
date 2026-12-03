import type { WorkspaceSummary } from '../types'

// The KPI strip describes the focused workspace inside a command view and the
// whole namespace only on the selection dashboard; a global aggregate under a
// workspace heading is exactly the scope leak the operator reported (75302ef9).
export function kpiSummariesForScope(
  summaries: readonly WorkspaceSummary[],
  focusedWorkspaceId: string | undefined
): WorkspaceSummary[] {
  if (!focusedWorkspaceId) return summaries.slice()
  return summaries.filter((summary) => summary.workspace.id === focusedWorkspaceId)
}
