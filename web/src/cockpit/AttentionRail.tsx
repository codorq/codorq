import { useMemo, useState } from 'react'
import { useResource } from '../lib/useResource'
import { fetchJson } from '../utils'
import { activateOnEnterOrSpace } from '../a11y'
import { useToast } from '../useToast'
import { useConfirm } from '../components'
import { buildAttentionSignalActions, taskStatusActionTaskId, type AttentionSignalAction } from './attention-actions'
import {
  AttentionResponse,
  AttentionSignal,
  AttentionCategory,
  AttentionSeverity,
  CATEGORY_LABELS,
  SEVERITY_RANK,
  SelectedEntity,
  STALE_MS,
  VERY_STALE_MS,
  formatRelativeAge
} from './types'
import { signalToSelectedEntity } from './signal-routing'
import { clipRowConclusion } from './operator-inbox'
import { TaskReference } from './TaskReference'
import { attentionSignalTaskId } from './task-reference'

type Props = {
  namespace: string
  scopeWorkspaceId?: string
  selectedEntity: SelectedEntity
  searchTerm?: string
  onSelect: (entity: SelectedEntity, signal: AttentionSignal) => void
  onOpenTask: (entity: SelectedEntity) => void
}

function severityClass(sev: AttentionSeverity): string {
  switch (sev) {
    case 'critical': return 'attention-sev-critical'
    case 'high': return 'attention-sev-high'
    case 'medium': return 'attention-sev-medium'
    default: return 'attention-sev-low'
  }
}

export function AttentionRail({ namespace, scopeWorkspaceId, selectedEntity, searchTerm, onSelect, onOpenTask }: Props) {
  const params = new URLSearchParams({ namespace })
  if (scopeWorkspaceId) params.set('workspaceId', scopeWorkspaceId)
  const url = `/api/attention?${params.toString()}`

  const { data, status, error, refresh } = useResource<AttentionResponse>(
    `attention:${namespace}:${scopeWorkspaceId ?? 'all'}`,
    () => fetchJson<AttentionResponse>(url),
    { refreshIntervalMs: 30_000, isEmpty: (response) => response.signals.length === 0 }
  )

  const [collapsed, setCollapsed] = useState<Set<AttentionCategory>>(new Set())
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const [acknowledgedSignals, setAcknowledgedSignals] = useState<Set<string>>(new Set())
  const { addToast } = useToast()
  const { confirm, confirmDialog } = useConfirm()

  const handleResolveApproval = async (approvalId: string, status: 'approved' | 'denied') => {
    setResolvingId(approvalId)
    try {
      const res = await fetch('/api/operator-actions/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approvalId, status, decidedBy: 'attention-rail-ui' })
      })
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        throw new Error(detail || `HTTP ${res.status}`)
      }
      addToast(`Approval ${status}`, 'success')
      refresh()
    } catch (err) {
      addToast(`Failed to ${status === 'approved' ? 'approve' : 'deny'}: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setResolvingId(null)
    }
  }

  const normalizedSearch = (searchTerm || '').trim().toLowerCase()
  const filteredSignals = useMemo(() => {
    const signals = (data?.signals ?? []).filter((signal) => !acknowledgedSignals.has(signal.id))
    if (!normalizedSearch) return signals
    return signals.filter((signal) => {
      const haystack = [
        signal.subject.label,
        signal.subject.id,
        signal.taskId,
        signal.subject.kind,
        signal.category,
        signal.severity,
        signal.workspaceTitle,
        signal.workspaceId,
        signal.reason,
        signal.primaryAction?.label
      ].filter(Boolean).join(' ').toLowerCase()
      return haystack.includes(normalizedSearch)
    })
  }, [data?.signals, normalizedSearch, acknowledgedSignals])

  const handleAttentionAction = async (signal: AttentionSignal, action: AttentionSignalAction) => {
    if (action.disabledReason) return
    const actionId = `${signal.id}:${action.key}`
    setBusyActionId(actionId)
    try {
      if (action.kind === 'open') {
        onSelect(signalToSelectedEntity(signal), signal)
        return
      }
      if (action.kind === 'capacity-clear') {
        // Asked before sent, and re-read afterwards: the suppression lives in workspace metadata,
        // so the only proof it is gone is the next attention read, not the button's own success.
        if (!(await confirm({
          title: 'Resume autonomous dispatch',
          message: action.confirmMessage,
          confirmLabel: 'Resume dispatch'
        }))) return
        await fetchJson(
          `/api/agents/${encodeURIComponent(action.agentId)}/capacity-clear?workspaceId=${encodeURIComponent(signal.workspaceId)}`,
          { method: 'POST' }
        )
        addToast(action.successMessage, 'success')
        refresh()
        return
      }
      if (action.kind === 'acknowledge') {
        setAcknowledgedSignals((current) => {
          const next = new Set(current)
          next.add(signal.id)
          return next
        })
        addToast(action.successMessage, 'success')
        return
      }
      if (action.kind === 'task-status') {
        const taskId = taskStatusActionTaskId(signal, action)
        if (!taskId) throw new Error('Task id is unavailable for this signal.')
        await fetchJson('/api/tasks/update', {
          method: 'POST',
          body: {
            id: taskId,
            status: action.targetStatus,
            metadata: action.metadata
          }
        })
        addToast(action.successMessage, 'success')
        refresh()
        return
      }
      await fetchJson('/api/channels/post', {
        method: 'POST',
        body: {
          topic: action.topic,
          workspaceId: signal.workspaceId,
          sender: 'cockpit-attention',
          message: action.message
        }
      })
      addToast(action.successMessage, 'success')
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusyActionId(null)
    }
  }

  const grouped = useMemo(() => {
    const groups = new Map<AttentionCategory, AttentionSignal[]>()
    for (const sig of filteredSignals) {
      const list = groups.get(sig.category) ?? []
      list.push(sig)
      groups.set(sig.category, list)
    }
    return Array.from(groups.entries()).sort((a, b) => {
      const aSev = Math.max(...a[1].map((s) => SEVERITY_RANK[s.severity]))
      const bSev = Math.max(...b[1].map((s) => SEVERITY_RANK[s.severity]))
      return bSev - aSev
    })
  }, [filteredSignals])

  const totalSignals = data?.signals?.length ?? 0
  const visibleSignals = filteredSignals.length

  const isSelected = (signal: AttentionSignal) =>
    selectedEntity?.kind === signal.subject.kind && selectedEntity?.id === signal.subject.id

  return (
    <div className="cockpit-attention-rail">
      {confirmDialog}
      <div className="cockpit-pane-head">
        <h4>Attention</h4>
        <div className="cockpit-pane-head-meta">
          {status !== 'loading' && status !== 'error' && (
            <span className="muted" data-testid="attention-rail-count">
              {visibleSignals === totalSignals ? totalSignals : `${visibleSignals} of ${totalSignals}`}
            </span>
          )}
          <button className="cockpit-icon-btn" onClick={refresh} title="Refresh">↻</button>
        </div>
      </div>

      {error && <p className="danger-text">{error.message}</p>}

      {status === 'loading' && <p className="muted">Loading attention…</p>}

      {status === 'empty' && (
        <p className="muted cockpit-empty">No signals. All clear.</p>
      )}

      {status === 'ready' && !error && totalSignals > 0 && visibleSignals === 0 && (
        <p className="muted cockpit-empty">No signals match this filter.</p>
      )}

      <div className="cockpit-attention-groups">
        {grouped.map(([category, signals]) => {
          const isCollapsed = collapsed.has(category)
          return (
            <div key={category} className="cockpit-attention-group">
              <button
                className="cockpit-attention-group-head"
                onClick={() => {
                  setCollapsed((prev) => {
                    const next = new Set(prev)
                    if (next.has(category)) next.delete(category)
                    else next.add(category)
                    return next
                  })
                }}
              >
                <span>{CATEGORY_LABELS[category] ?? category}</span>
                <span className="muted">{signals.length}</span>
              </button>
              {!isCollapsed && (
                <ul className="cockpit-attention-list">
                  {signals.map((signal) => {
                    const staleMs = signal.age?.staleSinceMs ?? 0
                    const stale = staleMs >= STALE_MS
                    const veryStale = staleMs >= VERY_STALE_MS
                    const taskId = attentionSignalTaskId(signal)
                    return (
                      <li
                        key={signal.id}
                        className={`cockpit-attention-item ${severityClass(signal.severity)}${isSelected(signal) ? ' cockpit-attention-item-selected' : ''}`}
                        role="button"
                        tabIndex={0}
                        aria-current={isSelected(signal) ? 'true' : undefined}
                        onClick={() => onSelect(signalToSelectedEntity(signal), signal)}
                        onKeyDown={(event) => activateOnEnterOrSpace(event, () => onSelect(signalToSelectedEntity(signal), signal))}
                      >
                        <div className="cockpit-attention-item-label">
                          <span className={`attention-sev-dot ${severityClass(signal.severity)}`} />
                          <span className="cockpit-attention-item-title">{signal.subject.label}</span>
                        </div>
                        <div className="cockpit-attention-item-meta muted">
                          {taskId && (
                            <TaskReference
                              taskId={taskId}
                              onOpen={() => onOpenTask({
                                kind: 'task',
                                id: taskId,
                                workspaceId: signal.workspaceId,
                                label: signal.subject.kind === 'task' ? signal.subject.label : undefined
                              })}
                            />
                          )}
                          {/* Provenance is information only while more than one workspace is in
                              view. Narrowed to one, the scope header already names it and every
                              card repeating it is noise the operator has to read past. */}
                          {!scopeWorkspaceId && (signal.workspaceTitle ?? signal.workspaceId)}
                          {signal.capacity && (
                            <span className="cockpit-attention-item-capacity">
                              {signal.capacity.scope === 'family'
                                ? `${signal.capacity.family} family`
                                : 'single agent'}
                              {' · '}
                              {signal.capacity.nextRetryAt
                                ? `retries ${signal.capacity.nextRetryAt}`
                                : 'needs clearance'}
                              {!signal.capacity.subjectPresent && ' · no live agent'}
                            </span>
                          )}
                          {stale && (
                            <span className={`cockpit-stale-chip${veryStale ? ' cockpit-stale-chip-red' : ''}`}>
                              {veryStale ? `${formatRelativeAge(staleMs)} stale` : 'stale'}
                            </span>
                          )}
                        </div>
                        <p className={`cockpit-attention-item-reason muted${signal.approval ? ' cockpit-attention-item-reason-full' : ''}`}>
                          {signal.approval ? signal.reason : clipRowConclusion(signal.reason)}
                        </p>
                        {signal.approval && (
                          <div className="cockpit-attention-item-approval" onClick={(e) => e.stopPropagation()}>
                            <button
                              className="feed-btn-approve"
                              disabled={resolvingId !== null}
                              onClick={() => handleResolveApproval(signal.approval!.id, 'approved')}
                            >
                              Approve
                            </button>
                            <button
                              className="feed-btn-deny"
                              disabled={resolvingId !== null}
                              onClick={() => handleResolveApproval(signal.approval!.id, 'denied')}
                            >
                              Deny
                            </button>
                          </div>
                        )}
                        <div className="cockpit-attention-item-actions" onClick={(e) => e.stopPropagation()}>
                          {buildAttentionSignalActions(signal).map((action) => {
                            const actionId = `${signal.id}:${action.key}`
                            const disabled = Boolean(action.disabledReason) || busyActionId !== null
                            return (
                              <button
                                key={action.key}
                                type="button"
                                className={`cockpit-attention-action-btn${action.kind === 'task-status' ? ' cockpit-attention-action-primary' : ''}`}
                                disabled={disabled}
                                title={action.disabledReason ?? action.description}
                                aria-label={action.description ? `${action.label}. ${action.description}` : undefined}
                                onClick={() => void handleAttentionAction(signal, action)}
                              >
                                {busyActionId === actionId ? 'Working...' : action.label}
                              </button>
                            )
                          })}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
