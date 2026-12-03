import * as React from 'react'
import { SidePanel, useConfirm } from '../components.js'
import { RELEASE_STATE_LABEL } from './ReleaseScopeBar.js'
import { reorderedIds } from './releaseHelpers.js'
import { type ReleaseExecutionMode, type ReleaseSummary } from './releaseHelpers.js'

export function ReleaseManagePanel({ open, onClose, releases, loading, error, mutationError, onRetry, showCancelled, onToggleCancelled, busy, onReorder, onUpdateExecutionMode }: {
  open: boolean
  onClose: () => void
  releases: ReleaseSummary[]
  loading: boolean
  mutationError?: string
  error: string
  onRetry: () => void
  showCancelled: boolean
  onToggleCancelled: () => void
  busy: boolean
  onReorder: (ids: string[]) => void
  onUpdateExecutionMode: (id: string, mode: ReleaseExecutionMode) => void
}) {
  const { confirm, confirmDialog } = useConfirm()
  const ordered = [...releases].sort((a, b) => a.rank - b.rank)
  const cancelledCount = releases.filter(release => release.state === 'cancelled').length
  return (
    <SidePanel open={open} title="Manage releases" onClose={onClose} manageFocus>
      {mutationError ? <div role="alert">Release change failed. {mutationError} <button onClick={onRetry}>Reload releases</button></div> : null}
      <p className="muted">Change release order and execution mode. Choose the task scope with Release beside the workspace picker.</p>
      {loading ? <p role="status">Loading releases…</p> : error ? (
        <div role="alert">Releases unavailable. {error} <button onClick={onRetry}>Retry</button></div>
      ) : (
        <>
          {cancelledCount > 0 ? <button className="secondary" aria-expanded={showCancelled} onClick={onToggleCancelled}>{showCancelled ? 'Hide' : 'Show'} cancelled ({cancelledCount})</button> : null}
          {ordered.length === 0 ? <p className="muted">No releases in this workspace yet.</p> : null}
          <ul className="release-manage-list">
            {ordered.filter(release => release.state !== 'cancelled' || showCancelled).map(release => {
              const index = ordered.findIndex(candidate => candidate.id === release.id)
              const editable = release.state !== 'released' && release.state !== 'cancelled'
              return (
                <li key={release.id}>
                  <div className="release-scope-heading"><h4>{release.name}</h4><span className={`status-badge release-state-${release.state}`}>{RELEASE_STATE_LABEL[release.state]}</span></div>
                  <p className="muted">{release.targetDate ? `Target ${release.targetDate}` : 'No target date'}</p>
                  {editable ? (
                    <div className="release-manage-controls">
                      <label>Execution mode for {release.name}
                        <select value={release.executionMode || (release.state === 'active' ? 'open' : 'planning_only')} disabled={busy} onChange={event => {
                          const select = event.currentTarget
                          const mode = select.value as ReleaseExecutionMode
                          const action = mode === 'planning_only' ? 'Halt queued work' : mode === 'open' ? 'Release queued work' : 'Use selective execution'
                          void confirm({ title: 'Change execution mode', message: `${action} for ${release.name}?`, confirmLabel: 'Change mode' }).then(confirmed => {
                            select.focus()
                            if (confirmed) onUpdateExecutionMode(release.id, mode)
                          })
                        }}>
                          <option value="open">Open</option><option value="selective">Selective</option><option value="planning_only">Hold</option>
                        </select>
                      </label>
                      <div role="group" aria-label={`Order of ${release.name}`}>
                        <button disabled={busy || index <= 0} aria-label={`Move ${release.name} earlier`} onClick={() => onReorder(reorderedIds(releases, release.id, -1))}>Earlier</button>
                        <button disabled={busy || index >= ordered.length - 1} aria-label={`Move ${release.name} later`} onClick={() => onReorder(reorderedIds(releases, release.id, 1))}>Later</button>
                      </div>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </>
      )}
      {confirmDialog}
    </SidePanel>
  )
}
