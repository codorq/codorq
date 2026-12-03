import { TaskWorkflowGate } from '../../tasks/TaskWorkflowGate.js'
import { useMemo, useState } from 'react'
import type { ChannelMessage, NamespaceAgentEntry, TaskEvent, WorkspaceTerminalSessionView } from '../../types'
import { useResource } from '../../lib/useResource'
import { fetchJson, formatEventLabel, formatEventSummary, formatTs, readString } from '../../utils'
import { useToast } from '../../useToast'
import { getPriorityShortLabel } from '../../shared/priority'
import { getComplexityLabel } from '../../shared/complexity'
import { formatTaskStatus } from '../../shared/status'
import { agentDisplayLabel } from '../../shared/agentNames'
import { resolveTaskInspectorWorkspaceId } from '../workspace-routing'
import { buildReassignmentCandidates, getTaskReassignmentRequiredRoles, selectReassignmentCandidates } from '../reassignment-candidates'

type TaskGetResponse = {
  ok: boolean
  task?: {
    id: string
    listId: string
    title: string
    displayRef?: string
    summaryTitle?: string
    summaryTaskId?: string
    status: string
    priority?: number
    complexity?: number
    ownerAgent?: string
    description?: string
    updatedAt: string
    blockedBy?: string[]
    dependsOn?: string[]
    isReady?: boolean
    metadata?: {
      workspaceId?: string
      parentSummaryTaskId?: string
      parentTaskId?: string
      blockedReason?: string
      waitingForHumanReason?: string
      assignedAgentId?: string
      requiredRoles?: string[]
      acceptanceCriteria?: string[]
      testPlan?: string[]
      [k: string]: unknown
    }
  }
}

type Props = {
  namespace: string
  taskId: string
  workspaceId?: string
}

type AgentsResponse = { ok: boolean; agents: NamespaceAgentEntry[] }
type SessionsResponse = { ok: boolean; sessions: WorkspaceTerminalSessionView[] }
type ChannelHistoryResponse = { ok?: boolean; items: ChannelMessage[] }
type TaskEventsResponse = { ok: boolean; items?: TaskEvent[] }
type AgentBindingResponse = {
  ok: boolean
  binding: null | {
    agentId: string
    sessionId?: string
    tmuxSessionName?: string
    tmuxWindowIndex?: number
    tmuxPaneIndex?: number
    weztermWindowId?: string
    paneTitle?: string
    lastHeartbeatAt?: string
    status: 'live' | 'stale' | 'transport_dead'
    updatedAt: string
  }
}

function channelTopic(workspaceId: string | undefined, assignedAgentId: string | undefined, leadAgentId: string | undefined): string | null {
  if (!workspaceId) return null
  if (assignedAgentId) return `workspace/${workspaceId}/agent/${assignedAgentId}`
  if (leadAgentId) return `workspace/${workspaceId}/agent/${leadAgentId}`
  return `workspace/${workspaceId}/lead`
}

function blockerReason(task: TaskGetResponse['task']): string {
  const metadata = task?.metadata
  return readString(metadata?.blockedReason) ||
    readString(metadata?.waitingForHumanReason) ||
    (task?.blockedBy?.length ? `Blocked by ${task.blockedBy.length} dependency task${task.blockedBy.length === 1 ? '' : 's'}.` : '') ||
    (task?.status === 'blocked' ? 'No blocker reason recorded.' : 'Task is not blocked.')
}

export function TaskInspectorPanel({ namespace, taskId, workspaceId: selectedWorkspaceId }: Props) {
  const { addToast } = useToast()
  const [instruction, setInstruction] = useState('')
  const [reassignAgentId, setReassignAgentId] = useState('')
  const [showExpiredCandidates, setShowExpiredCandidates] = useState(false)
  const [busyAction, setBusyAction] = useState<'instruction' | 'ready' | 'reassign' | 'focus' | null>(null)

  const { data, status, error, refresh } = useResource<TaskGetResponse>(
    `cockpit-task:${taskId}`,
    () => fetchJson<TaskGetResponse>(`/api/tasks/get?taskId=${encodeURIComponent(taskId)}`),
    { isEmpty: (response) => !response.task }
  )

  const task = data?.task
  const workspaceId = resolveTaskInspectorWorkspaceId(selectedWorkspaceId, task?.metadata?.workspaceId)
  const assigned = task?.metadata?.assignedAgentId
  const roles = task?.metadata?.requiredRoles ?? []
  const summaryTaskId = task?.summaryTaskId ||
    task?.metadata?.parentSummaryTaskId ||
    task?.metadata?.parentTaskId

  const summary = useResource<TaskGetResponse>(
    `cockpit-task-summary:${summaryTaskId ?? '-'}`,
    () => summaryTaskId && summaryTaskId !== taskId
      ? fetchJson<TaskGetResponse>(`/api/tasks/get?taskId=${encodeURIComponent(summaryTaskId)}`)
      : Promise.resolve({ ok: true }),
    { enabled: Boolean(summaryTaskId && summaryTaskId !== taskId) }
  )

  const agents = useResource<AgentsResponse>(
    // Expired identities are read only once the operator opens the escape hatch below.
    `cockpit-task-agents:${namespace}:${workspaceId ?? '-'}:${showExpiredCandidates ? 'history' : 'live'}`,
    () => fetchJson<AgentsResponse>(`/api/workspaces/agents?${new URLSearchParams({
      namespace,
      ...(workspaceId ? { workspaceId } : {}),
      ...(showExpiredCandidates ? { includeExpired: 'true' } : {})
    })}`),
    { refreshIntervalMs: 60_000 }
  )

  const sessions = useResource<SessionsResponse>(
    `cockpit-task-sessions:${workspaceId ?? '-'}`,
    () => workspaceId
      ? fetchJson<SessionsResponse>(`/api/workspaces/sessions?workspaceId=${encodeURIComponent(workspaceId)}&namespace=${encodeURIComponent(namespace)}`)
      : Promise.resolve({ ok: true, sessions: [] }),
    { enabled: Boolean(workspaceId), refreshIntervalMs: 30_000 }
  )

  const workspaceAgents = useMemo(
    () => (agents.data?.agents ?? []).filter((agent) => !workspaceId || agent.workspaceId === workspaceId),
    [agents.data, workspaceId]
  )
  const leadAgent = workspaceAgents.find((agent) => agent.isLead)
  const selectedAgent = workspaceAgents.find((agent) => agent.id === assigned)
  const terminalSession = (sessions.data?.sessions ?? []).find((session) => session.agentId === assigned)
  const targetTopic = channelTopic(workspaceId, assigned, leadAgent?.id)
  const targetLabel = assigned
    ? selectedAgent?.displayName || assigned
    : leadAgent?.displayName || 'workspace lead'

  const history = useResource<ChannelHistoryResponse>(
    `cockpit-task-channel:${targetTopic ?? '-'}`,
    () => targetTopic
      ? fetchJson<ChannelHistoryResponse>(`/api/channels/history?topic=${encodeURIComponent(targetTopic)}&pageSize=6`)
      : Promise.resolve({ items: [] }),
    {
      enabled: Boolean(targetTopic),
      refreshIntervalMs: 30_000,
      isEmpty: (response) => response.items.length === 0
    }
  )

  const taskEvents = useResource<TaskEventsResponse>(
    `cockpit-task-events:${task?.listId ?? '-'}:${taskId}`,
    () => task?.listId
      ? fetchJson<TaskEventsResponse>(`/api/tasks/events?namespace=${encodeURIComponent(namespace)}&listId=${encodeURIComponent(task.listId)}&taskId=${encodeURIComponent(taskId)}&pageSize=200`)
      : Promise.resolve({ ok: true, items: [] }),
    {
      enabled: Boolean(task?.listId),
      refreshIntervalMs: 30_000,
      isEmpty: (response) => (response.items ?? []).length === 0
    }
  )
  const allTaskEvents = taskEvents.data?.items ?? []
  const reassignCandidates = useMemo(
    () => buildReassignmentCandidates(task, workspaceAgents, allTaskEvents),
    [task, workspaceAgents, allTaskEvents]
  )
  const reassignOptions = useMemo(
    () => selectReassignmentCandidates(reassignCandidates, { showExpired: showExpiredCandidates }),
    [reassignCandidates, showExpiredCandidates]
  )
  const hiddenCandidateCount = reassignCandidates.length - reassignOptions.length
  // Collapsing the escape hatch must invalidate a pick made behind it, or Apply would write an
  // identity the operator can no longer see in the menu.
  const selectedReassignOption = reassignOptions.find((option) => option.agent.id === reassignAgentId)
  const effectiveReassignAgentId = selectedReassignOption ? reassignAgentId : ''
  const stageRequiredRoles = getTaskReassignmentRequiredRoles(task)

  const binding = useResource<AgentBindingResponse>(
    `cockpit-task-binding:${workspaceId ?? '-'}:${assigned ?? '-'}`,
    () => workspaceId && assigned
      ? fetchJson<AgentBindingResponse>(`/api/agents/${encodeURIComponent(assigned)}/binding?workspaceId=${encodeURIComponent(workspaceId)}`)
      : Promise.resolve({ ok: true, binding: null }),
    {
      enabled: Boolean(workspaceId && assigned),
      refreshIntervalMs: 30_000,
      isEmpty: (response) => response.binding === null
    }
  )

  const summaryTitle = task?.summaryTitle || summary.data?.task?.title
  const humanOwned = task?.ownerAgent === 'human'
    || task?.metadata?.requiredActor === 'operator'
    || task?.metadata?.blockedReason === 'awaiting_operator'
  const hasSpecificHumanAction = Boolean(task?.metadata?.waitingForHumanReason || task?.metadata?.waitingForHumanApprovalId)
  const canMarkReady = task?.status === 'blocked' && (!humanOwned || hasSpecificHumanAction)
  const canReassign = Boolean(
    task &&
    workspaceId &&
    effectiveReassignAgentId &&
    effectiveReassignAgentId !== assigned &&
    selectedReassignOption &&
    !selectedReassignOption.disabled
  )
  const focusBinding = binding.data?.binding || null
  const canFocus = Boolean(
    workspaceId &&
    assigned &&
    focusBinding &&
    focusBinding.status !== 'transport_dead'
  )
  const recentTaskEvents = useMemo(
    () => allTaskEvents.slice(0, 4),
    [allTaskEvents]
  )
  const terminalStateLabel = assigned
    ? !workspaceId
      ? 'workspace unavailable'
      : binding.status === 'loading' || sessions.status === 'loading'
      ? 'checking…'
      : focusBinding
      ? `${focusBinding.status}${focusBinding.paneTitle ? ` · ${focusBinding.paneTitle}` : ''}`
      : terminalSession
        ? `${terminalSession.sessionStatus} · no binding`
        : binding.status === 'error' || sessions.status === 'error'
          ? 'unavailable'
          : 'no binding'
    : 'no assigned agent'
  const focusDisabledReason = !assigned
    ? 'No assigned agent.'
    : binding.status === 'loading'
      ? 'Checking terminal binding.'
    : !focusBinding
      ? 'No live terminal binding found.'
      : focusBinding.status === 'transport_dead'
        ? 'Linked terminal binding is transport-dead.'
        : 'Focus linked terminal'

  const postInstruction = async () => {
    if (!task || !workspaceId || !targetTopic || !instruction.trim()) return
    setBusyAction('instruction')
    try {
      const payload = {
        event: 'operator_instruction',
        taskId: task.id,
        taskTitle: task.title,
        summaryTaskId: summaryTaskId || undefined,
        summaryTitle: summaryTitle || undefined,
        note: instruction.trim()
      }
      await fetchJson('/api/channels/post', {
        method: 'POST',
        body: {
          topic: targetTopic,
          workspaceId,
          sender: 'Operator',
          message: JSON.stringify(payload),
          type: 'instruction',
          ...(assigned ? { audience: [{ type: 'agent', agentId: assigned }] } : {})
        }
      })
      setInstruction('')
      history.refresh()
      addToast('Instruction posted.', 'success')
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const markReady = async () => {
    if (!task || !canMarkReady) return
    setBusyAction('ready')
    try {
      const metadata = {
        ...(task.metadata || {}),
        blockedReason: null,
        waitingForHumanReason: null,
        operatorUnblockedAt: new Date().toISOString()
      }
      await fetchJson('/api/tasks/update', {
        method: 'POST',
        body: { id: task.id, status: 'ready', metadata }
      })
      await refresh()
      addToast('Task marked ready.', 'success')
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const reassignTask = async () => {
    if (!task || !canReassign) return
    setBusyAction('reassign')
    try {
      await fetchJson('/api/tasks/update', {
        method: 'POST',
        body: {
          id: task.id,
          metadata: {
            ...(task.metadata || {}),
            assignedAgentId: effectiveReassignAgentId,
            requiredRoles: stageRequiredRoles.length > 0 ? stageRequiredRoles : task.metadata?.requiredRoles,
            reassignedAt: new Date().toISOString(),
            reassignedFrom: assigned || null,
            // The escape hatch's whole point is a deliberate re-pin onto an unreachable identity;
            // the server's status-reachability check otherwise rejects it unconditionally. Set
            // explicitly (not omitted) so a stale true from a prior hatch pick never survives an
            // ordinary reassignment.
            forceAssignment: selectedReassignOption?.availability === 'expired'
          }
        }
      })
      setReassignAgentId('')
      await refresh()
      addToast('Task reassigned.', 'success')
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const focusTerminal = async () => {
    if (!workspaceId || !assigned) return
    setBusyAction('focus')
    try {
      await fetchJson(`/api/agents/${encodeURIComponent(assigned)}/focus?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'POST'
      })
      addToast('Terminal focused.', 'success')
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <div className="cockpit-inspector-panel">
      <div className="cockpit-pane-head">
        <h4>Task</h4>
        <button className="cockpit-icon-btn" onClick={refresh} title="Refresh">↻</button>
      </div>

      {error && <p className="danger-text">{error.message}</p>}
      {status === 'loading' && <p className="muted">Loading…</p>}
      {status === 'empty' && <p className="muted">Task {taskId} not found.</p>}

      {task && (
        <>
          <div className="cockpit-task-context">
            {summaryTaskId && summaryTaskId !== taskId && summary.status === 'loading' && <p className="muted">Loading summary…</p>}
            {summary.error && <p className="danger-text">Summary unavailable: {summary.error.message}</p>}
            {summaryTitle && <p className="muted cockpit-task-summary">{summaryTitle}</p>}
            <h5 className="cockpit-inspector-title">{task.title}</h5>
          </div>
          <dl className="cockpit-inspector-dl">
            <dt className="muted">Status</dt>
            <dd><span className={`status-pill status-${task.status}`}>{formatTaskStatus(task.status)}</span></dd>
            <dt className="muted">Priority</dt>
            <dd>{getPriorityShortLabel(task.priority)}</dd>
            <dt className="muted">Complexity</dt>
            <dd>{getComplexityLabel(task.complexity)}</dd>
            <dt className="muted">Assigned</dt>
            <dd>{assigned ? <span title={assigned}>{agentDisplayLabel(assigned, selectedAgent?.operatorLabel || selectedAgent?.displayName)}</span> : <span className="muted">unassigned</span>}</dd>
            <dt className="muted">Roles</dt>
            <dd>{roles.length > 0 ? roles.join(', ') : <span className="muted">—</span>}</dd>
            <dt className="muted">Blocked by</dt>
            <dd>{task.blockedBy?.length ? task.blockedBy.map((id) => <code key={id} className="cockpit-mono-small">{id}</code>) : <span className="muted">none</span>}</dd>
            <dt className="muted">Updated</dt>
            <dd>{formatTs(task.updatedAt)}</dd>
            <dt className="muted">Task ID</dt>
            <dd><code className="cockpit-mono-small">{task.id}</code></dd>
          </dl>

          <TaskWorkflowGate key={task.id} namespace={namespace} workspaceId={workspaceId} taskId={task.id} listId={task.listId} />
          <section className="cockpit-action-panel">
            <div className="cockpit-action-head">
              <strong>Operator action</strong>
              <span className={`status-pill ${task.status === 'blocked' ? 'status-blocked' : 'status-ready'}`}>
                {task.status === 'blocked' ? 'blocked' : 'inspect'}
              </span>
            </div>
            <p className="muted cockpit-action-reason">{blockerReason(task)}</p>

            <div className="cockpit-terminal-state">
              <span className="muted">Terminal</span>
              <span>{terminalStateLabel}</span>
              <button
                className="secondary compact"
                onClick={focusTerminal}
                disabled={!canFocus || busyAction === 'focus'}
                title={focusDisabledReason}
              >
                {busyAction === 'focus' ? 'Focusing…' : 'Focus terminal'}
              </button>
            </div>
            {binding.error && <p className="danger-text">Terminal binding unavailable: {binding.error.message}</p>}
            {sessions.error && <p className="danger-text">Terminal sessions unavailable: {sessions.error.message}</p>}

            <div className="cockpit-instruction-box">
              <label className="muted" htmlFor={`instruction-${task.id}`}>Instruction to {targetLabel}</label>
              <textarea
                id={`instruction-${task.id}`}
                value={instruction}
                onChange={(event) => setInstruction(event.target.value)}
                placeholder="Send a precise instruction or unblock note."
                rows={3}
              />
              <button
                className="primary compact"
                onClick={postInstruction}
                disabled={!workspaceId || !targetTopic || !instruction.trim() || busyAction === 'instruction'}
              >
                {busyAction === 'instruction' ? 'Posting…' : 'Send instruction'}
              </button>
            </div>

            <div className="cockpit-task-actions-grid">
              <button
                className="secondary compact"
                onClick={markReady}
                disabled={!canMarkReady || busyAction === 'ready'}
                title={canMarkReady ? 'Move blocked task back to ready.' : humanOwned ? 'A specific operator decision must be recorded first.' : 'Only blocked tasks can be marked ready here.'}
              >
                {busyAction === 'ready' ? 'Updating…' : 'Mark ready'}
              </button>
              <select
                value={effectiveReassignAgentId}
                onChange={(event) => setReassignAgentId(event.target.value)}
                disabled={busyAction === 'reassign'}
                aria-label="Reassign task"
              >
                <option value="">Reassign…</option>
                {reassignOptions.map((option) => (
                  <option key={option.agent.id} value={option.agent.id} disabled={option.disabled}>
                    {option.label}
                  </option>
                ))}
              </select>
              <button
                className="secondary compact"
                onClick={reassignTask}
                disabled={!canReassign || busyAction === 'reassign'}
              >
                {busyAction === 'reassign' ? 'Reassigning…' : 'Apply'}
              </button>
            </div>
            {agents.status === 'loading' && <p className="muted">Loading reassignment candidates…</p>}
            {agents.error && <p className="danger-text">Agent roster unavailable: {agents.error.message}</p>}
            {/* Always offered: expired identities are not loaded until the hatch is opened, so a
                zero hidden count does not mean there is nothing behind it. */}
            <label className="muted cockpit-task-reassign-hatch">
              <input
                type="checkbox"
                checked={showExpiredCandidates}
                onChange={(event) => setShowExpiredCandidates(event.target.checked)}
              />
              {showExpiredCandidates
                ? 'Showing unreachable, ineligible and expired agents'
                : `Show ${hiddenCandidateCount} unreachable or ineligible agent${hiddenCandidateCount === 1 ? '' : 's'}, plus expired history`}
            </label>
          </section>

          <details className="cockpit-inspector-expander" open>
            <summary className="muted">Recent channel evidence</summary>
            <ul className="cockpit-inspector-list">
              {(history.data?.items ?? []).slice(0, 4).map((entry, index) => (
                <li className="cockpit-evidence-row" key={`${entry.timestamp}-${index}`}>
                  <span className="muted">{formatTs(entry.timestamp)}</span>
                  <strong>{entry.sender || 'unknown'}</strong>
                  <p>{entry.message}</p>
                </li>
              ))}
              {targetTopic && history.status === 'loading' && (
                <li className="muted">Loading recent channel messages…</li>
              )}
              {history.error && (
                <li className="danger-text">Channel evidence unavailable: {history.error?.message}</li>
              )}
              {history.status === 'empty' && (
                <li className="muted">No recent channel messages for this route.</li>
              )}
              {!targetTopic && <li className="muted">Channel route unavailable for this task.</li>}
            </ul>
          </details>

          <details className="cockpit-inspector-expander" open>
            <summary className="muted">Recent task evidence</summary>
            <ul className="cockpit-inspector-list">
              {recentTaskEvents.map((entry) => (
                <li className="cockpit-evidence-row" key={entry.id}>
                  <div className="task-inspector-event-head">
                    <strong>{formatEventLabel(entry.eventType)}</strong>
                    <span className="muted">{formatTs(entry.createdAt)}</span>
                  </div>
                  <p className="muted">{formatEventSummary(entry)}</p>
                </li>
              ))}
              {taskEvents.status === 'loading' && (
                <li className="muted">Loading recent task events…</li>
              )}
              {taskEvents.error && (
                <li className="danger-text">Task evidence unavailable: {taskEvents.error?.message}</li>
              )}
              {taskEvents.status === 'empty' && (
                <li className="muted">No recent task events for this task.</li>
              )}
            </ul>
          </details>

          {task.description && (
            <details className="cockpit-inspector-expander">
              <summary className="muted">Description</summary>
              <pre className="cockpit-inspector-pre">{task.description}</pre>
            </details>
          )}

          {task.metadata && (
            <details className="cockpit-inspector-expander">
              <summary className="muted">Inspect raw metadata</summary>
              <pre className="cockpit-inspector-pre">{JSON.stringify(task.metadata, null, 2)}</pre>
            </details>
          )}
        </>
      )}
    </div>
  )
}
