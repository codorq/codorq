import { projectTaskSnapshot } from '../../../src/core/task-metrics.js'
// React is imported explicitly because these components are mounted in node:test through tsx, which
// resolves the root tsconfig (classic JSX runtime); web/tsconfig.json's automatic runtime applies to
// the Vite build only. Without it the mounted tests fail with "React is not defined".
import * as React from 'react'
import {
  effectiveReleaseId,
  type HierarchyTask,
  type ReleaseFilter,
  type ReleaseSummary
} from './releaseHelpers'

type Props = {
  asOf?: string
  releases: ReleaseSummary[]
  releasesLoading?: boolean
  releasesError?: string
  onRetry?: () => void
  tasks: HierarchyTask[]
  filter: ReleaseFilter
  onFilterChange: (filter: ReleaseFilter) => void
  showCancelled?: boolean
  onToggleCancelled?: () => void
}

const STATE_LABEL: Record<ReleaseSummary['state'], string> = {
  planned: 'Planned',
  active: 'Active',
  released: 'Released',
  cancelled: 'Cancelled'
}

function isSelected(filter: ReleaseFilter, key: string): boolean {
  if (filter.kind === 'release') return filter.releaseId === key
  return filter.kind === key
}

// Arrow keys move between the rail's tabs; Home and End jump to the ends. The rail is a tablist
// rather than a list of buttons because each entry filters the board beside it, which is what a
// screen reader needs to hear.
function focusSibling(event: React.KeyboardEvent<HTMLDivElement>) {
  const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
  if (!keys.includes(event.key)) return
  const rail = event.currentTarget
  const tabs = Array.from(rail.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  if (tabs.length === 0) return
  const index = tabs.findIndex((tab) => tab === document.activeElement)
  event.preventDefault()
  const next =
    event.key === 'Home' ? 0
      : event.key === 'End' ? tabs.length - 1
        : event.key === 'ArrowDown' ? (index + 1 + tabs.length) % tabs.length
          : (index - 1 + tabs.length) % tabs.length
  tabs[next]?.focus()
}


// A plain keyboard list (task d8c29be5): each entry names its release once and shows its rollup;
// execution mode, order and target date live on the release page.
export function ReleaseRail({ asOf, releases, releasesLoading, releasesError, onRetry, tasks, filter, onFilterChange, showCancelled, onToggleCancelled }: Props) {
  // Membership is inherited from the root, so a descendant carries no releaseId of its own. Counting
  // by the stored column alone silently drops exactly the leaves the progress bar is meant to
  // measure (finding c5b6e2c0).
  const membersOf = (releaseId: string | null) =>
    tasks.filter((task) => effectiveReleaseId(tasks, task) === releaseId)
  const backlogTasks = membersOf(null)
  const progressOf = (members: HierarchyTask[]) => {
    const snapshot = projectTaskSnapshot(members, 90_000, asOf ? Date.parse(asOf) : Date.now())
    return { ...snapshot, done: snapshot.recordedComplete, total: snapshot.leafTotal,
      percentage: snapshot.leafTotal ? Math.round(snapshot.recordedComplete * 100 / snapshot.leafTotal) : 0 }
  }
  const backlogProgress = progressOf(backlogTasks)
  const ordered = [...releases].sort((left, right) => left.rank - right.rank)
  const visible = ordered.filter((release) => release.state !== 'cancelled' || showCancelled)
  const cancelledCount = ordered.length - ordered.filter((release) => release.state !== 'cancelled').length
  const plannedReleases = ordered.filter((release) => release.state === 'planned')
  const releasedReleases = ordered.filter((release) => release.state === 'released')

  const entry = (
    key: string,
    label: string,
    meta: string,
    progress: ReturnType<typeof progressOf>,
    filterValue: ReleaseFilter,
    state?: ReleaseSummary['state'],
    version?: string,
    phaseTag?: string
  ) => (
    <button
      key={key}
      type="button"
      role="tab"
      aria-selected={isSelected(filter, key)}
      tabIndex={isSelected(filter, key) ? 0 : -1}
      className={`release-rail-entry ${isSelected(filter, key) ? 'is-selected' : ''}`}
      onClick={() => onFilterChange(filterValue)}
    >
      <span className="release-rail-heading">
        <span className="release-rail-name">{label}</span>
        {version && !label.toLocaleLowerCase().includes(version.toLocaleLowerCase()) ? (
          <span className="release-rail-version">{version}</span>
        ) : null}
      </span>
      {state ? <span className={`status-badge release-state-${state}`}>{STATE_LABEL[state]}</span> : null}
      {meta || phaseTag ? (
        <span className="muted release-rail-meta">
          {phaseTag ? (
            <span className={`release-rail-phase-tag ${phaseTag === 'Next' ? 'next' : phaseTag === 'Last Completed' ? 'completed' : ''}`}>
              {phaseTag}
            </span>
          ) : null}
          {meta ? <span>{meta}</span> : null}
        </span>
      ) : null}
      <span
        className="release-rail-progress"
        role="progressbar"
        aria-valuenow={progress.percentage}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${label}${version && !label.toLocaleLowerCase().includes(version.toLocaleLowerCase()) ? ` ${version}` : ''} progress: ${progress.done} of ${progress.total} executable leaves recorded complete; ${progress.deliveryProven} delivery-proven; ${progress.tested} tested`}
      >
        <span className="release-rail-progress-fill" style={{ width: `${progress.percentage}%` }} />
      </span>
      <span className="muted release-rail-count">{progress.total ? `${progress.done}/${progress.total} done · ${progress.tested} tested` : 'No executable tasks'}</span>
    </button>
  )

  return (
    <>
    <div className="release-rail" role="tablist" aria-orientation="vertical" aria-label="Releases" onKeyDown={focusSibling}>
      {releasesLoading ? <p className="muted release-rail-state" role="status">Loading releases…</p> : null}
      {releasesError ? (
        <div className="release-rail-state" role="alert">
          <span>Releases unavailable. {releasesError}</span>
          {onRetry ? <button type="button" onClick={onRetry}>Retry</button> : null}
        </div>
      ) : null}
      {entry('all', 'All', `${tasks.length} tasks`, progressOf(tasks), { kind: 'all' })}
      {entry('backlog', 'Backlog', `${backlogProgress.total} executable ${backlogProgress.total === 1 ? 'task' : 'tasks'}`, backlogProgress, { kind: 'backlog' })}
      {visible.map((release) => {
        const members = membersOf(release.id)
        // The state badge already says Active; the tag carries only sequence information.
        let phaseTag: string | undefined
        if (release.state === 'planned') {
          phaseTag = release.id === plannedReleases[0]?.id ? 'Next' : 'Later'
        } else if (release.state === 'released' && release.id === releasedReleases[releasedReleases.length - 1]?.id) {
          phaseTag = 'Last Completed'
        }
        return (
          <div className="release-rail-item" key={release.id}>
            {entry(
              release.id,
              release.name,
              '',
              progressOf(members),
              { kind: 'release', releaseId: release.id },
              release.state,
              release.version,
              phaseTag
            )}
          </div>
        )
      })}
      {cancelledCount > 0 && onToggleCancelled ? (
        <button type="button" className="release-rail-toggle" onClick={onToggleCancelled} aria-expanded={Boolean(showCancelled)}>
          {showCancelled ? 'Hide' : 'Show'} cancelled ({cancelledCount})
        </button>
      ) : null}
      {!releasesLoading && !releasesError && releases.length === 0 ? (
        <p className="muted release-rail-empty">No releases in this workspace yet.</p>
      ) : null}
    </div>
    </>
  )
}
