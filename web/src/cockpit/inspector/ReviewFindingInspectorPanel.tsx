import { useState } from 'react'
import { useResource } from '../../lib/useResource'
import { fetchJson, formatTs } from '../../utils'
import type { ReviewFinding } from '../../types'
import { useToast } from '../../useToast'

type FindingsResponse = {
  ok: boolean
  findings?: ReviewFinding[]
}

type Props = {
  findingId: string
  workspaceId?: string
  taskId?: string
}

export function ReviewFindingInspectorPanel({ findingId, workspaceId, taskId }: Props) {
  const { addToast } = useToast()
  const [busyStatus, setBusyStatus] = useState<ReviewFinding['status'] | null>(null)
  const cacheKey = `cockpit-finding:${workspaceId ?? '-'}:${taskId ?? '-'}:${findingId}`
  const enabled = Boolean(workspaceId)
  const { data, status, error, refresh } = useResource<FindingsResponse>(
    cacheKey,
    () => {
      const qs = new URLSearchParams({ workspaceId: workspaceId! })
      if (taskId) qs.set('taskId', taskId)
      return fetchJson<FindingsResponse>(`/api/reviews/findings?${qs.toString()}`)
    },
    {
      enabled,
      isEmpty: (response) => !(response.findings ?? []).some((finding) => finding.id === findingId)
    }
  )

  const finding = (data?.findings ?? []).find((f) => f.id === findingId)
  const statusOptions: ReviewFinding['status'][] = ['open', 'accepted', 'fixed', 'rejected']

  const updateStatus = async (status: ReviewFinding['status']) => {
    if (!finding || busyStatus || status === finding.status) return
    setBusyStatus(status)
    try {
      await fetchJson('/api/reviews/findings/update', {
        method: 'POST',
        body: { id: finding.id, status }
      })
      addToast(`Finding marked ${status}.`, 'success')
      void refresh()
    } catch (err) {
      addToast(`Finding update failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setBusyStatus(null)
    }
  }

  return (
    <div className="cockpit-inspector-panel">
      <div className="cockpit-pane-head">
        <h4>Review finding</h4>
        {enabled && (
          <button className="cockpit-icon-btn" onClick={refresh} title="Refresh">↻</button>
        )}
      </div>

      {!workspaceId && <p className="muted">workspaceId missing — cannot load finding details.</p>}
      {error && <p className="danger-text">{error.message}</p>}
      {enabled && status === 'loading' && <p className="muted">Loading…</p>}
      {enabled && status === 'empty' && (
        <p className="muted">Finding <code className="cockpit-mono-small">{findingId}</code> not found in workspace.</p>
      )}

      {finding && (
        <>
          <h5 className="cockpit-inspector-title">{finding.title}</h5>
          <dl className="cockpit-inspector-dl">
            <dt className="muted">Severity</dt>
            <dd><span className={`status-pill severity-${finding.severity}`}>{finding.severity}</span></dd>
            <dt className="muted">Category</dt>
            <dd>{finding.category}</dd>
            <dt className="muted">Status</dt>
            <dd><span className={`status-pill status-${finding.status}`}>{finding.status}</span></dd>
            <dt className="muted">Author</dt>
            <dd><code className="cockpit-mono-small">{finding.authorAgentId}</code></dd>
            {finding.filePath && (
              <>
                <dt className="muted">File</dt>
                <dd><code className="cockpit-mono-small">{finding.filePath}{finding.line ? `:${finding.line}` : ''}</code></dd>
              </>
            )}
            <dt className="muted">Updated</dt>
            <dd>{formatTs(finding.updatedAt)}</dd>
            <dt className="muted">Finding ID</dt>
            <dd><code className="cockpit-mono-small">{finding.id}</code></dd>
          </dl>

          <div className="cockpit-action-panel">
            <div className="cockpit-action-head">
              <div>
                <strong>Status actions</strong>
                <p className="muted cockpit-action-reason">Route the finding without leaving the signal inspector.</p>
              </div>
              <span className={`status-pill status-${finding.status}`}>{finding.status}</span>
            </div>
            <div className="cockpit-finding-status-actions">
              {statusOptions.map((status) => (
                <button
                  key={status}
                  className={status === finding.status ? 'primary compact' : 'secondary compact'}
                  disabled={Boolean(busyStatus) || status === finding.status}
                  onClick={() => void updateStatus(status)}
                >
                  {busyStatus === status ? 'Updating…' : status}
                </button>
              ))}
            </div>
          </div>

          {finding.detail && (
            <details className="cockpit-inspector-expander" open>
              <summary className="muted">Detail</summary>
              <pre className="cockpit-inspector-pre">{finding.detail}</pre>
            </details>
          )}

          {finding.proposedFix && (
            <details className="cockpit-inspector-expander">
              <summary className="muted">Proposed fix</summary>
              <pre className="cockpit-inspector-pre">{finding.proposedFix}</pre>
            </details>
          )}
        </>
      )}
    </div>
  )
}
