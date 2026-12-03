import * as React from 'react'
import { projectTaskSnapshot } from '../../../src/core/task-metrics.js'
import { effectiveReleaseId, type HierarchyTask, type ReleaseFilter, type ReleaseSummary } from './releaseHelpers.js'

export const RELEASE_STATE_LABEL = { planned: 'Planned', active: 'Active', released: 'Released', cancelled: 'Cancelled' }

export function releaseScopeProgress(tasks: HierarchyTask[], filter: ReleaseFilter, asOf?: string) {
  const members = filter.kind === 'all' ? tasks : tasks.filter(task => effectiveReleaseId(tasks, task) === (filter.kind === 'backlog' ? null : filter.releaseId))
  const snapshot = projectTaskSnapshot(members, 90_000, asOf ? Date.parse(asOf) : Date.now())
  return { ...snapshot, percentage: snapshot.leafTotal ? Math.round(snapshot.recordedComplete * 100 / snapshot.leafTotal) : 0 }
}

export function ReleaseScopeBar({ asOf, releases, tasks, filter, loading, error, onRetry, onManage }: {
  asOf?: string
  releases: ReleaseSummary[]
  tasks: HierarchyTask[]
  filter: ReleaseFilter
  loading: boolean
  error: string
  onRetry: () => void
  onManage: () => void
}) {
  const release = filter.kind === 'release' ? releases.find(release => release.id === filter.releaseId) : undefined
  const name = filter.kind === 'all' ? 'All releases' : filter.kind === 'backlog' ? 'Backlog' : release?.name || 'Release unavailable'
  const progress = releaseScopeProgress(tasks, filter, asOf)
  return (
    <section className="release-scope-bar" aria-label="Current release scope">
      <div className="release-scope-summary">
        {loading ? <p className="muted" role="status">Loading releases…</p> : error ? (
          <div className="release-scope-error" role="alert">Releases unavailable. {error} <button onClick={onRetry}>Retry</button></div>
        ) : (
          <>
            <div className="release-scope-heading">
              <h3>{name}{release?.version && !name.toLocaleLowerCase().includes(release.version.toLocaleLowerCase()) ? ` (${release.version})` : ''}</h3>
              {release ? <span className={`status-badge release-state-${release.state}`}>{RELEASE_STATE_LABEL[release.state]}</span> : null}
            </div>
            <p className="muted release-scope-meta">
              {release ? `${release.executionMode === 'planning_only' ? 'Hold' : release.executionMode === 'selective' ? 'Selective' : release.executionMode === 'open' ? 'Open' : release.state === 'active' ? 'Open' : 'Hold'} · ${release.targetDate ? `Target ${release.targetDate}` : 'No target date'} · ` : ''}
              {progress.leafTotal ? `${progress.recordedComplete}/${progress.leafTotal} done · ${progress.percentage}% · ${progress.tested} tested · ${progress.deliveryProven} delivery-proven` : 'No executable tasks'}
            </p>
            <span className="release-scope-progress" role="progressbar" aria-valuenow={progress.percentage} aria-valuemin={0} aria-valuemax={100}
              aria-label={`${name} progress: ${progress.recordedComplete} of ${progress.leafTotal} executable leaves recorded complete; ${progress.deliveryProven} delivery-proven; ${progress.tested} tested`}>
              <span style={{ width: `${progress.percentage}%` }} />
            </span>
            {releases.length === 0 ? <p className="muted">No releases in this workspace yet.</p> : null}
          </>
        )}
      </div>
      <button type="button" className="secondary release-manage-trigger" onClick={onManage}>Manage releases</button>
    </section>
  )
}
