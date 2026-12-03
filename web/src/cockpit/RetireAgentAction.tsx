import * as React from 'react'
import { useRef, useState } from 'react'
import type { NamespaceAgentEntry, TaskGraphResponse, TaskNode } from '../types'
import { fetchJson } from '../utils'
import type { AttentionSignal } from './types'

type Props = {
  namespace: string
  signal: AttentionSignal
  onRefresh: () => void
}
type Snapshot = { agent: NamespaceAgentEntry; tasks: TaskNode[] }

// Read the complete workspace graph, not the health signal's single representative task.
async function readSnapshot(namespace: string, signal: AttentionSignal): Promise<Snapshot> {
  // Retirement targets ended identities, so this lookup reads expired history explicitly.
  const query = new URLSearchParams({ namespace, workspaceId: signal.workspaceId, includeExpired: 'true' })
  const taskQuery = new URLSearchParams({ namespace, listId: `${namespace}::workspace-${signal.workspaceId}` })
  const [roster, graph] = await Promise.all([
    fetchJson<{ ok: boolean; namespace: string; agents: NamespaceAgentEntry[] }>(`/api/workspaces/agents?${query}`),
    fetchJson<TaskGraphResponse>(`/api/tasks/graph?${taskQuery}`)
  ])
  if (!roster.ok || roster.namespace !== namespace || !Array.isArray(roster.agents) ||
      !graph.ok || graph.namespace !== namespace || graph.listId !== taskQuery.get('listId') || !Array.isArray(graph.graph?.tasks)) {
    throw new Error('Current agent and assignment data is unavailable. Refresh before retiring.')
  }
  const agent = roster.agents.find(candidate => candidate.id === signal.subject.id && candidate.workspaceId === signal.workspaceId)
  if (!agent) throw new Error('Agent record is unavailable in this workspace. Refresh before retiring.')
  return { agent, tasks: graph.graph.tasks.filter(task =>
    (task.assignedAgentId ?? task.metadata?.assignedAgentId) === agent.id && !['done', 'cancelled'].includes(task.status)) }
}

const inactive = (agent: NamespaceAgentEntry) =>
  agent.isLive !== true && (agent.status === 'expired' || agent.status === 'transport_dead')

export function RetireAgentAction({ namespace, signal, onRefresh }: Props) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retired, setRetired] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const generation = useRef(0)
  const cancel = () => {
    generation.current++
    setOpen(false)
    setSnapshot(null)
    setError(null)
    setPending(false)
    opener.current?.focus()
  }
  const inspect = async () => {
    const request = ++generation.current
    setOpen(true)
    setPending(true)
    setError(null)
    setSnapshot(null)
    try {
      const next = await readSnapshot(namespace, signal)
      if (request === generation.current) setSnapshot(next)
    } catch (cause) {
      if (request === generation.current) setError(cause instanceof Error ? cause.message : 'Could not read current assignments.')
    } finally {
      if (request === generation.current) setPending(false)
    }
  }
  const confirm = async () => {
    if (pending || !snapshot || !inactive(snapshot.agent) || snapshot.tasks.length) return
    setPending(true)
    setError(null)
    try {
      // Re-read immediately before the write; the endpoint still owns the final inactive CAS.
      const current = await readSnapshot(namespace, signal)
      setSnapshot(current)
      if (!inactive(current.agent) || current.tasks.length) {
        setError('Agent or assignments changed. Review the refreshed record before retiring.')
        onRefresh()
        return
      }
      const result = await fetchJson<{ ok: boolean; error?: string }>(`/api/workspaces/agents/unregister?${new URLSearchParams({ namespace })}`, {
        method: 'POST', body: { agentId: current.agent.id, reason: 'operator', inactiveOnly: true }
      })
      if (!result.ok) throw new Error(result.error || 'Agent changed; refresh before retiring.')
      setRetired(true)
      setOpen(false)
      onRefresh()
    } catch (cause) {
      // Never optimistically close the record after a failed or ambiguous response.
      setSnapshot(null)
      setError(cause instanceof Error ? cause.message : 'Retirement failed. Refresh before trying again.')
      onRefresh()
    } finally {
      setPending(false)
    }
  }

  if (retired) return <p role="status">Agent retired; history retained. Refreshing health and roster.</p>
  return <div>
    <button type="button" className="secondary" ref={opener} onClick={() => void inspect()} disabled={pending || open}>Retire agent</button>
    {open ? <div role="group" aria-label={`Retire ${signal.subject.label}`}>
      <p>Retire <strong>{snapshot?.agent.displayName || signal.subject.label}</strong> · {signal.subject.id} · {signal.workspaceTitle || signal.workspaceId}?</p>
      {pending ? <p role="status">Checking current agent and assignments…</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {snapshot ? <>
        <p>Current status: {snapshot.agent.status}. Outstanding assignments: {snapshot.tasks.length}.</p>
        {snapshot.agent.isLead ? <p>This is the workspace lead. Retirement clears lead ownership; the workspace will need a new lead.</p> : null}
        {snapshot.tasks.length ? <>
          <ul>{snapshot.tasks.map(task => <li key={task.id}>{task.title} · {task.status} · {task.id}</li>)}</ul>
          <p>Ask the workspace lead to reconcile these assignments first, including held or blocked work. This action does not complete or cancel tasks, or release holds.</p>
        </> : <p>No outstanding assignments were found in this workspace.</p>}
        {!inactive(snapshot.agent) ? <p role="alert">This record is no longer inactive. Recheck health; retirement is unavailable.</p> : null}
      </> : null}
      <p>History is retained. Retirement closes the record and detaches its session and terminal binding; it does not stop a process. If work arrives during confirmation, existing assignment recovery may reassign it or return an active stage to its queue. Holds remain in place.</p>
      <button type="button" onClick={() => void confirm()} disabled={pending || !snapshot || !inactive(snapshot.agent) || snapshot.tasks.length > 0}>Confirm retirement</button>{' '}
      <button type="button" className="secondary" onClick={cancel} disabled={pending}>Cancel</button>{' '}
      <button type="button" className="secondary" onClick={() => void inspect()} disabled={pending}>Refresh assignments</button>
    </div> : null}
  </div>
}
