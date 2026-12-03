import { attentionInWorkspaceSet } from './groupScope'
import { useMemo, useState, type RefObject } from 'react'
import { useResource } from '../lib/useResource'
import { fetchJson } from '../utils'
import { useToast } from '../useToast'
import { activateOnEnterOrSpace } from '../a11y'
import { useLiveEvents } from './useLiveEvents'
import { buildOperatorInbox, type InboxItem } from './operator-inbox'
import { projectSignalLists } from './essentials'
import type { Approval, AttentionResponse, SelectedEntity } from './types'
import type { TabId as AppTabId } from '../types'
import { navigationTarget, primaryActionRouteNavigation } from './signal-routing'
import { TaskReference } from './TaskReference'
import { ArtifactRefList } from './ArtifactRefList'
import { ApprovalHistoryPanel } from './ApprovalHistoryPanel'
import { BoundedListFooter, useBoundedList } from '../shared/boundedList'

// Items are ordered by severity, so the first page always holds the most urgent decisions.
export const INBOX_FOCUS_PAGE_SIZE = 10

type Props = {
  namespace: string
  scopeWorkspaceId?: string
  scopeWorkspaceIds?: ReadonlySet<string>
  onSelect: (entity: SelectedEntity) => void
  onOpenTask: (entity: SelectedEntity) => void
  onNavigate: (tab: AppTabId, route?: string, params?: URLSearchParams) => void
  resolvedApprovals?: ReadonlyMap<string, Approval>
  onApprovalResolved?: (approval: Approval) => void
  /**
   * A Cockpit band's View all: only that band's class (operator decisions or lead-handled work),
   * from the same release-scoped projection as the band, without the five-row cap (task 9074a25f).
   */
  focus?: { kind: 'operator' | 'lead'; scopeTaskIds: ReadonlySet<string> | null }
}

function severityClass(sev: InboxItem['severity']): string {
  switch (sev) {
    case 'critical': return 'attention-sev-critical'
    case 'high': return 'attention-sev-high'
    case 'medium': return 'attention-sev-medium'
    default: return 'attention-sev-low'
  }
}

export function OperatorActionInbox({
  namespace, scopeWorkspaceId, scopeWorkspaceIds, onSelect, onNavigate, onOpenTask, focus, resolvedApprovals, onApprovalResolved
}: Props) {
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const { addToast } = useToast()

  const params = new URLSearchParams({ namespace })
  if (scopeWorkspaceId) params.set('workspaceId', scopeWorkspaceId)

  const attention = useResource<AttentionResponse>(
    `attention:${namespace}:${scopeWorkspaceId ?? 'all'}`,
    () => fetchJson<AttentionResponse>(`/api/attention?${params.toString()}`),
    { refreshIntervalMs: 30_000, isEmpty: (response) => response.signals.length === 0 }
  )
  const { events } = useLiveEvents(scopeWorkspaceId)
  const scopedAttention = useMemo(() => attentionInWorkspaceSet(attention.data, scopeWorkspaceIds), [attention.data, scopeWorkspaceIds])

  const inbox = useMemo(
    () => buildOperatorInbox({ signals: scopedAttention?.signals ?? [], events: scopeWorkspaceIds ? events.filter(event => event.workspaceId && scopeWorkspaceIds.has(event.workspaceId)) : events, scopeWorkspaceId }),
    [scopedAttention, events, scopeWorkspaceId, scopeWorkspaceIds]
  )

  const handleResolveApproval = async (approvalId: string, status: 'approved' | 'denied') => {
    setResolvingId(approvalId)
    try {
      const { approval } = await fetchJson<{ approval: Approval }>('/api/operator-actions/resolve', {
        method: 'POST',
        body: { approvalId, status, decidedBy: 'operator-action-inbox-ui' }
      })
      onApprovalResolved?.(approval)
      addToast(`Approval ${status}`, 'success')
      if (!onApprovalResolved) attention.refresh()
    } catch (err) {
      addToast(`Failed to ${status === 'approved' ? 'approve' : 'deny'}: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setResolvingId(null)
    }
  }

  const renderItem = (item: InboxItem, boundedProps?: { 'data-bounded-index': string }) => (
    <li
      key={item.key}
      className={`operator-inbox-item ${severityClass(item.severity)}`}
      data-testid={`inbox-item-${item.klass}`}
      {...boundedProps}
    >
      <div className="operator-inbox-item-main">
        {/* AC5: task title first */}
        <span className="operator-inbox-item-title">{item.title}</span>
        {focus?.scopeTaskIds && !item.taskId && <span className="muted operator-inbox-item-scope">Workspace-wide</span>}
        {/* AC5: task link second */}
        {item.taskId && (
          <TaskReference
            taskId={item.taskId}
            onOpen={() => onOpenTask({ kind: 'task', id: item.taskId!, workspaceId: item.workspaceId, label: item.taskContext || item.title, artifactRefs: item.artifactRefs })}
          />
        )}
      </div>
      {/* AC1: the task's own title, once the headline is the requested decision instead */}
      {item.taskContext && <p className="operator-inbox-item-task-context muted">On task: {item.taskContext}</p>}
      {/* AC5: required action or lifecycle movement; pending approvals keep full text unclipped */}
      {item.detail && (
        <p className={`operator-inbox-item-detail muted${item.approval ? ' operator-inbox-item-detail-full' : ''}`}>
          {item.detail}
        </p>
      )}
      {/* AC2: an explicit artifact state on decision cards -- never implied, never guessed --
          with a real copy/open action per reference, not just text (finding 7629b00e). */}
      {item.artifactRefs !== undefined && <ArtifactRefList refs={item.artifactRefs} />}
      <div className="operator-inbox-item-foot muted">
        {item.source && <span className="operator-inbox-item-source">{item.source}</span>}
        {item.status && <span className="operator-inbox-item-status">{item.status}</span>}
      </div>

      {item.approval && (
        <div className="operator-inbox-item-actions" onClick={(e) => e.stopPropagation()}>
          <button
            className="feed-btn-approve"
            disabled={resolvingId !== null}
            onClick={() => handleResolveApproval(item.approval!.id, 'approved')}
          >
            Approve
          </button>
          <button
            className="feed-btn-deny"
            disabled={resolvingId !== null}
            onClick={() => handleResolveApproval(item.approval!.id, 'denied')}
          >
            Deny
          </button>
        </div>
      )}

      {!item.approval && item.primaryAction?.route && (
        <button
          className="feed-action-button button-primary"
          data-route-focus-key={`inbox:${item.key}`}
          onClick={() => {
            const route = item.primaryAction!.route
            const target = navigationTarget(primaryActionRouteNavigation(route, 'tasks'))
            onNavigate(target.tab, target.route, target.params)
          }}
        >
          {item.primaryAction.label}
        </button>
      )}

      {/* AC7: terminal-bound item without a usable binding explains recovery. */}
      {item.terminalBound && !item.bindingAvailable && item.recoveryGuidance && (
        <p className="operator-inbox-item-recovery muted">{item.recoveryGuidance}</p>
      )}
      {!item.approval && !item.primaryAction?.route && !(item.terminalBound && !item.bindingAvailable) && (
        <button
          className="link-button operator-inbox-item-open"
          onClick={() => onSelect(
            item.subject.kind === 'task'
              ? { kind: 'task', id: item.subject.id, workspaceId: item.workspaceId, label: item.title, artifactRefs: item.artifactRefs }
              : { kind: item.subject.kind, id: item.subject.id, workspaceId: item.workspaceId, label: item.title, taskId: item.taskId }
          )}
        >
          Open
        </button>
      )}
    </li>
  )

  const focused = useMemo(
    () => focus && scopedAttention ? projectSignalLists(scopedAttention, scopeWorkspaceId, focus.scopeTaskIds, resolvedApprovals) : null,
    [focus, scopedAttention, scopeWorkspaceId, resolvedApprovals]
  )
  const items = focus && focused ? (focus.kind === 'operator' ? focused.needsYou : focused.leadHandling) : []
  const scopeIdentity = useMemo(
    () => (focus?.scopeTaskIds ? [...focus.scopeTaskIds].sort().join(',') : 'all'),
    [focus?.scopeTaskIds]
  )
  const focusList = useBoundedList(
    `inbox:${namespace}:${scopeWorkspaceId ?? 'all'}:${focus?.kind ?? 'none'}:${scopeIdentity}`,
    items.length,
    INBOX_FOCUS_PAGE_SIZE
  )

  if (focus) {
    const hiddenCount = focused ? (focus.kind === 'operator' ? focused.hiddenOutOfScope : focused.leadHiddenOutOfScope) : 0
    return (
      <div className="operator-inbox-spine" data-testid={`inbox-focus-${focus.kind}`}>
        <div className="cockpit-pane-head">
          <h4>{focus.kind === 'operator' ? 'Needs you' : 'Lead is handling'}{focused ? ` (${items.length})` : ''}</h4>
          <div className="cockpit-pane-head-meta">
            <button className="cockpit-icon-btn" onClick={() => attention.refresh()} title="Refresh">↻</button>
          </div>
        </div>
        {attention.error && <p className="danger-text">{attention.error.message}</p>}
        {!focused && !attention.error && <p className="muted">Loading {focus.kind === 'operator' ? 'operator decisions' : 'lead queue'}…</p>}
        {focused && items.length === 0 && (
          <p className="muted cockpit-empty">{focus.kind === 'operator' ? 'Nothing needs your decision.' : 'The lead queue is empty.'}</p>
        )}
        {focused && items.length > 0 && (
          <ul ref={focusList.containerRef as RefObject<HTMLUListElement>} className="operator-inbox-list">
            {items.slice(0, focusList.visible).map((item, index) => renderItem(item, focusList.itemProps(index)))}
          </ul>
        )}
        <BoundedListFooter list={focusList} noun={focus.kind === 'operator' ? 'decisions' : 'items'} />
        {focused && hiddenCount > 0 && (
          <p className="muted release-scope-hidden">
            {hiddenCount} {hiddenCount === 1 ? 'item belongs' : 'items belong'} to tasks outside this release and {hiddenCount === 1 ? 'is' : 'are'} not shown here.
          </p>
        )}
        {focus.kind === 'operator' && <ApprovalHistoryPanel
          namespace={namespace}
          scopeWorkspaceId={scopeWorkspaceId}
          scopeWorkspaceIds={scopeWorkspaceIds}
          linkedOnly={Boolean(focus.scopeTaskIds)}
          resolvedApprovals={resolvedApprovals}
          onApprovalResolved={onApprovalResolved}
        />}
      </div>
    )
  }

  const needsYou = inbox.actionRequired.filter((item) => !item.needsClarification && !item.approval)
  const needsClarification = inbox.actionRequired.filter((item) => item.needsClarification && !item.approval)
  const totalOperator = needsYou.length
  const totalLeadRuntime = inbox.leadRuntimeQueue.length
  const totalProgress = inbox.progress.length
  const hidden = attention.data?.counts?.hidden
  const hiddenParts = hidden
    ? [
        hidden.parked > 0 ? `${hidden.parked} parked` : null,
        hidden.metaTagged > 0 ? `${hidden.metaTagged} meta/ots/demo` : null,
        hidden.blockedOverflow > 0 ? `${hidden.blockedOverflow} more blocked` : null
      ].filter((part): part is string => part !== null)
    : []

  return (
    <div className="operator-inbox-spine">
      <div className="cockpit-pane-head">
        <h4>Action Inbox</h4>
        <div className="cockpit-pane-head-meta">
          {attention.status === 'loading'
            ? <span className="muted">Loading queues…</span>
            : attention.status !== 'error' && <span className="muted">{totalOperator} operator · {needsClarification.length} clarification · {totalLeadRuntime} team · {totalProgress} progress</span>}
          <button className="cockpit-icon-btn" onClick={() => attention.refresh()} title="Refresh">↻</button>
        </div>
      </div>

      {attention.error && <p className="danger-text">{attention.error.message}</p>}
      {attention.status === 'loading' && <p className="muted">Loading action inbox…</p>}
      {hiddenParts.length > 0 && (
        <p className="muted operator-inbox-hidden" data-testid="inbox-hidden-summary">
          Not in active queues: {hiddenParts.join(' · ')}. Find them in Tasks.
        </p>
      )}

      <ApprovalHistoryPanel
        namespace={namespace}
        scopeWorkspaceId={scopeWorkspaceId}
        scopeWorkspaceIds={scopeWorkspaceIds}
        resolvedApprovals={resolvedApprovals}
        onApprovalResolved={onApprovalResolved}
      />

      <section className="operator-inbox-section operator-inbox-section-action">
        <h5 className="operator-inbox-section-head">Operator action</h5>
        {attention.status === 'loading' || attention.status === 'error' ? null : totalOperator === 0 ? (
          <p className="muted cockpit-empty">No operator actions pending.</p>
        ) : (
          <ul className="operator-inbox-list">{needsYou.map((item) => renderItem(item))}</ul>
        )}
      </section>

      {needsClarification.length > 0 && (
        <section className="operator-inbox-section operator-inbox-section-action">
          <h5 className="operator-inbox-section-head">Needs clarification</h5>
          <p className="muted">These rows name the operator but do not specify a decision yet.</p>
          <ul className="operator-inbox-list">{needsClarification.map((item) => renderItem(item))}</ul>
        </section>
      )}

      <section className="operator-inbox-section operator-inbox-section-lead-runtime">
        <h5 className="operator-inbox-section-head">Lead / runtime queue</h5>
        {attention.status === 'loading' || attention.status === 'error' ? null : totalLeadRuntime === 0 ? (
          <p className="muted cockpit-empty">No agent-routable work waiting.</p>
        ) : (
          <ul className="operator-inbox-list">{inbox.leadRuntimeQueue.map((item) => renderItem(item))}</ul>
        )}
      </section>

      <section className="operator-inbox-section operator-inbox-section-progress">
        <h5 className="operator-inbox-section-head">Progress</h5>
        {attention.status === 'loading' || attention.status === 'error' ? null : totalProgress === 0 ? (
          <p className="muted cockpit-empty">No recent lifecycle movement.</p>
        ) : (
          <ul className="operator-inbox-list">{inbox.progress.map((item) => renderItem(item))}</ul>
        )}
      </section>

      {inbox.diagnostics.length > 0 && (
        <section className="operator-inbox-section operator-inbox-section-diagnostics">
          <button
            className="operator-inbox-diagnostics-toggle"
            onClick={() => setShowDiagnostics((v) => !v)}
            tabIndex={0}
            onKeyDown={(e) => activateOnEnterOrSpace(e, () => setShowDiagnostics((v) => !v))}
          >
            <span>Diagnostics</span>
            <span className="muted">{inbox.diagnostics.length}{showDiagnostics ? ' ▾' : ' ▸'}</span>
          </button>
          {showDiagnostics && <ul className="operator-inbox-list">{inbox.diagnostics.map((item) => renderItem(item))}</ul>}
        </section>
      )}
    </div>
  )
}
