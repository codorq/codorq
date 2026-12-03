import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ChannelMessage, Paged, TabId, WorkspaceRecord } from './types.js'
import type { WorkspaceGroup } from './admin/WorkspaceGroupsPanel.js'
import type { SelectedEntity } from './cockpit/types.js'
import { ActivitySpine } from './cockpit/ActivitySpine.js'
import { entityNavigation, navigationTarget } from './cockpit/signal-routing.js'
import { useResource } from './lib/useResource.js'
import { fetchJson, formatTs } from './utils.js'

export function EventsTab({ namespace, workspaceId, groupId, onNavigate }: {
  namespace: string
  workspaceId: string
  groupId: string
  onNavigate: (tab: TabId, route?: string, params?: URLSearchParams) => void
}) {
  const workspaces = useResource<{ workspaces: WorkspaceRecord[] }>(`events-workspaces:${namespace}`,
    () => fetchJson(`/api/workspaces?namespace=${encodeURIComponent(namespace)}`))
  const groups = useResource<{ groups: WorkspaceGroup[] }>('workspace-groups',
    () => fetchJson('/api/workspace-groups'), { enabled: Boolean(groupId) })
  const group = groups.data?.groups.find(entry => entry.id === groupId && !entry.archivedAt)
  const ids = useMemo(() => new Set((workspaces.data?.workspaces || [])
    .filter(entry => !groupId || group?.memberWorkspaceIds.includes(entry.id)).map(entry => entry.id)),
  [workspaces.data, groupId, group])
  const open = useCallback((entity: SelectedEntity) => {
    const target = navigationTarget(entityNavigation(entity, 'tasks'))
    onNavigate(target.tab, target.route, target.params)
  }, [onNavigate])

  return <div className="observability-events">
    <h2 tabIndex={-1}>Events</h2>
    <p className="muted">Task transitions, agent activity and recorded technical channel history. Timeline combines recent memory, task and channel entries; Logs shows runtime diagnostics.</p>
    {workspaces.error || (groupId && groups.error) ? <p role="alert">Event scope unavailable. <button onClick={() => { workspaces.refresh(); groups.refresh() }}>Retry</button></p>
      : !workspaces.data || (groupId && !groups.data) ? <p role="status">Loading event scope…</p>
        : groupId && !group ? <p role="alert">This group is missing or archived. Choose another group.</p>
          : <>
            <ActivitySpine scopeWorkspaceId={workspaceId || undefined} scopeWorkspaceIds={workspaceId ? undefined : ids} onSelect={open} onOpenTask={open} />
            <TechnicalHistory workspaceId={workspaceId} workspaceIds={ids} />
          </>}
  </div>
}

function TechnicalHistory({ workspaceId, workspaceIds }: { workspaceId: string; workspaceIds: ReadonlySet<string> }) {
  const [topic, setTopic] = useState(() => workspaceId ? `workspace/${workspaceId}/control` : '')
  const [page, setPage] = useState(1)
  useEffect(() => { setTopic(workspaceId ? `workspace/${workspaceId}/control` : ''); setPage(1) }, [workspaceId, workspaceIds])
  const query = new URLSearchParams({ page: String(page), pageSize: '100' })
  if (topic) query.set('topic', topic)
  const history = useResource<Paged<ChannelMessage> & { maxPage?: number }>(`technical-history:${query}`,
    () => fetchJson(`/api/channels/history?${query}`), { refreshIntervalMs: 30_000 })
  const rows = (history.data?.items || []).filter(entry => {
    const id = entry.topic.match(/^workspace\/([^/]+)\//)?.[1]
    return id ? workspaceId ? id === workspaceId : workspaceIds.has(id) : !workspaceId
  })
  return <section aria-label="Technical channel history">
    <h3>Technical channel history</h3>
    <p className="muted">Recorded messages retain their original wording and timestamps. Current operator decisions are listed in Cockpit Needs you; viewing history does not resolve or dismiss an incident.</p>
    <div className="button-row">
      <label>History topic <select value={topic} onChange={event => { setTopic(event.target.value); setPage(1) }}>
        <option value="">All topics in this scope</option>
        {[...(workspaceId ? [workspaceId] : workspaceIds)].flatMap(id => ['control', 'review', 'human', 'chat'].map(name => {
          const value = `workspace/${id}/${name}`
          return <option key={value} value={value}>{value}</option>
        }))}
      </select></label>
      <button onClick={history.refresh}>Refresh history</button>
    </div>
    {history.error ? <p role="alert">Channel history unavailable: {history.error.message}. <button onClick={history.refresh}>Retry</button></p>
      : !history.data ? <p role="status">Loading channel history…</p>
        : <>
          <p className="muted">{rows.length} matching records on history page {history.data.page || page} of {Math.max(1, history.data.totalPages || 1)}. Scope filtering applies to this loaded page.</p>
          {rows.map((entry, index) => <article className="event event-channel" key={`${entry.topic}:${entry.timestamp}:${index}`}>
            <div className="event-head"><strong>{entry.sender || 'unknown'}</strong><span>{formatTs(entry.timestamp)}</span></div>
            <p className="muted">{entry.topic}</p>
            <p className="technical-history-message">{entry.message}</p>
          </article>)}
          {rows.length === 0 && <p>No matching records on this history page.</p>}
          {history.data.maxPage && history.data.totalPages > history.data.maxPage && <p className="muted">This history browser can page through the newest {history.data.maxPage} pages. Older records remain stored.</p>}
          <div className="button-row">
            <button disabled={page <= 1} onClick={() => setPage(value => value - 1)}>Previous history page</button>
            <button disabled={page >= Math.min(history.data.totalPages || 1, history.data.maxPage || Infinity)} onClick={() => setPage(value => value + 1)}>Next history page</button>
          </div>
        </>}
  </section>
}
