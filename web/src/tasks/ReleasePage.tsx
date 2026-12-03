import { useConfirm } from '../components'
import { projectTaskSnapshot } from '../../../src/core/task-metrics.js'
// React is imported explicitly for the node:test mounts; see ReleaseRail.tsx.
import * as React from 'react'
import {
  effectiveReleaseId,
  type HierarchyTask,
  type ReleaseExecutionMode,
  type ReleaseSummary
} from './releaseHelpers'

type Props = {
  asOf?: string
  release: ReleaseSummary
  releases: ReleaseSummary[]
  tasks: HierarchyTask[]
  /** Exact URL of the releases list this page belongs to, for the breadcrumb. */
  releasesHref: string
  onOpenReleases: () => void
  onReorder?: (orderedReleaseIds: string[]) => void
  reorderBusy?: boolean
  onUpdateExecutionMode?: (releaseId: string, mode: ReleaseExecutionMode) => void
}

const STATE_LABEL: Record<ReleaseSummary['state'], string> = {
  planned: 'Planned',
  active: 'Active',
  released: 'Released',
  cancelled: 'Cancelled'
}

// The reorder API requires the complete workspace order, so the swap happens over every release,
// including cancelled ones the rail may be hiding, rather than over a visible subset.
export function reorderedIds(all: ReleaseSummary[], releaseId: string, direction: -1 | 1): string[] {
  const ids = [...all].sort((left, right) => left.rank - right.rank).map((release) => release.id)
  const from = ids.indexOf(releaseId)
  const to = from + direction
  if (from === -1 || to < 0 || to >= ids.length) return ids
  const next = [...ids]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

/**
 * One release's page (task d8c29be5): its identity once, its leaf rollups, and the planning
 * controls that used to crowd every rail row. The controls keep their existing guards: a
 * confirmation for each execution-mode change and the full-order, revision-checked reorder.
 */
export function ReleasePage({ asOf, release, releases, tasks, releasesHref, onOpenReleases, onReorder, reorderBusy, onUpdateExecutionMode }: Props) {
  const members = tasks.filter((task) => effectiveReleaseId(tasks, task) === release.id)
  const snapshot = projectTaskSnapshot(members, 90_000, asOf ? Date.parse(asOf) : Date.now())
  const ordered = [...releases].sort((left, right) => left.rank - right.rank)
  const index = ordered.findIndex((candidate) => candidate.id === release.id)
  const showVersion = release.version && !release.name.toLocaleLowerCase().includes(release.version.toLocaleLowerCase())
  const { confirm, confirmDialog } = useConfirm()
  const editable = release.state !== 'released' && release.state !== 'cancelled'

  return (
    <section className="release-page" aria-labelledby={`release-page-title-${release.id}`}>
      <nav className="tasks-tab-breadcrumb" aria-label="Breadcrumb">
        <ol className="tasks-tab-breadcrumb-list">
          <li>
            <a
              className="tasks-tab-breadcrumb-link"
              href={releasesHref}
              onClick={(event) => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                event.preventDefault()
                onOpenReleases()
              }}
            >
              Releases
            </a>
          </li>
          <li><span className="tasks-tab-breadcrumb-current" aria-current="page">{release.name}</span></li>
        </ol>
      </nav>
      <div className="release-page-head">
        <h3 id={`release-page-title-${release.id}`} className="release-page-title" tabIndex={-1}>
          {release.name}
          {showVersion ? <span className="release-rail-version">{release.version}</span> : null}
        </h3>
        <span className={`status-badge release-state-${release.state}`}>{STATE_LABEL[release.state]}</span>
      </div>
      <p className="muted release-page-rollup">
        {snapshot.leafTotal
          ? `${snapshot.recordedComplete}/${snapshot.leafTotal} done · ${snapshot.tested} tested · ${snapshot.deliveryProven} delivery-proven`
          : 'No executable tasks'}
        {' · '}
        {release.targetDate ? `Target ${release.targetDate}` : 'No target date'}
      </p>
      {editable && (onUpdateExecutionMode || onReorder) ? (
        <div className="release-page-controls">
          {onUpdateExecutionMode ? (
            <label className="release-page-mode">
              <span>Execution mode</span>
              <select
                value={release.executionMode || (release.state === 'active' ? 'open' : 'planning_only')}
                disabled={reorderBusy}
                onChange={(event) => {
                  const nextMode = event.target.value as ReleaseExecutionMode
                  const confirmMsg = nextMode === 'planning_only'
                    ? `Halt queued work for ${release.name}? (planning-only)`
                    : nextMode === 'open'
                      ? `Release queued work for ${release.name}? (open)`
                      : `Set ${release.name} to selective execution?`
                  void confirm({ title: 'Change execution mode', message: confirmMsg, confirmLabel: 'Change mode' }).then((confirmed) => {
                    if (confirmed) onUpdateExecutionMode(release.id, nextMode)
                  })
                }}
              >
                <option value="open">Open</option>
                <option value="selective">Selective</option>
                <option value="planning_only">Hold</option>
              </select>
            </label>
          ) : null}
          {onReorder ? (
            <span className="release-page-reorder" role="group" aria-label={`Order of ${release.name}`}>
              <button
                type="button"
                disabled={reorderBusy || index <= 0}
                aria-label={`Move ${release.name} earlier`}
                onClick={() => onReorder(reorderedIds(releases, release.id, -1))}
              >
                Earlier
              </button>
              <button
                type="button"
                disabled={reorderBusy || index === -1 || index >= ordered.length - 1}
                aria-label={`Move ${release.name} later`}
                onClick={() => onReorder(reorderedIds(releases, release.id, 1))}
              >
                Later
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      {confirmDialog}
    </section>
  )
}
