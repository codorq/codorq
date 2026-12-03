import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { useResource } from '../lib/useResource'
import { fetchJson } from '../utils'
import type { Approval } from './types'

type HistoryResponse = { items: Approval[]; total: number; hasMore: boolean }

type Props = {
  namespace: string
  scopeWorkspaceId?: string
  scopeWorkspaceIds?: ReadonlySet<string>
  linkedOnly?: boolean
  resolvedApprovals?: ReadonlyMap<string, Approval>
  onApprovalResolved?: (approval: Approval) => void
}

function dateLabel(value?: string): string {
  if (!value) return 'Time unavailable'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function dateOnly(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function sinceDays(days: number): string {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() - days)
  return dateOnly(date)
}

// A deep link from an agent (task 3f6ec8e2) names one approval: /app?approvalId=<id>#home/needs-you.
function linkedApprovalIdFromLocation(): string {
  if (typeof window === 'undefined') return ''
  return new URL(window.location.href).searchParams.get('approvalId')?.trim() || ''
}

function metadataText(metadata: Record<string, unknown> | undefined): string {
  return metadata ? JSON.stringify(metadata, null, 2) : 'No additional audit details.'
}

// linkedOnly shows just a deep-linked approval: it is workspace-wide, so it stays reachable where the
// pending list is withheld (a release-scoped view, or a scope whose task graph has not loaded; task 143f9a3e).
export function ApprovalHistoryPanel(props: Props) {
  const key = `${props.namespace}:${props.scopeWorkspaceId || 'all'}:${props.scopeWorkspaceIds ? [...props.scopeWorkspaceIds].sort().join(',') : 'all'}`
  const scopeKeyRef = useRef(key)
  scopeKeyRef.current = key
  return <ApprovalHistoryPanelContent key={key} scopeKeyRef={scopeKeyRef} {...props} />
}

function ApprovalHistoryPanelContent({
  namespace, scopeWorkspaceId, scopeWorkspaceIds, scopeKeyRef, linkedOnly = false, resolvedApprovals, onApprovalResolved
}: Props & { scopeKeyRef: MutableRefObject<string> }) {
  const scopeKey = `${namespace}:${scopeWorkspaceId || 'all'}:${scopeWorkspaceIds ? [...scopeWorkspaceIds].sort().join(',') : 'all'}`
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [confirmed, setConfirmed] = useState<Record<string, { approval: Approval; scopeKey: string }>>({})
  const [transitionReady, setTransitionReady] = useState<Record<string, string>>({})
  const [focusApprovalId, setFocusApprovalId] = useState<string | null>(null)
  const confirmationTimers = useRef(new Map<string, number>())
  const focusOwnership = useRef(new Map<string, {
    shouldRestore: boolean
    onFocusIn: (event: FocusEvent) => void
    onPointerDown: (event: PointerEvent) => void
  }>())
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('approved,denied,expired')
  const [workspaceId, setWorkspaceId] = useState(scopeWorkspaceId || '')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [offset, setOffset] = useState(0)
  const [pendingOffset, setPendingOffset] = useState(0)
  const [recentOffset, setRecentOffset] = useState(0)
  const pageSize = 20
  // Decided approvals are reference, not action: a short page keeps pending decisions on screen (task fdf8f1c2).
  const recentPageSize = 5
  const workspaceParam = scopeWorkspaceId || undefined

  const pendingParams = new URLSearchParams({ namespace, status: 'pending', limit: String(pageSize), offset: String(pendingOffset) })
  if (workspaceParam) pendingParams.set('workspaceId', workspaceParam)
  const pendingQuery = pendingParams.toString()
  const pending = useResource<HistoryResponse>(
    `approval-pending:${namespace}:${workspaceParam ?? 'all'}:${pendingOffset}`,
    () => fetchJson<HistoryResponse>(`/api/approvals/history?${pendingQuery}`),
    { enabled: !linkedOnly, refreshIntervalMs: 15_000, isEmpty: (response) => response.items.length === 0 }
  )
  const workspaces = useResource<{ workspaces: Array<{ id: string; title: string }> }>(
    `approval-history-workspaces:${namespace}`,
    () => fetchJson<{ workspaces: Array<{ id: string; title: string }> }>(`/api/workspaces?namespace=${encodeURIComponent(namespace)}&includeArchived=1`),
    { enabled: archiveOpen, isEmpty: (response) => response.workspaces.length === 0 }
  )

  const isArchiveQuery = archiveOpen
  const historyParams = useMemo(() => {
    const params = new URLSearchParams({
      namespace,
      status: isArchiveQuery ? status : 'approved,denied',
      limit: String(isArchiveQuery ? pageSize : recentPageSize),
      offset: String(isArchiveQuery ? offset : recentOffset)
    })
    if (isArchiveQuery) {
      const selectedWorkspace = scopeWorkspaceId || workspaceId
      if (selectedWorkspace) params.set('workspaceId', selectedWorkspace)
      if (query.trim()) params.set('q', query.trim())
      if (from) params.set('from', from)
      if (to) params.set('to', to)
    } else {
      params.set('from', sinceDays(60))
      params.set('to', dateOnly(new Date()))
      if (scopeWorkspaceId) params.set('workspaceId', scopeWorkspaceId)
    }
    return params.toString()
  }, [namespace, isArchiveQuery, status, offset, recentOffset, scopeWorkspaceId, workspaceId, query, from, to])
  const history = useResource<HistoryResponse>(
    `approval-history:${namespace}:${historyParams}`,
    () => fetchJson<HistoryResponse>(`/api/approvals/history?${historyParams}`),
    { enabled: !linkedOnly, refreshIntervalMs: 30_000, isEmpty: (response) => response.items.length === 0 }
  )
  const [linkedApprovalId] = useState(linkedApprovalIdFromLocation)
  const linked = useResource<HistoryResponse>(
    `approval-linked:${namespace}:${linkedApprovalId}`,
    () => fetchJson<HistoryResponse>(`/api/approvals/history?${new URLSearchParams({ namespace, status: 'all', id: linkedApprovalId, limit: '1' })}`),
    { enabled: Boolean(linkedApprovalId), refreshIntervalMs: 15_000, isEmpty: (response) => response.items.length === 0 }
  )
  const fetchedLinked = linked.data?.items[0]?.id === linkedApprovalId ? linked.data.items[0] : undefined
  const resolvedLinked = resolvedApprovals?.get(linkedApprovalId)
  const linkedFound = resolvedLinked ? { ...fetchedLinked, ...resolvedLinked } : fetchedLinked
  const linkedInScope = linkedFound && (!scopeWorkspaceId || linkedFound.workspaceId === scopeWorkspaceId) ? linkedFound : undefined
  const linkedFocused = useRef(false)
  useEffect(() => {
    if (!linkedInScope || linkedFocused.current) return
    linkedFocused.current = true
    const row = document.getElementById(`approval-row-${linkedInScope.id}`)
    row?.scrollIntoView?.({ block: 'center' })
    row?.focus()
  }, [linkedInScope])

  useLayoutEffect(() => {
    if (!focusApprovalId) return
    document.getElementById(`approval-row-${focusApprovalId}`)?.focus()
    setFocusApprovalId(null)
  }, [focusApprovalId])

  useEffect(() => () => {
    for (const timer of confirmationTimers.current.values()) window.clearTimeout(timer)
    confirmationTimers.current.clear()
    for (const ownership of focusOwnership.current.values()) {
      document.removeEventListener('focusin', ownership.onFocusIn, true)
      document.removeEventListener('pointerdown', ownership.onPointerDown, true)
    }
    focusOwnership.current.clear()
  }, [])

  useEffect(() => {
    setConfirmed({})
    setTransitionReady({})
    setRowErrors({})
    setResolvingId(null)
    setFocusApprovalId(null)
    setPendingOffset(0)
    setRecentOffset(0)
    setOffset(0)
    for (const timer of confirmationTimers.current.values()) window.clearTimeout(timer)
    confirmationTimers.current.clear()
  }, [scopeKey])

  const currentConfirmed = Object.fromEntries(Object.entries(confirmed)
    .filter(([, value]) => value.scopeKey === scopeKey)
    .map(([id, value]) => [id, value.approval])) as Record<string, Approval>
  const notLinked = (item: Approval) => item.id !== linkedInScope?.id
  const pendingItems = (pending.data?.items ?? []).filter((item) => notLinked(item) && !currentConfirmed[item.id]
    && !resolvedApprovals?.has(item.id) && (!scopeWorkspaceIds || scopeWorkspaceIds.has(item.workspaceId)))
  const visibleFeedback = Object.values(currentConfirmed).filter(item => notLinked(item) && (!scopeWorkspaceIds || scopeWorkspaceIds.has(item.workspaceId)))
  const historyItems = (history.data?.items ?? []).filter((item) => notLinked(item) && !currentConfirmed[item.id] && (!scopeWorkspaceIds || scopeWorkspaceIds.has(item.workspaceId)))

  useEffect(() => {
    const movedIds = Object.entries(transitionReady)
      .filter(([id, ownerScope]) => ownerScope === scopeKey && !archiveOpen && history.data?.items.some((item) => item.id === id))
      .map(([id]) => id)
    if (movedIds.length === 0) return
    for (const id of movedIds) {
      const feedbackRow = document.getElementById(`approval-row-${id}`)
      if (feedbackRow?.contains(document.activeElement)) setFocusApprovalId(id)
    }
    setConfirmed((current) => {
      const next = { ...current }
      for (const id of movedIds) delete next[id]
      return next
    })
    setTransitionReady((current) => {
      const next = { ...current }
      for (const id of movedIds) delete next[id]
      return next
    })
  }, [archiveOpen, history.data, scopeKey, transitionReady])

  const handleResolve = async (item: Approval, nextStatus: 'approved' | 'denied') => {
    const approvalId = item.id
    const requestScopeKey = scopeKey
    const originalRow = document.getElementById(`approval-row-${approvalId}`)
    if (originalRow?.contains(document.activeElement)) {
      const ownership = {
        shouldRestore: true,
        onFocusIn: (_event: FocusEvent) => undefined,
        onPointerDown: (_event: PointerEvent) => undefined
      }
      ownership.onFocusIn = (event) => {
        const target = event.target as Node | null
        if (target && target !== document.body && !document.getElementById(`approval-row-${approvalId}`)?.contains(target)) {
          ownership.shouldRestore = false
        }
      }
      ownership.onPointerDown = (event) => {
        const target = event.target as Node | null
        if (target && !document.getElementById(`approval-row-${approvalId}`)?.contains(target)) {
          ownership.shouldRestore = false
        }
      }
      focusOwnership.current.set(approvalId, ownership)
      document.addEventListener('focusin', ownership.onFocusIn, true)
      document.addEventListener('pointerdown', ownership.onPointerDown, true)
      originalRow.focus()
    }
    const releaseFocusOwnership = () => {
      const ownership = focusOwnership.current.get(approvalId)
      if (!ownership) return false
      document.removeEventListener('focusin', ownership.onFocusIn, true)
      document.removeEventListener('pointerdown', ownership.onPointerDown, true)
      focusOwnership.current.delete(approvalId)
      return ownership.shouldRestore
    }
    setResolvingId(approvalId)
    setRowErrors((current) => ({ ...current, [approvalId]: '' }))
    try {
      const result = await fetchJson<{ approval: Approval }>('/api/operator-actions/resolve', {
        method: 'POST',
        body: { approvalId, status: nextStatus, decidedBy: 'operator-action-inbox-ui' }
      })
      const approval = { ...item, ...result.approval }
      onApprovalResolved?.(approval)
      if (scopeKeyRef.current !== requestScopeKey) return
      const shouldFocusDecision = releaseFocusOwnership()
      setConfirmed((current) => ({ ...current, [approvalId]: { approval, scopeKey: requestScopeKey } }))
      if (shouldFocusDecision) setFocusApprovalId(approvalId)
      setRecentOffset(0)
      pending.refresh()
      history.refresh()
      if (approvalId === linkedApprovalId) linked.refresh()
      const timer = window.setTimeout(() => {
        confirmationTimers.current.delete(approvalId)
        if (scopeKeyRef.current === requestScopeKey) {
          setTransitionReady((current) => ({ ...current, [approvalId]: requestScopeKey }))
          history.refresh()
        }
      }, 4000)
      confirmationTimers.current.set(approvalId, timer)
    } catch (error) {
      if (scopeKeyRef.current !== requestScopeKey) return
      const shouldRestoreFocus = releaseFocusOwnership()
      setRowErrors((current) => ({
        ...current,
        [approvalId]: error instanceof Error ? error.message : String(error)
      }))
      if (shouldRestoreFocus) setFocusApprovalId(approvalId)
    } finally {
      releaseFocusOwnership()
      if (scopeKeyRef.current === requestScopeKey) setResolvingId(null)
    }
  }

  const renderRow = (item: Approval, feedback = false) => (
    <li
      key={item.id}
      id={`approval-row-${item.id}`}
      className="approval-history-row"
      data-testid={feedback ? 'approval-confirmation-row' : 'approval-history-row'}
      data-approval-row={item.id}
      tabIndex={-1}
      aria-live={feedback ? 'polite' : undefined}
    >
      <div className="approval-history-main">
        <strong>{item.description}</strong>
        <span className="muted">{item.requestType} · requested by {item.agentDisplayName || item.agentId}</span>
        <span className="muted">{item.workspaceTitle || item.workspaceId}</span>
      </div>
      {item.status === 'pending' ? (
        <>
          {rowErrors[item.id] && <p className="danger-text" role="alert">Decision failed: {rowErrors[item.id]}</p>}
          <div className="operator-inbox-item-actions">
            <button className="feed-btn-approve" disabled={resolvingId !== null} onClick={() => handleResolve(item, 'approved')}>Approve</button>
            <button className="feed-btn-deny" disabled={resolvingId !== null} onClick={() => handleResolve(item, 'denied')}>Deny</button>
          </div>
        </>
      ) : (
        <div className="approval-history-decision">
          <strong className={item.status === 'approved' ? 'approval-status-approved' : 'approval-status-denied'}>
            {item.status === 'approved' ? 'Approved' : item.status === 'denied' ? 'Denied' : 'Expired'}
          </strong>
          <span className="muted">{dateLabel(item.decidedAt || item.createdAt)} · {item.decidedByKind?.replace('_', ' ') || 'decision'}{item.decidedBy ? ` · ${item.decidedBy}` : ''}</span>
        </div>
      )}
      <details className="approval-history-details">
        <summary>Scope and audit details</summary>
        <dl>
          <dt>Workspace</dt><dd>{item.workspaceTitle || item.workspaceId}</dd>
          <dt>Requester</dt><dd>{item.agentDisplayName || item.agentId} ({item.agentId})</dd>
          <dt>Requested</dt><dd>{dateLabel(item.createdAt)}</dd>
          {item.decidedAt && <><dt>Decision</dt><dd>{item.status} by {item.decidedBy || 'unknown'} at {dateLabel(item.decidedAt)}</dd></>}
        </dl>
        <pre>{metadataText(item.metadata)}</pre>
      </details>
    </li>
  )

  const linkedSection = linkedApprovalId && (
    <div className="approval-history-linked" data-testid="linked-approval">
      <h5 className="operator-inbox-section-head">Linked approval</h5>
      {linked.error && <p className="danger-text" role="alert">{linked.error.message}</p>}
      {linked.status === 'loading' && <p className="muted">Loading the linked approval…</p>}
      {linked.data && !linkedFound && <p className="muted" role="status">Approval {linkedApprovalId} was not found.</p>}
      {linkedFound && !linkedInScope && <p className="muted" role="status">Approval {linkedApprovalId} belongs to workspace {linkedFound.workspaceTitle || linkedFound.workspaceId}, not the selected workspace.</p>}
      {linkedInScope && <ul className="approval-history-list">{renderRow(currentConfirmed[linkedInScope.id] ?? linkedInScope)}</ul>}
      {linkedOnly && linkedInScope && <p className="muted approval-history-note">Workspace-wide approval: not filtered by release.</p>}
    </div>
  )

  if (linkedOnly) {
    return linkedSection ? <section className="operator-inbox-section approval-history-panel" aria-label="Linked approval">{linkedSection}</section> : null
  }

  return (
    <section className="operator-inbox-section approval-history-panel" aria-label="Approvals">
      {linkedSection}
      <div className="approval-history-heading">
        <h5 className="operator-inbox-section-head">Pending approvals <span className="approval-pending-count">{scopeWorkspaceIds ? pendingItems.length : pending.data?.total ?? 0}</span></h5>
        <button className="link-button" onClick={() => { pending.refresh(); history.refresh() }}>Refresh</button>
      </div>
      {pending.error && <p className="danger-text" role="alert">{pending.error.message}</p>}
      {pending.status === 'loading' && <p className="muted">Loading approvals…</p>}
      {pending.status !== 'loading' && pendingItems.length === 0 && <p className="muted cockpit-empty">{scopeWorkspaceIds ? 'No group approvals on this page.' : 'No approvals pending.'}</p>}
      <ul className="approval-history-list">{pendingItems.map((item) => renderRow(item))}{visibleFeedback.map((item) => renderRow(item, true))}</ul>
      {pending.data && pending.data.total > pageSize && (
        <div className="approval-history-pagination">
          <span className="muted">{scopeWorkspaceIds ? `${pendingItems.length} group approvals on this page; ${pending.data.total} across the namespace` : `${pending.data.total} pending approvals`}</span>
          <button disabled={pendingOffset === 0} onClick={() => setPendingOffset(Math.max(0, pendingOffset - pageSize))}>Previous</button>
          <button disabled={!pending.data.hasMore} onClick={() => setPendingOffset(pendingOffset + pageSize)}>Next</button>
        </div>
      )}

      <div className="approval-history-heading approval-history-recent-heading">
        <h5 className="operator-inbox-section-head">Recent decisions <span className="muted">Last 60 days</span></h5>
        <button className="link-button" onClick={() => setArchiveOpen((open) => !open)} aria-expanded={archiveOpen}>
          {archiveOpen ? 'Hide archive' : 'Search archive'}
        </button>
      </div>
      <p className="muted approval-history-note">{scopeWorkspaceIds && 'Group results are filtered within each loaded namespace page; use Next to inspect more pages. '}Approval records show the decision only; they do not confirm that a push, pipeline, or other follow-up ran.</p>
      {!archiveOpen && history.error && <p className="danger-text" role="alert">{history.error.message}</p>}
      {!archiveOpen && history.status === 'loading' && <p className="muted">Loading recent decisions…</p>}
      {!archiveOpen && history.status !== 'loading' && historyItems.length === 0 && <p className="muted cockpit-empty">{scopeWorkspaceIds ? 'No group decisions on this page.' : 'No recent decisions.'}</p>}
      {!archiveOpen && <ul className="approval-history-list">{historyItems.map((item) => renderRow(item))}</ul>}
      {!archiveOpen && history.data && history.data.total > recentPageSize && (
        <div className="approval-history-pagination">
          <span className="muted">{scopeWorkspaceIds ? `${historyItems.length} group decisions on this page; ${history.data.total} across the namespace` : `${recentOffset + 1}–${recentOffset + historyItems.length} of ${history.data.total} recent decisions`}</span>
          <button disabled={recentOffset === 0} onClick={() => setRecentOffset(Math.max(0, recentOffset - recentPageSize))}>Previous</button>
          <button disabled={!history.data.hasMore} onClick={() => setRecentOffset(recentOffset + recentPageSize)}>Next</button>
        </div>
      )}

      {archiveOpen && (
        <div className="approval-history-archive">
          <div className="approval-history-filters">
            <label>Search<input value={query} onChange={(event) => { setQuery(event.target.value); setOffset(0) }} placeholder="Title, requester, actor…" /></label>
            {!scopeWorkspaceId && <label>Workspace<select value={workspaceId} onChange={(event) => { setWorkspaceId(event.target.value); setOffset(0) }}><option value="">All workspaces</option>{(workspaces.data?.workspaces ?? []).filter(workspace => !scopeWorkspaceIds || scopeWorkspaceIds.has(workspace.id)).map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.title}</option>)}</select></label>}
            <label>Status<select value={status} onChange={(event) => { setStatus(event.target.value); setOffset(0) }}><option value="approved,denied,expired">All decisions</option><option value="approved">Approved</option><option value="denied">Denied</option><option value="expired">Expired</option></select></label>
            <label>From<input type="date" value={from} onChange={(event) => { setFrom(event.target.value); setOffset(0) }} /></label>
            <label>To<input type="date" value={to} onChange={(event) => { setTo(event.target.value); setOffset(0) }} /></label>
          </div>
          {history.error && <p className="danger-text" role="alert">{history.error.message}</p>}
          {history.status === 'loading' && <p className="muted">Searching decisions…</p>}
          {history.status !== 'loading' && historyItems.length === 0 && <p className="muted">No decisions match these filters.</p>}
          <ul className="approval-history-list">{historyItems.map((item) => renderRow(item))}</ul>
          <div className="approval-history-pagination">
            <span className="muted">{scopeWorkspaceIds ? `${historyItems.length} group decisions on this page` : `${history.data?.total ?? 0} matching decisions`}</span>
            <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - pageSize))}>Previous</button>
            <button disabled={!history.data?.hasMore} onClick={() => setOffset(offset + pageSize)}>Next</button>
          </div>
        </div>
      )}
    </section>
  )
}
