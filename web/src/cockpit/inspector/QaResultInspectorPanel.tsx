import { useResource } from '../../lib/useResource'
import { fetchJson, formatTs } from '../../utils'
import type { QaResult } from '../../types'

type QaResultsResponse = {
  ok: boolean
  results?: QaResult[]
}

type Props = {
  resultId: string
  workspaceId?: string
  taskId?: string
}

export function QaResultInspectorPanel({ resultId, workspaceId, taskId }: Props) {
  const cacheKey = `cockpit-qa:${workspaceId ?? '-'}:${taskId ?? '-'}:${resultId}`
  const enabled = Boolean(workspaceId)
  const { data, status, error, refresh } = useResource<QaResultsResponse>(
    cacheKey,
    () => {
      const qs = new URLSearchParams({ workspaceId: workspaceId! })
      if (taskId) qs.set('taskId', taskId)
      return fetchJson<QaResultsResponse>(`/api/qa/results?${qs.toString()}`)
    },
    {
      enabled,
      isEmpty: (response) => !(response.results ?? []).some((result) => result.id === resultId)
    }
  )

  const result = (data?.results ?? []).find((r) => r.id === resultId)

  return (
    <div className="cockpit-inspector-panel">
      <div className="cockpit-pane-head">
        <h4>QA result</h4>
        {enabled && (
          <button className="cockpit-icon-btn" onClick={refresh} title="Refresh">↻</button>
        )}
      </div>

      {!workspaceId && <p className="muted">workspaceId missing — cannot load QA result details.</p>}
      {error && <p className="danger-text">{error.message}</p>}
      {enabled && status === 'loading' && <p className="muted">Loading…</p>}
      {enabled && status === 'empty' && (
        <p className="muted">QA result <code className="cockpit-mono-small">{resultId}</code> not found in workspace.</p>
      )}

      {result && (
        <>
          <dl className="cockpit-inspector-dl">
            <dt className="muted">Outcome</dt>
            <dd><span className={`status-pill status-${result.outcome === 'pass' ? 'done' : 'qa_failed'}`}>{result.outcome}</span></dd>
            <dt className="muted">Author</dt>
            <dd><code className="cockpit-mono-small">{result.agentId}</code></dd>
            <dt className="muted">Created</dt>
            <dd>{formatTs(result.createdAt)}</dd>
            <dt className="muted">Result ID</dt>
            <dd><code className="cockpit-mono-small">{result.id}</code></dd>
          </dl>

          {result.executedChecks && result.executedChecks.length > 0 && (
            <details className="cockpit-inspector-expander" open>
              <summary className="muted">Executed checks ({result.executedChecks.length})</summary>
              <ul className="cockpit-inspector-list">
                {result.executedChecks.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </details>
          )}

          {result.failingChecks && result.failingChecks.length > 0 && (
            <details className="cockpit-inspector-expander" open>
              <summary className="muted">Failing checks ({result.failingChecks.length})</summary>
              <ul className="cockpit-inspector-list danger-text">
                {result.failingChecks.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </details>
          )}

          {result.notes && (
            <details className="cockpit-inspector-expander">
              <summary className="muted">Notes</summary>
              <pre className="cockpit-inspector-pre">{result.notes}</pre>
            </details>
          )}
        </>
      )}
    </div>
  )
}
