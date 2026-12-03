import * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { fetchJson } from '../utils'

// Managed workspace groups (task e84fe2c6). A group is an operator-curated set of workspaces with a
// stable id; holds can target it. It is not the namespace, which partitions data and never moves.

export interface WorkspaceGroup {
  id: string
  title: string
  archivedAt?: string
  memberWorkspaceIds: string[]
}

export interface GroupWorkspaceOption {
  id: string
  title: string
  status: string
}

export interface WorkspaceGroupsApi {
  listGroups: () => Promise<WorkspaceGroup[]>
  listWorkspaces: () => Promise<GroupWorkspaceOption[]>
  post: (path: string, body: Record<string, unknown>) => Promise<unknown>
}

const OPERATOR_HEADERS = { 'x-codorq-operator': 'true' }

export const defaultWorkspaceGroupsApi: WorkspaceGroupsApi = {
  listGroups: async () => (await fetchJson<{ groups: WorkspaceGroup[] }>('/api/workspace-groups?includeArchived=true')).groups || [],
  listWorkspaces: async () => (await fetchJson<{ workspaces: GroupWorkspaceOption[] }>('/api/admin/workspaces')).workspaces || [],
  post: (path, body) => fetchJson(path, { method: 'POST', headers: OPERATOR_HEADERS, body })
}

const groupPath = (groupId: string, action: string) => `/api/workspace-groups/${encodeURIComponent(groupId)}/${action}`

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function GroupRow({ group, workspaces, busy, run }: {
  group: WorkspaceGroup
  workspaces: GroupWorkspaceOption[]
  busy: boolean
  run: (path: string, body: Record<string, unknown>, done: string) => Promise<boolean>
}) {
  const [title, setTitle] = useState(group.title)
  const [addId, setAddId] = useState('')
  useEffect(() => setTitle(group.title), [group.title])
  const archived = Boolean(group.archivedAt)
  const titleOf = (id: string) => workspaces.find((workspace) => workspace.id === id)?.title || id
  const candidates = workspaces.filter((workspace) => workspace.status !== 'archived' && !group.memberWorkspaceIds.includes(workspace.id))
  const idBase = `group-${group.id}`
  const members = group.memberWorkspaceIds.length

  return (
    <article className="workspace-group" data-group-id={group.id} aria-labelledby={`${idBase}-title`}>
      <div className="workspace-group-head">
        <h4 id={`${idBase}-title`}>{group.title}</h4>
        <span className="muted">{members === 1 ? '1 workspace' : `${members} workspaces`}</span>
        {archived && <span className="status-badge status-draft">archived</span>}
      </div>
      <form
        className="workspace-group-rename"
        onSubmit={(event) => {
          event.preventDefault()
          void run(groupPath(group.id, 'rename'), { title }, `Renamed to ${title.trim()}.`)
        }}
      >
        <label htmlFor={`${idBase}-rename`}>Title</label>
        <input id={`${idBase}-rename`} value={title} disabled={busy} onChange={(event) => setTitle(event.target.value)} />
        <button type="submit" className="secondary" disabled={busy || !title.trim() || title.trim() === group.title}>Rename</button>
      </form>
      <ul className="workspace-group-members" aria-label={`Members of ${group.title}`}>
        {group.memberWorkspaceIds.map((workspaceId) => (
          <li key={workspaceId}>
            <span>{titleOf(workspaceId)}</span>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              aria-label={`Remove ${titleOf(workspaceId)} from ${group.title}`}
              onClick={() => void run(groupPath(group.id, 'members/remove'), { workspaceId }, `Removed ${titleOf(workspaceId)}.`)}
            >
              Remove
            </button>
          </li>
        ))}
        {members === 0 && <li className="muted">No workspaces yet. A hold on this group covers workspaces as they are added.</li>}
      </ul>
      {!archived && (
        <form
          className="workspace-group-add"
          onSubmit={(event) => {
            event.preventDefault()
            if (!addId) return
            void run(groupPath(group.id, 'members/add'), { workspaceId: addId }, `Added ${titleOf(addId)}.`).then((ok) => { if (ok) setAddId('') })
          }}
        >
          <label htmlFor={`${idBase}-add`}>Add workspace</label>
          <select id={`${idBase}-add`} value={addId} disabled={busy || candidates.length === 0} onChange={(event) => setAddId(event.target.value)}>
            <option value="">{candidates.length === 0 ? 'No other active workspaces' : 'Choose a workspace'}</option>
            {candidates.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.title} ({workspace.id})</option>)}
          </select>
          <button type="submit" className="secondary" disabled={busy || !addId}>Add</button>
        </form>
      )}
      <div className="button-row">
        {archived ? (
          <button type="button" className="secondary" disabled={busy} onClick={() => void run(groupPath(group.id, 'restore'), {}, `Restored ${group.title}.`)}>Restore</button>
        ) : (
          <>
            <button type="button" className="secondary" disabled={busy} onClick={() => void run(groupPath(group.id, 'archive'), {}, `Archived ${group.title}.`)}>Archive</button>
            <span className="muted">Archiving keeps its {members === 1 ? 'workspace' : `${members} workspaces`} and their tasks and history; it is refused while a hold on this group is active.</span>
          </>
        )}
      </div>
    </article>
  )
}

export function WorkspaceGroupsPanel({ api = defaultWorkspaceGroupsApi }: { api?: WorkspaceGroupsApi }) {
  const [groups, setGroups] = useState<WorkspaceGroup[] | null>(null)
  const [workspaces, setWorkspaces] = useState<GroupWorkspaceOption[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [newTitle, setNewTitle] = useState('')

  const load = useCallback(async () => {
    try {
      const [loadedGroups, loadedWorkspaces] = await Promise.all([api.listGroups(), api.listWorkspaces()])
      setGroups(loadedGroups)
      setWorkspaces(loadedWorkspaces)
      setError(null)
    } catch (err) {
      setError(errorText(err))
    }
  }, [api])

  useEffect(() => { void load() }, [load])

  const run = useCallback(async (path: string, body: Record<string, unknown>, done: string) => {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await api.post(path, body)
      setMessage(done)
      await load()
      return true
    } catch (err) {
      setError(errorText(err))
      return false
    } finally {
      setBusy(false)
    }
  }, [api, load])

  const active = (groups || []).filter((group) => !group.archivedAt)
  const archived = (groups || []).filter((group) => group.archivedAt)

  return (
    <section className="workspace-groups-panel" aria-labelledby="workspace-groups-heading">
      <h3 id="workspace-groups-heading">Workspace groups</h3>
      <p className="muted">
        A group is a set of workspaces you choose, so you can pause or resume them together. It does not move data: each
        workspace keeps its namespace, tasks and history. Only the operator can change groups.
      </p>
      <form
        className="workspace-group-create"
        onSubmit={(event) => {
          event.preventDefault()
          void run('/api/workspace-groups', { title: newTitle }, `Created ${newTitle.trim()}.`).then((ok) => { if (ok) setNewTitle('') })
        }}
      >
        <label htmlFor="workspace-group-new-title">New group title</label>
        <input id="workspace-group-new-title" value={newTitle} disabled={busy} onChange={(event) => setNewTitle(event.target.value)} />
        <button type="submit" disabled={busy || !newTitle.trim()}>Create group</button>
      </form>
      {error && <p className="danger-text" role="alert">{error}</p>}
      {message && <p className="muted" role="status">{message}</p>}
      {groups === null && !error && <p className="muted">Loading groups...</p>}
      {groups !== null && active.length === 0 && <p className="muted">No groups yet. Create one, then add workspaces to it.</p>}
      {active.map((group) => <GroupRow key={group.id} group={group} workspaces={workspaces} busy={busy} run={run} />)}
      {archived.length > 0 && (
        <details className="workspace-groups-archived">
          <summary>Archived groups ({archived.length})</summary>
          {archived.map((group) => <GroupRow key={group.id} group={group} workspaces={workspaces} busy={busy} run={run} />)}
        </details>
      )}
    </section>
  )
}
