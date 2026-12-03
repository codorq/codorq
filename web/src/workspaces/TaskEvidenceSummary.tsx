import * as React from 'react'
import { projectTaskEventMetrics, type TaskSnapshotMetrics } from '../../../src/core/task-metrics.js'
import { formatTs } from '../utils.js'

type Props = {
  snapshot: TaskSnapshotMetrics | null
  eventMetrics: ReturnType<typeof projectTaskEventMetrics> | null
  scopeLabel: string
  loading: boolean
  failed?: boolean
  onRetry: () => void
}
const duration = (ms: number) => `${(ms / 3_600_000).toFixed(1)} h`

export function TaskEvidenceSummary({ snapshot, eventMetrics, scopeLabel, loading, failed = false, onRetry }: Props) {
  if (!snapshot) return <p className="muted" role="status" data-testid="scope-metrics-loading">
    {loading ? `Loading metrics for ${scopeLabel}…` : failed ? `Could not load metrics for ${scopeLabel}.` : `Metrics have not been returned for ${scopeLabel}.`}
    {!loading && failed && <> <button onClick={onRetry}>Retry</button></>}
  </p>
  const empty = eventMetrics && !eventMetrics.cycle.sample && !eventMetrics.review.sample && !eventMetrics.qa.sample
  const excluded = eventMetrics && eventMetrics.cycle.excluded + eventMetrics.review.excluded + eventMetrics.qa.excluded
  const rate = (metric: NonNullable<Props['eventMetrics']>['review'], stage: string) =>
    metric.percent !== undefined ? `${metric.percent}%` : metric.excluded ? `No complete ${stage} histories` : `No ${stage} outcomes`
  return <section className="task-evidence-summary" aria-label={`${scopeLabel} task evidence`} data-testid="task-evidence-summary">
    {loading ? <p className="muted" role="status">Loading lifecycle metrics for {scopeLabel}…</p>
      : failed ? <p role="status">Could not load lifecycle metrics for {scopeLabel}. <button onClick={onRetry}>Retry</button></p>
        : !eventMetrics ? <p className="muted">Lifecycle history was not returned for {scopeLabel}; 7-day metrics cannot be calculated.</p>
          : <>
            {empty ? <p className="muted" data-testid="event-metrics-empty">
              {scopeLabel}: {excluded
                ? 'No complete lifecycle samples in the last 7 days. Recorded histories are incomplete and excluded.'
                : 'No completed cycles, review outcomes or QA outcomes in the last 7 days.'}
            </p> : <dl className="task-event-metrics" aria-label={`${scopeLabel} lifecycle metrics for the last 7 days`}>
              <div><dt>Recorded completion cycle median / p90</dt><dd>{eventMetrics.cycle.medianMs !== undefined && eventMetrics.cycle.p90Ms !== undefined
                ? `${duration(eventMetrics.cycle.medianMs)} / ${duration(eventMetrics.cycle.p90Ms)}`
                : eventMetrics.cycle.excluded ? 'No complete cycle histories' : 'No completed cycles'}</dd></div>
              <div><dt>Review first pass</dt><dd>{rate(eventMetrics.review, 'review')}</dd></div>
              <div><dt>QA first pass</dt><dd>{rate(eventMetrics.qa, 'QA')}</dd></div>
            </dl>}
            <p className="muted">{scopeLabel}: {formatTs(eventMetrics.windowStart)} to {formatTs(eventMetrics.asOf)}. Current scope membership; incomplete lifecycle histories excluded.</p>
            <dl className="task-event-metrics" aria-label="Lifecycle samples and excluded histories">
                <div><dt>Completion cycles</dt><dd>{eventMetrics.cycle.sample} samples · {eventMetrics.cycle.excluded} excluded</dd></div>
                <div><dt>Review outcomes</dt><dd>{eventMetrics.review.passed}/{eventMetrics.review.sample} first passes · {eventMetrics.review.excluded} excluded</dd></div>
                <div><dt>QA outcomes</dt><dd>{eventMetrics.qa.passed}/{eventMetrics.qa.sample} first passes · {eventMetrics.qa.excluded} excluded</dd></div>
            </dl>
            <details className="task-metric-note">
              <summary>Lifecycle metric definitions · last 7 days</summary>
              <p>Status transition events. Cycle starts at first implementation claim and ends at recorded completion. Review and QA rates count first passes over complete histories.</p>
              <p>Token consumption, cost and utilization unavailable. Context pressure is a snapshot, not consumption.</p>
            </details>
          </>}
  </section>
}
