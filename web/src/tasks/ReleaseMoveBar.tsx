// React is imported explicitly because these components are mounted in node:test through tsx, which
// resolves the root tsconfig (classic JSX runtime); web/tsconfig.json's automatic runtime applies to
// the Vite build only. Without it the mounted tests fail with "React is not defined".
import * as React from 'react'
import {
  describeMoveSelection,
  validateMoveSelection,
  type HierarchyTask,
  type ReleaseSummary
} from './releaseHelpers'

type Props = {
  tasks: HierarchyTask[]
  releases: ReleaseSummary[]
  selectedRootIds: string[]
  targetReleaseId: string | null
  onTargetChange: (releaseId: string | null) => void
  onConfirm: (options: { acknowledgeActiveWork: boolean }) => void
  onClearSelection: () => void
  busy?: boolean
  conflict?: { message: string; staleTaskIds: string[] } | null
  onReload?: () => void
}

/**
 * The bulk-move surface. It is a toolbar rather than a drag target on purpose: every action here is
 * reachable from the keyboard, which is one of the task's acceptance criteria.
 *
 * It refuses locally for the same reasons the server refuses, so the operator sees which selection
 * is the problem before a request is spent; a released release is offered but disabled rather than
 * hidden, so its immutability is visible rather than mysterious.
 */
export function ReleaseMoveBar({
  tasks,
  releases,
  selectedRootIds,
  targetReleaseId,
  onTargetChange,
  onConfirm,
  onClearSelection,
  busy,
  conflict,
  onReload
}: Props) {
  const selection = describeMoveSelection(tasks, selectedRootIds)
  const validation = validateMoveSelection(tasks, selectedRootIds, { releases, targetReleaseId })
  const hasActiveWork = selection.activeWorkTaskIds.length > 0
  const targetLabel = targetReleaseId
    ? releases.find((release) => release.id === targetReleaseId)?.name || 'release'
    : 'Backlog'

  if (selectedRootIds.length === 0 && !conflict) return null

  return (
    <div className="release-move-bar" role="region" aria-label="Bulk release move">
      {conflict ? (
        <div className="release-move-conflict" role="alert">
          <strong>{conflict.message}</strong>
          {conflict.staleTaskIds.length > 0 ? (
            <span className="muted"> Stale: {conflict.staleTaskIds.join(', ')}</span>
          ) : null}
          {onReload ? (
            <button type="button" onClick={onReload}>Reload</button>
          ) : null}
        </div>
      ) : null}

      {selectedRootIds.length > 0 ? (
        <>
          <span className="release-move-summary">
            {selection.summaries} summar{selection.summaries === 1 ? 'y' : 'ies'} and {selection.tasks} task
            {selection.tasks === 1 ? '' : 's'} selected
          </span>

          <label className="release-move-target">
            Move to
            <select
              value={targetReleaseId ?? ''}
              onChange={(event) => onTargetChange(event.target.value === '' ? null : event.target.value)}
              disabled={busy}
            >
              <option value="">Backlog</option>
              {releases.map((release) => (
                <option key={release.id} value={release.id} disabled={release.state === 'released'}>
                  {release.name}{release.state === 'released' ? ' (locked)' : ''}
                </option>
              ))}
            </select>
          </label>

          {hasActiveWork ? (
            <p className="release-move-warning" role="status">
              {selection.activeWorkTaskIds.length} selected task
              {selection.activeWorkTaskIds.length === 1 ? ' is' : 's are'} being worked on right now. Moving
              membership does not stop the work or change any assignment.
            </p>
          ) : null}

          {!validation.ok ? (
            <p className="release-move-error" role="alert">
              {validation.reason === 'CHILD_RELEASE_DIVERGENCE'
                ? 'A child cannot move on its own — select its summary instead.'
                : 'A released release is locked: its scope cannot change in either direction.'}
            </p>
          ) : null}

          <button
            type="button"
            className="release-move-confirm"
            disabled={busy || !validation.ok}
            onClick={() => onConfirm({ acknowledgeActiveWork: hasActiveWork })}
          >
            {busy ? 'Moving…' : `Move to ${targetLabel}`}
          </button>
          <button type="button" onClick={onClearSelection} disabled={busy}>Clear selection</button>
        </>
      ) : null}
    </div>
  )
}
