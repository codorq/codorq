import * as React from 'react'

export type WorkspaceListState = 'loading' | 'ready' | 'unavailable'

// "No active workspaces" is a claim about loaded data; before the list arrives, or after it failed,
// the panel says so instead (task 0f351781).
export function WorkspaceListNotice({ state, count }: { state: WorkspaceListState; count: number }) {
  if (state === 'loading') return <p className="muted" role="status">Loading workspaces…</p>
  if (state === 'unavailable') return <p className="danger-text" role="alert">Workspaces could not be loaded, so per-workspace settings are unavailable. Use Refresh to try again.</p>
  return count === 0 ? <p className="muted">No active workspaces.</p> : null
}
