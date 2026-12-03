import { useMemo, type RefObject } from 'react'
import { useResource } from '../lib/useResource'
import { fetchJson, formatTs } from '../utils'
import type { WorkspaceSummary } from '../types'
import type { AttentionResponse, AttentionSignal } from './types'
import { activateOnEnterOrSpace } from '../a11y'
import { BoundedListFooter, useBoundedList } from '../shared/boundedList'

export const WORKSPACE_MATRIX_PAGE_SIZE = 25

type SummariesResponse = {
  ok: boolean
  namespace: string
  summaries: WorkspaceSummary[]
}

type Props = {
  workspaceIds?: ReadonlySet<string>
  scopeLabel?: string
  namespace: string
  selectedWorkspaceId?: string
  attention: AttentionResponse | undefined
  onOpenWorkspace: (workspaceId: string) => void
}

function alertCountFor(workspaceId: string, signals: AttentionSignal[] | undefined): number {
  if (!signals) return 0
  return signals.filter((s) => s.workspaceId === workspaceId).length
}

export function WorkspaceMatrix({ namespace, selectedWorkspaceId, attention, onOpenWorkspace, workspaceIds, scopeLabel }: Props) {
  const { data, status, error, refresh } = useResource<SummariesResponse>(
    `cockpit-summaries:${namespace}`,
    () => fetchJson<SummariesResponse>(`/api/workspaces/summaries?namespace=${encodeURIComponent(namespace)}`),
    { refreshIntervalMs: 60_000, isEmpty: (response) => response.summaries.length === 0 }
  )

  const rows = useMemo(() => {
    const summaries = data?.namespace === namespace ? data.summaries : []
    return summaries.filter(summary => !workspaceIds || workspaceIds.has(summary.workspace.id)).sort((a, b) => {
      const aTs = a.metrics?.lastEvidenceAt ? Date.parse(a.metrics.lastEvidenceAt) : 0
      const bTs = b.metrics?.lastEvidenceAt ? Date.parse(b.metrics.lastEvidenceAt) : 0
      return bTs - aTs
    })
  }, [data, namespace, workspaceIds])
  const list = useBoundedList(`workspace-matrix:${namespace}:${scopeLabel ?? "all"}`, rows.length, WORKSPACE_MATRIX_PAGE_SIZE)
  // Summaries come from one request, so one stamp covers the table; the oldest is the honest one.
  const asOf = rows.reduce<string | undefined>((oldest, summary) => {
    const stamp = summary.metrics?.asOf
    return stamp && (!oldest || Date.parse(stamp) < Date.parse(oldest)) ? stamp : oldest
  }, undefined)

  return (
    <div className="cockpit-workspace-matrix">
      <div className="cockpit-pane-head">
        <h4>{scopeLabel ?? 'All workspaces'}</h4>
        <div className="cockpit-pane-head-meta">
          <span className="muted">{scopeLabel ? 'group members in this namespace' : 'global view'}</span>
          {status !== 'loading' && status !== 'error' && <span className="muted">{rows.length}</span>}
          {asOf && <span className="muted">As of {formatTs(asOf)}</span>}
          <button className="cockpit-icon-btn" onClick={refresh} title="Refresh">↻</button>
        </div>
      </div>

      {error && <p className="danger-text">{error.message}</p>}
      {(status === 'loading' || (data && data.namespace !== namespace)) && <p className="muted">Loading workspaces…</p>}

      {(status === 'empty' || (status === 'ready' && rows.length === 0)) && data?.namespace === namespace && (
        <p className="muted cockpit-empty">{scopeLabel ? 'No group members in this namespace.' : 'No workspaces in this namespace.'}</p>
      )}

      {rows.length > 0 && (
        <div className="cockpit-matrix-scroll" role="region" aria-label="Workspace execution matrix" tabIndex={0}>
        <table className="cockpit-matrix-table">
          <thead>
            <tr>
              <th>Title</th>
              <th>Status</th>
              <th>Lead</th>
              <th>Live</th>
              <th>Execution evidence</th>
              <th>Last work evidence</th>
              <th>Alerts</th>
            </tr>
          </thead>
          <tbody ref={list.containerRef as RefObject<HTMLTableSectionElement>}>
            {rows.slice(0, list.visible).map((summary, index) => {
              const ws = summary.workspace
              const alerts = alertCountFor(ws.id, attention?.signals)
              const isSelected = selectedWorkspaceId === ws.id
              const metrics = summary.metrics
              const idle = metrics && metrics.executing + metrics.stalled + metrics.awaitingEvidence + metrics.unobserved === 0
              return (
                <tr
                  key={ws.id}
                  className={`cockpit-matrix-row${isSelected ? ' cockpit-matrix-row-selected' : ''}`}
                  role="button"
                  tabIndex={0}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onOpenWorkspace(ws.id)}
                  onKeyDown={(event) => activateOnEnterOrSpace(event, () => onOpenWorkspace(ws.id))}
                  {...list.itemProps(index)}
                >
                  <td>{ws.title}</td>
                  <td><span className={`status-pill status-${ws.status}`}>{ws.status}</span></td>
                  <td>
                    {ws.leadState === 'locked' && ws.leadAgentId
                      ? <code className="cockpit-mono-small">{ws.leadAgentId}</code>
                      : <span className="muted">{ws.leadState}</span>}
                  </td>
                  <td>{summary.agentCount}</td>
                  <td>{!metrics ? 'Unavailable' : idle ? <span className="muted">Idle</span> : <>
                    <span>{metrics.executing} executing · {metrics.stalled} stalled</span>
                    {metrics.awaitingEvidence + metrics.unobserved > 0 && (
                      <small className="muted task-metric-detail">{metrics.awaitingEvidence} awaiting evidence · {metrics.unobserved} unobserved</small>
                    )}
                  </>}</td>
                  <td className="muted">{metrics?.lastEvidenceAt ? formatTs(metrics.lastEvidenceAt) : 'Unavailable'}</td>
                  <td>
                    {alerts > 0
                      ? <span className="cockpit-alerts-badge">{alerts}</span>
                      : <span className="muted">—</span>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        </div>
      )}
      <BoundedListFooter list={list} noun="workspaces" />
    </div>
  )
}
