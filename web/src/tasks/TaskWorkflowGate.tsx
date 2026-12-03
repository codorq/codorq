import React, { useState } from 'react'
import type { TaskGraphResponse, TaskNode } from '../types.js'
import { useResource } from '../lib/useResource.js'
import { fetchJson } from '../utils.js'
import { workflowGate } from './workflowGate.js'

export function TaskWorkflowGate({
  namespace,
  workspaceId,
  taskId,
  listId,
  initialTasks
}: {
  namespace: string
  workspaceId?: string
  taskId: string
  listId: string
  initialTasks?: TaskNode[]
}) {
  const graph = useResource<TaskGraphResponse>(`task-workflow:${namespace}:${listId}`,
    () => fetchJson<TaskGraphResponse>(`/api/tasks/graph?namespace=${encodeURIComponent(namespace)}&listId=${encodeURIComponent(listId)}`), { refreshIntervalMs: 30_000 })
  const listInitialTasks = !graph.data && !graph.error && initialTasks?.some((candidate) => candidate.id === taskId && candidate.listId === listId)
    ? initialTasks.filter((candidate) => candidate.listId === listId)
    : undefined
  const activeTasks = graph.data?.graph?.tasks ?? listInitialTasks
  const task = activeTasks?.find(task => task.id === taskId && task.listId === listId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const model = task && activeTasks ? workflowGate(task, activeTasks) : undefined
  const change = async (action: 'approve' | 'release-execution') => {
    if (busy || graph.isFetching || graph.error || !workspaceId || !model || (action === 'approve' ? !model.approve : !model.release)) return
    setBusy(true); setError('')
    try {
      await fetchJson(`/api/workflows/${action}?namespace=${encodeURIComponent(namespace)}`, { method: 'POST', body: { workspaceId, summaryTaskId: taskId, actor: 'HUMAN' } })
      graph.refresh()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }
  return <section className="task-workflow-gate" aria-label="Task workflow">
    <h4>Task workflow{task ? ` · ${task.title}` : ''}</h4>
    {graph.error || error ? <p role="alert">{error || graph.error?.message} <button type="button" onClick={graph.refresh}>Retry</button></p> : null}
    {!model ? <p role="status">{graph.error ? 'Workflow data unavailable.' : 'Loading task workflow…'}</p> : <>
      <p className="muted">{model.summary ? 'Summary / container' : 'Executable leaf'}{task?.metadata?.parentTaskId ? ` · child of ${activeTasks?.find(parent => parent.id === task.metadata?.parentTaskId)?.title || 'parent task'}` : ' · root task'} · controls apply only to this named task.</p>
      {model.summary && <p>Planning prerequisites: {model.planning} ({model.planningOpen} open). Execution: {model.execution} leaves ({model.active} active, {model.tested} tested awaiting delivery / closure, {model.done} done).</p>}
      <p><strong>Next action:</strong> {model.next}</p>
      {!graph.error && workspaceId && <div className="button-row">
        {model.approve && <button type="button" disabled={busy || graph.isFetching} onClick={() => void change('approve')}>Approve plan</button>}
        {model.release && <button type="button" disabled={busy || graph.isFetching} onClick={() => void change('release-execution')}>Release execution</button>}
      </div>}
    </>}
    <a href="/docs/user/USER_MANUAL.html#summary-task-workflow-gate" target="_blank" rel="noreferrer">Task planning and execution help</a>
  </section>
}
