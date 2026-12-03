import type { TaskReviewFindingResolution, TaskReviewTimeline, TaskReviewTimelineEntry } from '../types'
import { formatTs } from '../utils'

type Props = {
  timeline: TaskReviewTimeline | null
  agentLabel?: (id: string) => string | undefined
}

const KIND_LABELS: Record<TaskReviewTimelineEntry['kind'], string> = {
  created: 'created',
  handoff: 'handoff',
  review_started: 'review',
  review_verdict: 'verdict',
  rework_started: 'rework',
  qa_started: 'qa',
  qa_verdict: 'qa',
  status: 'status',
  finding_opened: 'finding',
  finding_resolved: 'finding',
  qa_result: 'qa result',
  metadata_archived: 'archived'
}

const RESOLUTION_LABELS: Record<TaskReviewFindingResolution, string> = {
  open: 'still open',
  fixed: 'fixed',
  accepted_residual_risk: 'accepted as residual risk (not fixed)',
  rejected: 'rejected'
}

function roundHeading(round: number): string {
  return round === 0 ? 'Before first review' : `Review round ${round}`
}

function actorText(entry: TaskReviewTimelineEntry, agentLabel?: (id: string) => string | undefined): string | undefined {
  if (entry.actorAgentId) {
    const label = agentLabel?.(entry.actorAgentId)
    if (label) return label
  }
  return entry.actorLabel ?? entry.actorAgentId
}

export function ReviewTimelineSection({ timeline, agentLabel }: Props) {
  const entries = timeline?.entries ?? []
  const rounds = timeline?.rounds ?? 0
  const rows: Array<{ type: 'round'; round: number } | { type: 'entry'; entry: TaskReviewTimelineEntry }> = []
  let currentRound = -1
  for (const entry of entries) {
    if (entry.round !== currentRound) {
      currentRound = entry.round
      rows.push({ type: 'round', round: entry.round })
    }
    rows.push({ type: 'entry', entry })
  }

  return (
    <details className="task-inspector-section" open={entries.length > 0}>
      <summary>Review timeline ({rounds} {rounds === 1 ? 'round' : 'rounds'})</summary>
      {entries.length === 0
        ? <p className="muted">No review history recorded yet.</p>
        : (
          <ol className="task-inspector-timeline">
            {rows.map((row) => row.type === 'round'
              ? (
                <li key={`round:${row.round}`} className="task-inspector-timeline-round">{roundHeading(row.round)}</li>
                )
              : (
                <li
                  key={row.entry.id}
                  className={[
                    'task-inspector-timeline-entry',
                    `timeline-kind-${row.entry.kind}`,
                    row.entry.finding ? `timeline-resolution-${row.entry.finding.resolution}` : '',
                    row.entry.qa ? `timeline-outcome-${row.entry.qa.outcome}` : ''
                  ].filter(Boolean).join(' ')}
                >
                  <div className="task-inspector-timeline-head">
                    <span className={`task-inspector-timeline-kind timeline-kind-${row.entry.kind}`}>{KIND_LABELS[row.entry.kind]}</span>
                    <strong>{row.entry.title}</strong>
                    {row.entry.finding && (
                      <span className={`severity-badge severity-${row.entry.finding.severity}`}>{row.entry.finding.severity}</span>
                    )}
                    {row.entry.finding?.blocking === true && <span className="severity-badge severity-high">blocking</span>}
                    <span className="muted">{formatTs(row.entry.at)}</span>
                    {row.entry.approximateAt && <span className="muted-badge">approximate</span>}
                    {actorText(row.entry, agentLabel) && <span className="muted">· {actorText(row.entry, agentLabel)}</span>}
                  </div>
                  {row.entry.finding && (
                    <div className="task-inspector-timeline-detail">
                      Finding state: {RESOLUTION_LABELS[row.entry.finding.resolution]}
                    </div>
                  )}
                  {row.entry.evidence && (row.entry.evidence.branch || row.entry.evidence.commit) && (
                    <div className="muted task-inspector-mono-small">
                      {[row.entry.evidence.branch, row.entry.evidence.commit].filter(Boolean).join(' @ ')}
                    </div>
                  )}
                  {row.entry.qa?.failingChecks && row.entry.qa.failingChecks.length > 0 && (
                    <div className="task-inspector-timeline-detail">Failing: {row.entry.qa.failingChecks.join(', ')}</div>
                  )}
                  {row.entry.detail && <div className="task-inspector-timeline-detail">{row.entry.detail}</div>}
                </li>
                ))}
          </ol>
          )}
    </details>
  )
}
