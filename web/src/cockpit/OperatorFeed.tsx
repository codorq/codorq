import { useMemo, useState } from 'react'
import { useResource } from '../lib/useResource'
import { fetchJson, formatTs } from '../utils'
import { useToast } from '../useToast'
import type { SelectedEntity } from './types'
import { resolveTaskSelectionWorkspaceId } from './workspace-routing'
import { TaskReference } from './TaskReference'
import { isOperatorActionRoute } from '../../../src/shared-operator-action-routes.js'

type Props = {
  namespace: string
  scopeWorkspaceId?: string
  scopeWorkspaceIds?: ReadonlySet<string>
  onSelect: (entity: SelectedEntity) => void
  onOpenTask: (entity: SelectedEntity) => void
  onNavigate: (tab: any, route?: string) => void
}

interface FeedItem {
  sender: string
  message: string
  timestamp: string
  topic: string
  metadata?: {
    audience?: 'operator' | string
    kind?: 'status' | 'blocker' | 'handoff' | 'question' | 'approval' | string
    severity?: 'low' | 'medium' | 'high' | 'critical'
    taskId?: string
    sourceDisplayName?: string
    action?: {
      label: string
      route?: string
      payload?: Record<string, unknown>
    }
    approval?: {
      id: string
      resolved?: boolean
      status?: 'approved' | 'denied'
      decidedBy?: string
      decidedByKind?: 'operator_ui' | 'operator_cli' | 'agent' | 'system'
    }
  }
  // Set by the server on refused task writes (task 36c01e9f).
  refusal?: { class: 'integrity' | 'recoverable'; mutated: false; resolved: boolean; correctedAt?: string }
}

interface ActiveFeedItem extends FeedItem {
  alert: { key: string; supersededCount: number; taskStatus?: string }
}

interface FeedResponse {
  ok: boolean
  workspaceId: string | null
  // Current alerts: one per task/cause, still backed by the task's present state.
  active?: ActiveFeedItem[]
  activeCount?: number
  // Full audit history, newest first, paginated.
  items: FeedItem[]
  total?: number
}

type FeedRefusal = NonNullable<FeedItem['refusal']>

/** Readable kind labels: refusals by class, other kinds without raw enum underscores. */
export function feedKindLabel(kind?: string, refusal?: FeedRefusal): string {
  if (refusal) return refusal.class === 'integrity' ? 'Integrity refusal' : 'Workflow refusal'
  if (!kind) return 'Message'
  const words = kind.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function refusalSummary(refusal: FeedRefusal): string {
  const cause = refusal.class === 'integrity' ? "Refused: outside the agent's authority" : 'Refused: an agent tool error for the agent and lead to fix'
  return `${cause}; no change was made; ${refusal.resolved ? 'a matching correction was recorded.' : 'no matching correction recorded.'}`
}

export function OperatorFeed({ namespace, scopeWorkspaceId, scopeWorkspaceIds, onSelect, onNavigate, onOpenTask }: Props) {

  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const { addToast } = useToast()

  const params = new URLSearchParams({ namespace })
  if (scopeWorkspaceId) params.set('workspaceId', scopeWorkspaceId)

  const feed = useResource<FeedResponse>(
    `operator-feed:${namespace}:${scopeWorkspaceId ?? 'all'}`,
    () => fetchJson<FeedResponse>(`/api/operator-feed?${params.toString()}`),
    { refreshIntervalMs: 15_000, isEmpty: (response) => (response.active?.length ?? 0) === 0 }
  )

  const inScope = (item: FeedItem) => !scopeWorkspaceIds || scopeWorkspaceIds.has(resolveTaskSelectionWorkspaceId(undefined, item.topic) ?? '')
  const active = useMemo(() => (feed.data?.active ?? []).filter(inScope), [feed.data, scopeWorkspaceIds])
  const activeCount = scopeWorkspaceIds ? active.length : feed.data?.activeCount ?? active.length
  const history = useMemo(() => (feed.data?.items ?? []).filter(inScope), [feed.data, scopeWorkspaceIds])
  const historyTotal = scopeWorkspaceIds ? history.length : feed.data?.total ?? history.length
  const [showHistory, setShowHistory] = useState(false)

  const handleResolveApproval = async (approvalId: string, status: 'approved' | 'denied') => {
    setResolvingId(approvalId)
    try {
      const res = await fetch('/api/operator-actions/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approvalId,
          status,
          decidedBy: 'operator-feed-ui'
        })
      })
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        throw new Error(detail || `HTTP ${res.status}`)
      }
      addToast(`Approval ${status}`, 'success')
      feed.refresh()
    } catch (err) {
      addToast(`Failed to ${status === 'approved' ? 'approve' : 'deny'}: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setResolvingId(null)
    }
  }

  const getKindLabel = feedKindLabel

  const getSeverityBadgeClass = (severity?: string) => {
    switch (severity) {
      case 'critical': return 'feed-badge-critical'
      case 'high': return 'feed-badge-high'
      case 'medium': return 'feed-badge-medium'
      default: return 'feed-badge-low'
    }
  }

  const getCardClass = (kind?: string) => {
    switch (kind) {
      case 'blocker': return 'feed-card-blocker'
      case 'approval': return 'feed-card-approval'
      case 'question': return 'feed-card-question'
      case 'handoff': return 'feed-card-handoff'
      default: return 'feed-card-status'
    }
  }

  const renderCard = (item: FeedItem | ActiveFeedItem, index: number, section: 'active' | 'history') => {
          const kind = item.metadata?.kind
          const severity = item.metadata?.severity
          const taskId = item.metadata?.taskId
          const action = item.metadata?.action
          const actionRoute = isOperatorActionRoute(action?.route) && action?.label?.trim() ? action.route : undefined
          const approval = item.metadata?.approval
          const taskWorkspaceId = resolveTaskSelectionWorkspaceId(scopeWorkspaceId, item.topic)
          const alert = 'alert' in item ? item.alert : undefined

          return (
            <div
              key={`${section}-${item.timestamp}-${item.sender}-${index}`}
              className={`feed-card ${getCardClass(kind)}${section === 'history' ? ' feed-card-history' : ''}`}
              data-testid={`feed-card-${kind}`}
              data-feed-section={section}
            >
              <div className="feed-card-header">
                <span className={`feed-badge ${getSeverityBadgeClass(severity)}`}>
                  {getKindLabel(kind, item.refusal)}
                </span>
                {alert && alert.supersededCount > 0 && (
                  <span className="muted feed-superseded" title="Older alerts for the same task and cause are kept in history">
                    +{alert.supersededCount} earlier
                  </span>
                )}
                {alert?.taskStatus && <span className="muted feed-task-status">task {alert.taskStatus}</span>}
                <span className="feed-time muted" title={formatTs(item.timestamp)}>
                  {new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </span>
              </div>

              <div className="feed-card-body">
                {item.refusal ? (
                  <>
                    <p className="feed-message">{item.message.split('. Error: ')[0]}</p>
                    <p className="muted feed-refusal">{refusalSummary(item.refusal)}{item.refusal.correctedAt ? ` Correction recorded ${formatTs(item.refusal.correctedAt)}.` : ''}</p>
                    {item.message.includes('. Error: ') ? (
                      <details className="feed-refusal-detail">
                        <summary>Refusal details</summary>
                        <p>{item.message.split('. Error: ').slice(1).join('. Error: ')}</p>
                      </details>
                    ) : null}
                  </>
                ) : (
                  <p className="feed-message">{item.message}</p>
                )}
                {taskId && (
                  <div className="feed-task-link">
                    <span className="muted">Task: </span>
                    <TaskReference
                      taskId={taskId}
                      onOpen={() => onOpenTask({
                        kind: 'task',
                        id: taskId,
                        ...(taskWorkspaceId ? { workspaceId: taskWorkspaceId } : {}),
                        label: 'Related task'
                      })}
                    />
                  </div>
                )}
              </div>

              <div className="feed-card-footer">
                <div className="feed-meta-source">
                  <span className="muted">From: </span>
                  <strong className="feed-source-name">{item.metadata?.sourceDisplayName || item.sender}</strong>
                </div>

                {actionRoute && (
                  <button
                    className="feed-action-button button-primary"
                    onClick={() => {
                      onNavigate(actionRoute.split('/')[0], actionRoute)
                    }}
                  >
                    {action?.label}
                  </button>
                )}

                {approval && !approval.resolved && (
                  <div className="feed-approval-actions">
                    <button
                      className="feed-btn-approve"
                      disabled={resolvingId !== null}
                      onClick={() => handleResolveApproval(approval.id, 'approved')}
                    >
                      Approve
                    </button>
                    <button
                      className="feed-btn-deny"
                      disabled={resolvingId !== null}
                      onClick={() => handleResolveApproval(approval.id, 'denied')}
                    >
                      Deny
                    </button>
                  </div>
                )}

                {approval && approval.resolved && (
                  <span className="feed-resolved-badge muted">
                    Resolved: {approval.status}
                    {approval.decidedByKind ? ` · decided by ${approval.decidedByKind.replace('_', ' ')}${approval.decidedBy ? ` (${approval.decidedBy})` : ''}` : ''}
                  </span>
                )}
              </div>
            </div>
          )
  }

  return (
    <div className="operator-feed-spine">
      <div className="cockpit-pane-head">
        <h4>Operator Feed</h4>
        <div className="cockpit-pane-head-meta">
          {feed.status === 'loading'
            ? <span className="muted">Loading alerts…</span>
            : feed.status !== 'error' && (
              <>
                <span className="muted" data-testid="feed-active-count">{activeCount} active alert{activeCount === 1 ? '' : 's'}</span>
                <span className="muted">· {historyTotal} {scopeWorkspaceIds ? 'group items in loaded history' : 'in history'}</span>
              </>
            )}
        </div>
      </div>

      {feed.error && <p className="danger-text">{feed.error.message}</p>}
      {feed.status === 'loading' && <p className="muted">Loading operator feed…</p>}

      {feed.status === 'empty' && (
        <div className="feed-empty-container">
          <p className="muted cockpit-empty">No active operator alerts. All systems operational.</p>
        </div>
      )}

      <div className="feed-cards-container">
        {active.map((item, index) => renderCard(item, index, 'active'))}

        {historyTotal > 0 && (
          <section className="feed-history-section">
            <button
              className="operator-inbox-diagnostics-toggle"
              onClick={() => setShowHistory((v) => !v)}
              data-testid="feed-history-toggle"
            >
              <span>History</span>
              <span className="muted">{historyTotal}{showHistory ? ' ▾' : ' ▸'}</span>
            </button>
            {showHistory && history.map((item, index) => renderCard(item, index, 'history'))}
          </section>
        )}
      </div>
    </div>
  )
}
