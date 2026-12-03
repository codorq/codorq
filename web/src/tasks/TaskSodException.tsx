import { useEffect, useState } from 'react'
import { readSodException, sodExceptionFor, sodExceptionStage } from '../../../src/core/sod-exception.js'
import type { NamespaceAgentEntry } from '../types.js'
import { useResource } from '../lib/useResource.js'
import { fetchJson, readString } from '../utils.js'

type ExceptionTask = { id: string; status: string; updatedAt?: string; metadata?: Record<string, unknown> }

export function TaskSodException({ task, namespace, onUpdated }: { task: ExceptionTask; namespace: string; onUpdated?: () => void }) {
  const [open, setOpen] = useState(false)
  const [agentId, setAgentId] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [metadata, setMetadata] = useState(task.metadata)
  useEffect(() => {
    setMetadata(task.metadata)
    setAgentId('')
    setReason('')
    setMessage('')
    setError('')
  }, [task.id, task.updatedAt])
  const workspaceId = readString(metadata?.workspaceId)
  const stage = sodExceptionStage(task.status)
  const exception = readSodException(metadata)
  const active = exception && sodExceptionFor(metadata, task.status, exception.agentId)
  const agents = useResource<{ ok: boolean; agents: NamespaceAgentEntry[] }>(
    `sod-exception-agents:${namespace}`,
    () => fetchJson(`/api/workspaces/agents?namespace=${encodeURIComponent(namespace)}`),
    { enabled: open && Boolean(workspaceId) }
  )
  const candidates = (agents.data?.agents ?? []).filter(agent => agent.workspaceId === workspaceId && agent.status === 'active' && agent.isLive &&
    (stage === 'review' ? agent.roles.includes('reviewer') : stage === 'qa' && agent.roles.includes('qa')))
  const commit = readString((metadata?.evidence as Record<string, unknown> | undefined)?.commit)
  const canGrant = Boolean(workspaceId && commit && ['ready_for_review', 'ready_for_qa'].includes(task.status) && reason.trim() && candidates.some(agent => agent.id === agentId))
  const update = async (revoke = false) => {
    if (busy || (!revoke && !canGrant)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await fetchJson<{ ok: boolean; task: ExceptionTask }>('/api/tasks/update', { method: 'POST', body: { id: task.id, metadata: {
        ...(!revoke ? { assignedAgentId: agentId } : {}),
        routing: { sodException: revoke ? null : { authorize: true, stage, agentId, reason: reason.trim() } }
      } } })
      setMetadata(result.task.metadata)
      setAgentId('')
      setReason('')
      setMessage(revoke ? 'Exception revoked.' : 'Exception authorized. Verification will be recorded as not independent.')
      onUpdated?.()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }
  return <details className="task-sod-exception" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Explicit review or QA exception{active ? ' · Authorized' : ''}</summary>
    <p className="muted">Independent review and QA are the default. Accept a named agent’s prior participation for this candidate and stage with an audited exception.</p>
    {exception && <p>Verification is not independent. {exception.stage} by {exception.agentId}; authorized by {exception.authorizedBy} at {exception.authorizedAt}. Reason: {exception.reason}. Candidate: <code>{exception.candidateCommit}</code>. {active ? 'Active for this candidate and stage.' : 'Inactive for this candidate or stage.'}</p>}
    <label>Agent<select aria-label="Exception agent" value={agentId} onChange={event => setAgentId(event.target.value)}>
      <option value="">Choose agent…</option>
      {candidates.map(agent => <option key={agent.id} value={agent.id}>{agent.displayName} ({agent.id})</option>)}
    </select></label>
    <label>Reason<textarea aria-label="Exception reason" value={reason} onChange={event => setReason(event.target.value)} /></label>
    <div className="toolbar">
      <button type="button" className="secondary compact" disabled={!canGrant || busy} onClick={() => update()}>Authorize exception and assign</button>
      {exception && <button type="button" className="secondary compact" disabled={busy} onClick={() => update(true)}>Revoke exception</button>}
    </div>
    {!canGrant && <p className="muted">Requires a queued review or QA stage, candidate commit, live agent with the stage role, and a reason. Other assignment and claim checks still apply.</p>}
    {agents.error && <p role="alert">Agent roster unavailable: {agents.error.message}</p>}
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
  </details>
}
