import { useEffect, useRef, useState } from 'react'
import { EXECUTION_AGENT_FAMILIES } from '../../../src/shared-agent-families.js'
import type { OperatorHoldRecord, OperatorHoldScope } from '../../../src/core/operator-holds.js'
import type { WorkspaceRecord } from '../types.js'
import type { WorkspaceGroup } from '../admin/WorkspaceGroupsPanel.js'
import { DetailModal } from '../components.js'
import { useResource } from '../lib/useResource.js'
import { fetchJson } from '../utils.js'

type Hold = OperatorHoldRecord & { inFlight: number }
const FAMILIES = EXECUTION_AGENT_FAMILIES

export function OperatorHoldControls({ namespace, workspaceId = '', groupId = '', admin = false }: {
  namespace: string
  workspaceId?: string
  groupId?: string
  admin?: boolean
}) {
  const [scope, setScope] = useState<OperatorHoldScope>(workspaceId ? 'workspace' : groupId ? 'group' : 'runtime')
  const [target, setTarget] = useState(workspaceId || groupId)
  const [families, setFamilies] = useState<string[]>([])
  const [reason, setReason] = useState('')
  const [pending, setPending] = useState<{ scope: OperatorHoldScope; scopeId: string; families: string[]; reason: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [help, setHelp] = useState(false)
  const helpButton = useRef<HTMLButtonElement>(null)
  const dialogHost = useRef<HTMLDivElement>(null)
  const holds = useResource<{ holds: Hold[] }>('operator-holds', () => fetchJson('/api/operator/holds'), { refreshIntervalMs: 15_000 })
  const groups = useResource<{ groups: WorkspaceGroup[] }>('workspace-groups', () => fetchJson('/api/workspace-groups'))
  const workspaces = useResource<{ workspaces: WorkspaceRecord[] }>(`holds-workspaces:${namespace}`, () => fetchJson(`/api/workspaces?namespace=${encodeURIComponent(namespace)}`))
  useEffect(() => {
    setScope(workspaceId ? 'workspace' : groupId ? 'group' : 'runtime')
    setTarget(workspaceId || groupId); setPending(null); setError(''); setNotice('')
  }, [workspaceId, groupId, namespace])
  useEffect(() => { if (help) dialogHost.current?.querySelector<HTMLElement>('[role="dialog"]')?.focus() }, [help])
  const closeHelp = () => { setHelp(false); helpButton.current?.focus() }
  const groupList = groups.data?.groups.filter(entry => !entry.archivedAt) || []
  const selectedGroup = groupList.find(entry => entry.id === target)
  const workspace = workspaces.data?.workspaces.find(entry => entry.id === target)
  const validTarget = scope === 'runtime' || (scope === 'group' ? Boolean(selectedGroup) : Boolean(workspace))
  const active = (holds.data?.holds || []).filter(hold => !hold.endedAt && (!hold.expiresAt || Date.parse(hold.expiresAt) > Date.now()))
  const relevant = active.filter(hold => hold.scope === 'runtime' || (scope === 'group'
    ? hold.scope === 'group' && hold.scopeId === target || hold.scope === 'workspace' && selectedGroup?.memberWorkspaceIds.includes(hold.scopeId || '')
    : scope === 'workspace' && (hold.scope === 'workspace' && hold.scopeId === target || hold.scope === 'group' && groupList.some(group => group.id === hold.scopeId && group.memberWorkspaceIds.includes(target)))))
  const sourceName = (hold: OperatorHoldRecord) => hold.scope === 'runtime' ? 'Runtime' : hold.scope === 'group'
    ? `Group: ${groupList.find(group => group.id === hold.scopeId)?.title || hold.scopeId}`
    : `Workspace: ${workspaces.data?.workspaces.find(entry => entry.id === hold.scopeId)?.title || hold.scopeId}`
  const targetName = scope === 'runtime' ? 'Runtime' : scope === 'group' ? `Group: ${selectedGroup?.title || 'Choose group'}` : `Workspace: ${workspace?.title || 'Choose workspace'}`
  const unavailable = Boolean(holds.error || groups.error || workspaces.error)
  const ready = Boolean(holds.data && groups.data && workspaces.data && !unavailable)
  const refresh = () => { holds.refresh(); groups.refresh(); workspaces.refresh() }
  const mutate = async (url: string, body: Record<string, unknown>, success: string) => {
    setBusy(true); setError(''); setNotice('')
    try {
      await fetchJson(url, { method: 'POST', headers: { 'x-operator-authority': 'true' }, body: { ...body, actor: 'operator-ui' } })
      setPending(null); setNotice(success); refresh()
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }
  return <details className="operator-hold-controls">
    <summary>Operator holds · {targetName}{!ready ? ' · unavailable or loading' : ` · ${relevant.length} active`}</summary>
    <section aria-label="Operator hold controls" aria-busy={busy || holds.isFetching}>
      <div className="button-row"><h3>Operator holds</h3><button ref={helpButton} type="button" aria-label="About operator holds" aria-haspopup="dialog" aria-expanded={help} onClick={() => setHelp(true)}>Info</button><button type="button" disabled={busy || holds.isFetching} onClick={refresh}>{holds.isFetching ? 'Refreshing…' : 'Refresh holds'}</button></div>
      <p className="muted">Pause new work in the named scope; already claimed work drains to a safe handoff. Resuming one hold leaves other controls in force.</p>
      {unavailable && <p role="alert">Hold state unavailable. Refresh before making changes.</p>}
      {!holds.data && !holds.error && <p role="status">Loading hold state…</p>}
      {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}{holds.isFetching ? ' Refreshing effective state…' : holds.error ? ' Hold refresh failed.' : ''}</p>}
      <fieldset disabled={busy || Boolean(pending)}>
        <legend>Pause scope</legend>
        {(!workspaceId || admin) && <label>Scope <select aria-label="Hold scope" value={scope} onChange={event => { setScope(event.target.value as OperatorHoldScope); setTarget(event.target.value === 'group' ? groupId : ''); setNotice('') }}><option value="runtime">Runtime · all workspaces</option>{(admin || groupId) && <option value="group">Group</option>}{admin && <option value="workspace">Workspace</option>}</select></label>}
        {admin && scope !== 'runtime' && <label>{scope === 'group' ? 'Group' : 'Workspace'} <select aria-label={scope === 'group' ? 'Hold group' : 'Hold workspace'} value={target} onChange={event => setTarget(event.target.value)}><option value="">Choose {scope}</option>{(scope === 'group' ? groupList.map(entry => ({ id: entry.id, title: entry.title })) : workspaces.data?.workspaces || []).map(entry => <option key={entry.id} value={entry.id}>{entry.title || entry.id}</option>)}</select></label>}
        <p><strong>{targetName}</strong></p>
        <fieldset><legend>Families · none selected means all families</legend>{FAMILIES.map(family => <label key={family}><input type="checkbox" checked={families.includes(family)} onChange={event => setFamilies(value => event.target.checked ? [...value, family] : value.filter(entry => entry !== family))} />{family}</label>)}</fieldset>
        <label>Reason <input value={reason} onChange={event => setReason(event.target.value)} /></label>
        <button type="button" disabled={!ready || !validTarget} onClick={() => setPending({ scope, scopeId: target, families: [...families], reason })}>Pause new work…</button>
      </fieldset>
      {pending && <div className="operator-hold-confirm" aria-label="Confirm operator hold"><p>Pause new work in <strong>{targetName}</strong> for <strong>{pending.families.join(', ') || 'all families'}</strong>? Existing claims may finish to a safe handoff.</p>{pending.reason && <p>Reason: {pending.reason}</p>}<button type="button" disabled={busy || !ready} onClick={() => mutate('/api/operator/holds', { scope: pending.scope, workspaceId: pending.scope === 'workspace' ? pending.scopeId : undefined, groupId: pending.scope === 'group' ? pending.scopeId : undefined, families: pending.families, reason: pending.reason }, 'Hold created.')}>{busy ? 'Saving…' : 'Confirm pause'}</button><button type="button" disabled={busy} onClick={() => setPending(null)}>Cancel</button></div>}
      <h4>Holds affecting this scope</h4>
      {ready && relevant.length === 0 && <p>No active operator holds apply here. Other workspace, family, agent or release controls may still stop work.</p>}
      {relevant.map(hold => {
        const own = hold.scope === scope && (scope === 'runtime' || hold.scopeId === target)
        return <article key={hold.id} className="operator-hold-row"><p><strong>{sourceName(hold)}</strong> · {hold.state} · {hold.families?.join(', ') || 'all families'}{!own && <span> · {hold.scope === 'workspace' && scope === 'group' ? 'member workspace only' : 'inherited'}</span>}</p><p>{hold.reason || 'No reason recorded'} · {hold.inFlight} in flight</p>{own ? <button type="button" disabled={busy || !ready || Boolean(pending)} onClick={() => mutate(`/api/operator/holds/${encodeURIComponent(hold.id)}/end`, {}, 'This hold ended; other holds remain in force.')}>Resume {sourceName(hold)}</button> : <p className="muted">Resume this hold at its source scope in Admin.</p>}</article>
      })}
      {scope === 'workspace' && workspace && ['paused', 'draining'].includes(workspace.status) && <p>Workspace status is {workspace.status}; ending an operator hold does not change that separate control.</p>}
      <div ref={dialogHost} onKeyDown={event => {
        if (event.key !== 'Tab') return
        const nodes = [...(dialogHost.current?.querySelectorAll<HTMLElement>('button, a[href]') || [])]
        if (!nodes.length) return
        const index = nodes.indexOf(document.activeElement as HTMLElement)
        if (event.shiftKey && index <= 0) { event.preventDefault(); nodes.at(-1)?.focus() }
        else if (!event.shiftKey && (index === -1 || index === nodes.length - 1)) { event.preventDefault(); nodes[0].focus() }
      }}><DetailModal open={help} title="Operator hold scopes and recovery" onClose={closeHelp}><p>Runtime holds cover every workspace. Group holds follow current managed membership. Workspace holds cover one workspace. Family selection narrows each hold independently.</p><p>Holds compose: any applicable paused hold prevents continuation; draining holds prevent new work while owned work reaches a safe handoff. In-flight counts include implementation, review and QA claims. Member workspace holds affect only that member, not the entire Group.</p><p>Resume ends exactly the selected hold. It never clears another hold, workspace status, family policy, agent pause, release hold or restart drain.</p><a href="/docs/user/USER_MANUAL.html#operator-holds" target="_blank" rel="noreferrer">Operator holds manual</a></DetailModal></div>
    </section>
  </details>
}
