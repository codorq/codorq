import { TaskQualityActions } from './TaskQualityActions.js'
import { TaskSodException } from './TaskSodException.js'
import { TaskWorkflowGate } from './TaskWorkflowGate.js'
import { useEffect, useMemo, useState } from 'react'
import type { TaskNode, TaskEvent, ReviewFinding, QaResult, TaskReviewTimeline } from '../types'
import { fetchJson, formatTs, formatEventLabel, formatEventSummary, readString } from '../utils'
import { RawJsonDetails, StructuredDataSummary } from '../components'
import { relativeAgeFromIso, statusSeverity } from './taskAttention'
import { getPriorityShortLabel } from '../shared/priority'
import { getComplexityLabel } from '../shared/complexity'
import { formatTaskStatus } from '../shared/status'
import { resolveTaskAssignee } from './taskAssignee'
import { buildTaskRelations, type TaskRelationRef } from './taskRelations'
import { ReviewTimelineSection } from './ReviewTimeline'
import { validateTaskReadiness } from './readinessValidation'
import { TaskCompletionHelp } from './TaskCompletionHelp'
import { taskCompletionSummary } from './taskCompletion'
import { reportedEvidenceText } from '../../../src/core/integration-plan.js'
import {
  evaluateReleaseDispatchPolicy,
  type ReleaseSummary,
  type TaskReleaseExecution
} from './releaseHelpers'

const EMPTY_TASKS: TaskNode[] = []
const EMPTY_RELEASES: ReleaseSummary[] = []

type Props = {
  task: TaskNode | null
  workspaceId?: string
  namespace: string
  listId?: string
  agentLabel?: (id: string) => string | undefined
  tasks?: TaskNode[]
  releases?: ReleaseSummary[]
  onSelectTask?: (id: string) => void
  onTaskUpdated?: () => void
}

type FindingsResponse = { ok: boolean; findings?: ReviewFinding[] }
type QaResponse = { ok: boolean; results?: QaResult[] }
type EventsResponse = { ok: boolean; items?: TaskEvent[] }
type TimelineResponse = { ok: boolean; timeline?: TaskReviewTimeline | null }

function readCancellationOutcome(task: TaskNode): { reason: string; artifactRef?: string } | undefined {
  if (task.status !== 'cancelled') return undefined

  const metadata = (task.metadata ?? {}) as Record<string, unknown>
  const handoff = metadata.handoff
  const handoffSummary = handoff && typeof handoff === 'object' && !Array.isArray(handoff)
    ? readString((handoff as Record<string, unknown>).summary)
    : readString(handoff)
  const blockedReason = metadata.blockedReason
  const blockedReasonText = typeof blockedReason === 'object' && blockedReason !== null && !Array.isArray(blockedReason)
    ? readString((blockedReason as Record<string, unknown>).summary) ?? readString((blockedReason as Record<string, unknown>).severity)
    : readString(blockedReason)
  const waitingReason = readString(metadata.waitingForHumanReason)
  const reason = handoffSummary ?? blockedReasonText ?? waitingReason ?? 'No reason was recorded for this cancellation.'

  const evidence = metadata.evidence as Record<string, unknown> | undefined
  const artifactRef = readString(evidence?.branch) ?? readString(metadata.artifactPath)

  return { reason, artifactRef }
}

function TaskRelationList({ items, onSelectTask }: { items: TaskRelationRef[]; onSelectTask?: (id: string) => void }) {
  if (items.length === 0) return <span className="muted">none</span>

  return (
    <ul className="task-relation-list">
      {items.map((item) => (
        <li key={item.id}>
          {item.task && onSelectTask
            ? (
              <button
                type="button"
                className="task-relation-link"
                onClick={() => onSelectTask(item.id)}
                aria-label={`Open related task ${item.task.title}`}
              >
                <code>{item.id.slice(0, 8)}</code>
                <span className="task-relation-title">{item.task.title}</span>
                <span className={`status-badge status-${item.task.status}`}>{formatTaskStatus(item.task.status)}</span>
              </button>
              )
            : (
              <span className="task-relation-fallback">
                <code>{item.id.slice(0, 8)}</code>
                {item.task && <span className="task-relation-title">{item.task.title}</span>}
                {item.task && <span className={`status-badge status-${item.task.status}`}>{formatTaskStatus(item.task.status)}</span>}
              </span>
              )}
        </li>
      ))}
    </ul>
  )
}

export function TaskInspectorPanel({
  task,
  workspaceId,
  namespace,
  listId,
  agentLabel,
  tasks = EMPTY_TASKS,
  releases = EMPTY_RELEASES,
  onSelectTask,
  onTaskUpdated
}: Props) {
  const taskId = task?.id ?? ''
  const [findings, setFindings] = useState<ReviewFinding[]>([])
  const [qaResults, setQaResults] = useState<QaResult[]>([])
  const [events, setEvents] = useState<TaskEvent[]>([])
  const [timeline, setTimeline] = useState<TaskReviewTimeline | null>(null)
  const [loading, setLoading] = useState(false)
  const [qualityRevision, setQualityRevision] = useState(0)
  const [error, setError] = useState<string>('')
  const [taskReleaseExecution, setTaskReleaseExecution] = useState<TaskReleaseExecution>(() => {
    const raw = (task as { releaseExecution?: string | null } | null)?.releaseExecution
    return (raw === 'allow_early' || raw === 'hold' || raw === 'inherit') ? raw : 'inherit'
  })
  const [updatingExecution, setUpdatingExecution] = useState(false)
  const [executionUpdateSuccess, setExecutionUpdateSuccess] = useState('')

  useEffect(() => {
    const raw = (task as { releaseExecution?: string | null } | null)?.releaseExecution
    setTaskReleaseExecution((raw === 'allow_early' || raw === 'hold' || raw === 'inherit') ? raw : 'inherit')
  }, [task])

  const handleReleaseExecutionChange = async (next: TaskReleaseExecution) => {
    if (!task) return
    setUpdatingExecution(true)
    setExecutionUpdateSuccess('')
    try {
      await fetchJson('/api/tasks/update', {
        method: 'POST',
        body: {
          id: task.id,
          releaseExecution: next
        }
      })
      setTaskReleaseExecution(next)
      setExecutionUpdateSuccess('Updated')
      setTimeout(() => setExecutionUpdateSuccess(''), 2000)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setUpdatingExecution(false)
    }
  }

  const readiness = useMemo(() => task ? validateTaskReadiness(task, tasks) : null, [task, tasks])
  const assignedRelease = useMemo(() => {
    const rId = (task as { releaseId?: string | null } | null)?.releaseId
    return rId ? releases.find((r) => r.id === rId) : null
  }, [task, releases])

  const dispatchPolicy = useMemo(() => {
    if (!task) return null
    if (!task.releaseId) {
      return taskReleaseExecution === 'hold'
        ? { eligible: false, detail: 'This backlog task is explicitly held; clear its task hold to allow dispatch.' }
        : { eligible: true }
    }
    if (!assignedRelease) return taskReleaseExecution === 'hold'
      ? { eligible: false, detail: 'This task is explicitly held; assigned release details are unavailable.' }
      : { eligible: null, reasonCode: undefined, detail: 'Assigned release details are unavailable; release eligibility cannot be determined.' }
    return evaluateReleaseDispatchPolicy({
      executionMode: assignedRelease?.executionMode,
      taskReleaseExecution
    })
  }, [task, assignedRelease, taskReleaseExecution])

  const [markingReady, setMarkingReady] = useState(false)
  const markReady = async () => {
    if (!task) return
    setMarkingReady(true)
    try {
      await fetchJson('/api/tasks/update', {
        method: 'POST',
        body: {
          id: task.id,
          status: 'ready'
        }
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setMarkingReady(false)
    }
  }

  useEffect(() => {
    if (!taskId) {
      setFindings([])
      setQaResults([])
      setEvents([])
      setTimeline(null)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    setLoading(true)
    setError('')

    const findingsPromise = workspaceId
      ? fetchJson<FindingsResponse>(`/api/reviews/findings?workspaceId=${encodeURIComponent(workspaceId)}&taskId=${encodeURIComponent(taskId)}&scope=raw`, { signal: controller.signal })
          .catch(() => ({ ok: false, findings: [] }))
      : Promise.resolve({ ok: false, findings: [] } as FindingsResponse)

    const qaPromise = workspaceId
      ? fetchJson<QaResponse>(`/api/qa/results?workspaceId=${encodeURIComponent(workspaceId)}&taskId=${encodeURIComponent(taskId)}&limit=20`, { signal: controller.signal })
          .catch(() => ({ ok: false, results: [] }))
      : Promise.resolve({ ok: false, results: [] } as QaResponse)

    const eventsPromise = listId
      ? fetchJson<EventsResponse>(`/api/tasks/events?namespace=${encodeURIComponent(namespace)}&listId=${encodeURIComponent(listId)}&pageSize=200`, { signal: controller.signal })
          .catch(() => ({ ok: false, items: [] }))
      : Promise.resolve({ ok: false, items: [] } as EventsResponse)

    const timelinePromise = workspaceId
      ? fetchJson<TimelineResponse>(`/api/tasks/timeline?workspaceId=${encodeURIComponent(workspaceId)}&taskId=${encodeURIComponent(taskId)}`, { signal: controller.signal })
          .catch(() => ({ ok: false, timeline: null }))
      : Promise.resolve({ ok: false, timeline: null } as TimelineResponse)

    Promise.all([findingsPromise, qaPromise, eventsPromise, timelinePromise])
      .then(([f, q, e, t]) => {
        if (cancelled) return
        setFindings((f.findings || []).slice(0, 20))
        setQaResults(q.results || [])
        setEvents((e.items || []).filter((entry) => entry.taskId === taskId).slice(0, 30))
        setTimeline(t.timeline ?? null)
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [taskId, workspaceId, listId, namespace, qualityRevision])

  const assignee = useMemo(
    () => task ? resolveTaskAssignee(task, agentLabel) : undefined,
    [agentLabel, task]
  )
  const relations = useMemo(
    () => task ? buildTaskRelations(task, tasks) : { dependsOn: [], blockedBy: [], blocks: [] },
    [task, tasks]
  )

  if (!task) {
    return (
      <div className="task-inspector-panel">
        <p className="muted">Select a task to inspect.</p>
      </div>
    )
  }

  const severity = statusSeverity(task.status)
  const requiredRoles = (task.metadata?.requiredRoles as string[] | undefined) ?? []
  // A family allowlist is a hard routing constraint, not a preference, so it is rendered next to
  // the roles rather than left to be discovered from raw metadata (task cf8c0779).
  const allowedFamilies = (() => {
    const eligibility = task.metadata?.eligibility as { families?: unknown } | undefined
    const families = eligibility?.families
    return Array.isArray(families) ? families.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0) : []
  })()
  const acceptanceCriteria = (task.metadata?.acceptanceCriteria as string[] | undefined) ?? []
  const testPlan = (task.metadata?.testPlan as string[] | undefined) ?? []
  const latestQaResult = qaResults[0]
  const cancellationOutcome = readCancellationOutcome(task)
  const delivery = task.metadata?.delivery as {
    strategicContext?: string
    phases?: Array<{ id: string; title: string; status: string; childTaskIds?: string[]; note?: string }>
    operatorNotes?: Array<{ at: string; author: string; note: string }>
    healthSnapshot?: {
      childrenTotal: number
      childrenDone: number
      childrenBlocked: number
      childrenChangesRequired: number
      momentum: string
      criticalPath?: string[]
      parallelizableNow?: string[]
    }
  } | undefined
  const criticalPathIds = new Set(delivery?.healthSnapshot?.criticalPath ?? [])
  const parallelizableIds = new Set(delivery?.healthSnapshot?.parallelizableNow ?? [])
  const momentumSeverity = delivery?.healthSnapshot?.momentum === 'blocked'
    ? 'high'
    : delivery?.healthSnapshot?.momentum === 'stalled' ? 'medium' : 'low'
  const taskWorkspaceId = task.workspaceId || readString(task.metadata?.workspaceId) || workspaceId
  const laneHeldByTaskId = tasks.find(item => item.id !== task.id && item.status === 'tested' &&
    (item.workspaceId || readString(item.metadata?.workspaceId) || workspaceId) === taskWorkspaceId &&
    item.metadata?.integrationLane && typeof item.metadata.integrationLane === 'object')?.id
  const completionSummary = taskCompletionSummary(task.metadata, task.status, task.dependsOn, task.assignedAgentId, taskWorkspaceId, task.blockedBy, laneHeldByTaskId)

  return (
    <div className={`task-inspector-panel task-inspector-sev-${severity}`}>
      <header className="task-inspector-head">
        <h4 className="task-inspector-title">{task.title}</h4>
        <span className={`status-badge status-${task.status}`}>{formatTaskStatus(task.status)}</span>
      </header>

      {error && <p className="danger-text">{error}</p>}
      {loading && <p className="muted">Loading details…</p>}

      <TaskWorkflowGate key={`workflow:${task.id}`} namespace={namespace} workspaceId={workspaceId} taskId={task.id} listId={task.listId} initialTasks={tasks} />
      <section className="task-completion-summary" aria-label="Task completion requirements">
        <div className="task-completion-policy-heading">
          <h5>Completion and delivery</h5>
          <TaskCompletionHelp />
        </div>
        <dl>
          <dt>Destination</dt>
          <dd>{completionSummary.destination}</dd>
          <dt>Completion</dt>
          <dd>{completionSummary.completion}</dd>
          <dt>Required gates</dt>
          <dd>{completionSummary.gates}</dd>
          {completionSummary.plan && <>
            <dt>Integration target</dt>
            <dd>{completionSummary.plan.repository} · {completionSummary.plan.targetRef}</dd>
            <dt>Integration owner</dt>
            <dd>{completionSummary.plan.ownerAgentId
              ? <span title={completionSummary.plan.ownerAgentId}>{agentLabel?.(completionSummary.plan.ownerAgentId) || completionSummary.plan.ownerAgentId}</span>
              : 'Awaiting an eligible developer'}</dd>
            <dt>Ordered steps</dt>
            <dd>{completionSummary.plan.steps.map(step => `${step.id}${step.state === 'recorded' ? ' (receipt)' : ''}`).join(' → ')}</dd>
            <dt>Next step</dt>
            <dd>{completionSummary.plan.nextStep || (task.status === 'done' ? 'Task closed; recorded evidence shown above.' : 'No pending step recorded.')}</dd>
            {completionSummary.plan.retainedSource && <>
              <dt>Retained source</dt>
              <dd>{completionSummary.plan.retainedSource.worktreePath || 'Path missing'} — source remains present.</dd>
              <dt>Cleanup follow-up</dt>
              <dd>Reason: {completionSummary.plan.retainedSource.reason || 'missing'}. Owner: {completionSummary.plan.retainedSource.ownerAgentId
                ? <span title={completionSummary.plan.retainedSource.ownerAgentId}>{agentLabel?.(completionSummary.plan.retainedSource.ownerAgentId) || completionSummary.plan.retainedSource.ownerAgentId}</span>
                : 'missing'}. Next action/trigger: {completionSummary.plan.retainedSource.nextAction || 'missing'}.</dd>
            </>}
            {completionSummary.plan.blocker && <>
              <dt>Blocker</dt>
              <dd>{completionSummary.plan.blocker}</dd>
            </>}
            {completionSummary.plan.prerequisiteTaskIds.length > 0 && <>
              <dt>Prerequisites</dt>
              <dd>{completionSummary.plan.prerequisiteTaskIds.join(', ')}</dd>
            </>}
            {completionSummary.plan.blockingTaskIds.length > 0 && <>
              <dt>Waiting on</dt>
              <dd>{completionSummary.plan.blockingTaskIds.join(', ')}</dd>
            </>}
            {completionSummary.plan.recordedTargetCommit && <>
              <dt>Recorded target commit</dt>
              <dd>{completionSummary.plan.recordedTargetCommit}</dd>
            </>}
            {completionSummary.plan.receiptReported && <>
              <dt>Receipt integration evidence</dt>
              <dd>{reportedEvidenceText(completionSummary.plan.receiptReported)}</dd>
            </>}
            {completionSummary.plan.verifiedTargetCommit && <>
              <dt>{completionSummary.plan.sourceIntegrationReported ? 'Target inclusion reported' : 'Target inclusion verified when recorded'}</dt>
              <dd>{completionSummary.plan.verifiedTargetCommit}</dd>
            </>}
            {completionSummary.plan.sourceIntegrationReported && <>
              <dt>Target inclusion evidence</dt>
              <dd>{reportedEvidenceText(completionSummary.plan.sourceIntegrationReported)}</dd>
            </>}
          </>}
        </dl>
      </section>

      <dl className="task-inspector-dl">
        <dt className="muted">Priority</dt>
        <dd>{getPriorityShortLabel(task.priority)}</dd>
        <dt className="muted">Complexity</dt>
        <dd>{getComplexityLabel(task.complexity)}</dd>
        <dt className="muted">Owner</dt>
        <dd>{assignee?.label ?? 'unassigned'}</dd>
        <dt className="muted">Required roles</dt>
        <dd>{requiredRoles.length > 0 ? requiredRoles.join(', ') : <span className="muted">—</span>}</dd>
        {allowedFamilies.length > 0 && (
          <>
            <dt className="muted">Allowed families</dt>
            <dd title="Only these agent families may be assigned or woken for this task">{allowedFamilies.join(', ')}</dd>
          </>
        )}
        <dt className="muted">Ready</dt>
        <dd>{task.isReady ? 'yes' : 'no'}</dd>
        <dt className="muted">Updated</dt>
        <dd>{formatTs(task.updatedAt)} <span className="muted">({relativeAgeFromIso(task.updatedAt)})</span></dd>
        <dt className="muted">Created</dt>
        <dd>{formatTs(task.createdAt)}</dd>
        <dt className="muted">Depends on</dt>
        <dd><TaskRelationList items={relations.dependsOn} onSelectTask={onSelectTask} /></dd>
        <dt className="muted">Blocked by</dt>
        <dd><TaskRelationList items={relations.blockedBy} onSelectTask={onSelectTask} /></dd>
        <dt className="muted">Blocks</dt>
        <dd><TaskRelationList items={relations.blocks} onSelectTask={onSelectTask} /></dd>
        <dt className="muted">Release</dt>
        <dd>
          {assignedRelease ? (
            <span>
              {assignedRelease.name}
              {assignedRelease.executionMode ? (
                <>
                  {' '}
                  <span className={`status-badge release-mode-${assignedRelease.executionMode}`}>
                    {assignedRelease.executionMode}
                  </span>
                </>
              ) : null}
            </span>
          ) : (
            <span className="muted">{task.releaseId ? `Assigned release (${task.releaseId}) — details unavailable` : 'Backlog (Unscheduled)'}</span>
          )}
        </dd>
        <dt className="muted">Release policy</dt>
        <dd>
          <div className="task-release-execution-control">
            <select
              value={taskReleaseExecution}
              disabled={updatingExecution}
              aria-label="Task release execution policy"
              onChange={(e) => void handleReleaseExecutionChange(e.target.value as TaskReleaseExecution)}
            >
              <option value="inherit">Inherit from release</option>
              <option value="allow_early">Allow early dispatch</option>
              <option value="hold">Hold in release</option>
            </select>
            {executionUpdateSuccess && <span className="muted-badge"> {executionUpdateSuccess}</span>}
            {dispatchPolicy && (
              <div className="task-dispatch-eligibility-note">
                <span className={`status-badge ${dispatchPolicy.eligible ? 'status-ready' : 'status-blocked'}`}>
                  {dispatchPolicy.eligible === null ? 'Unavailable' : dispatchPolicy.eligible ? 'No release hold' : 'Held'}
                </span>
                <span className="muted"> {dispatchPolicy.eligible ? 'Other readiness and dispatch checks still apply.' : (dispatchPolicy.detail || dispatchPolicy.reasonCode)}</span>
              </div>
            )}
          </div>
        </dd>
        <dt className="muted">ID</dt>
        <dd><code className="task-inspector-mono">{task.id}</code></dd>
      </dl>

      {readiness && (
        <details className="task-inspector-section" open={task.status === 'draft'}>
          <summary>
            Readiness validation ({readiness.issues.filter((i) => i.valid).length}/{readiness.issues.length} passed)
            {' '}
            {readiness.isReady ? (
              <span className="status-badge status-ready">All criteria met</span>
            ) : (
              <span className="status-badge status-draft">Draft incomplete</span>
            )}
          </summary>
          <ul className="task-inspector-list readiness-checklist">
            {readiness.issues.map((issue) => (
              <li key={issue.field} className={`readiness-check-item ${issue.valid ? 'is-valid' : 'is-invalid'}`}>
                <span className="readiness-check-icon">{issue.valid ? '✓' : '✗'}</span>
                {' '}
                <strong>{issue.label}:</strong> <span>{issue.message}</span>
              </li>
            ))}
          </ul>
          {task.status === 'draft' && (
            <div className="readiness-action-bar" style={{ marginTop: '0.5rem' }}>
              <button
                type="button"
                className="primary"
                disabled={!readiness.isReady || markingReady}
                onClick={() => { void markReady() }}
              >
                {markingReady ? 'Moving to ready…' : 'Move to ready'}
              </button>
              {!readiness.isReady && (
                <span className="muted" style={{ marginLeft: '0.5rem', fontSize: '0.8rem' }}>
                  All 8 readiness criteria must pass before moving to ready.
                </span>
              )}
            </div>
          )}
        </details>
      )}

      {task.status === 'qa_in_progress' && latestQaResult?.outcome === 'pass' && (
        <p className="task-inspector-state-note" role="status">
          QA pass recorded. The task remains in QA until its workflow status transitions to done.
        </p>
      )}

      {cancellationOutcome && (
        <p className="task-inspector-state-note task-inspector-cancelled-note" role="status">
          <strong>Cancelled — {cancellationOutcome.artifactRef ? `artifact: ${cancellationOutcome.artifactRef}` : 'no artifact was produced'}.</strong>{' '}
          {cancellationOutcome.reason}
        </p>
      )}

      {task.description && (
        <details className="task-inspector-section" open={!cancellationOutcome}>
          <summary>{cancellationOutcome ? 'Original instruction (stale — see cancellation above)' : 'Description'}</summary>
          <pre className="task-inspector-pre">{task.description}</pre>
        </details>
      )}

      {acceptanceCriteria.length > 0 && (
        <details className="task-inspector-section" open>
          <summary>Acceptance criteria ({acceptanceCriteria.length})</summary>
          <ul className="task-inspector-list">
            {acceptanceCriteria.map((item, i) => <li key={i}>{item}</li>)}
          </ul>
        </details>
      )}

      {testPlan.length > 0 && (
        <details className="task-inspector-section">
          <summary>Test plan ({testPlan.length})</summary>
          <ul className="task-inspector-list">
            {testPlan.map((item, i) => <li key={i}>{item}</li>)}
          </ul>
        </details>
      )}

      {delivery && (
        <details className="task-inspector-section" open>
          <summary>
            Delivery
            {delivery.healthSnapshot && (
              <>
                {' '}
                <span className={`severity-badge severity-${momentumSeverity}`}>{delivery.healthSnapshot.momentum}</span>
                {' '}
                <span className="muted">
                  {delivery.healthSnapshot.childrenDone}/{delivery.healthSnapshot.childrenTotal} done
                  {delivery.healthSnapshot.childrenBlocked > 0 ? `, ${delivery.healthSnapshot.childrenBlocked} blocked` : ''}
                  {delivery.healthSnapshot.childrenChangesRequired > 0 ? `, ${delivery.healthSnapshot.childrenChangesRequired} changes required` : ''}
                </span>
              </>
            )}
          </summary>
          {delivery.strategicContext && <p className="muted">{delivery.strategicContext}</p>}
          {(delivery.phases?.length ?? 0) > 0 && (
            <ul className="task-inspector-list">
              {delivery.phases!.map((phase) => (
                <li key={phase.id}>
                  <div className="task-inspector-finding-head">
                    <span className={`status-badge status-${phase.status}`}>{formatTaskStatus(phase.status)}</span>
                    <strong>{phase.title}</strong>
                    {phase.note && <span className="muted">{phase.note}</span>}
                  </div>
                  {(phase.childTaskIds?.length ?? 0) > 0 && (
                    <ul className="task-inspector-list">
                      {phase.childTaskIds!.map((childId) => (
                        <li key={childId}>
                          <code className="task-inspector-mono-small">{childId.slice(0, 8)}</code>
                          {criticalPathIds.has(childId) && <span className="severity-badge severity-high"> critical path</span>}
                          {parallelizableIds.has(childId) && <span className="severity-badge severity-low"> parallelizable</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
          {(delivery.operatorNotes?.length ?? 0) > 0 && (
            <div>
              <p className="muted">Latest operator note:</p>
              <p>
                <span className="muted">{formatTs(delivery.operatorNotes![delivery.operatorNotes!.length - 1].at)} · {delivery.operatorNotes![delivery.operatorNotes!.length - 1].author}</span>
                {' — '}
                {delivery.operatorNotes![delivery.operatorNotes!.length - 1].note}
              </p>
            </div>
          )}
        </details>
      )}

      {taskWorkspaceId && <TaskQualityActions key={`${taskWorkspaceId}:${task.id}`} taskId={task.id} taskTitle={task.title}
        workspaceId={taskWorkspaceId} namespace={namespace} onSaved={() => { setQualityRevision(value => value + 1); onTaskUpdated?.() }} />}

      <ReviewTimelineSection timeline={timeline} agentLabel={agentLabel} />

      <details className="task-inspector-section">
        <summary>Review findings ({findings.length})</summary>
        {findings.length === 0
          ? <p className="muted">No findings.</p>
          : (
            <ul className="task-inspector-list">
              {findings.map((f) => (
                <li key={f.id} className={`task-inspector-finding finding-sev-${f.severity} finding-status-${f.status}`}>
                  <div className="task-inspector-finding-head">
                    <span className={`severity-badge severity-${f.severity}`}>{f.severity}</span>
                    <span className="task-inspector-finding-title">{f.title}</span>
                    <span className="muted">{f.status}</span>
                  </div>
                  {f.detail && <div className="task-inspector-finding-detail">{f.detail}</div>}
                  {f.filePath && <div className="muted task-inspector-mono-small">{f.filePath}{f.line ? `:${f.line}` : ''}</div>}
                </li>
              ))}
            </ul>
          )}
      </details>

      <details className="task-inspector-section">
        <summary>QA results ({qaResults.length})</summary>
        {qaResults.length === 0
          ? <p className="muted">No QA results.</p>
          : (
            <ul className="task-inspector-list">
              {qaResults.map((q) => (
                <li key={q.id} className={`task-inspector-qa qa-${q.outcome}`}>
                  <div className="task-inspector-qa-head">
                    <span className={`severity-badge severity-${q.outcome === 'pass' ? 'low' : 'high'}`}>{q.outcome}</span>
                    <span className="muted">{formatTs(q.createdAt)}</span>
                  </div>
                  {q.failingChecks && q.failingChecks.length > 0 && (
                    <div className="task-inspector-qa-checks">Failing: {q.failingChecks.join(', ')}</div>
                  )}
                  {q.notes && <div className="muted">{q.notes}</div>}
                </li>
              ))}
            </ul>
          )}
      </details>

      <details className="task-inspector-section">
        <summary>Recent events ({events.length})</summary>
        {events.length === 0
          ? <p className="muted">No events.</p>
          : (
            <ul className="task-inspector-list">
              {events.map((e) => (
                <li key={e.id} className="task-inspector-event">
                  <div className="task-inspector-event-head">
                    <strong>{formatEventLabel(e.eventType)}</strong>
                    <span className="muted">{formatTs(e.createdAt)}</span>
                  </div>
                  <div className="muted">{formatEventSummary(e)}</div>
                </li>
              ))}
            </ul>
          )}
      </details>

      <TaskSodException key={`sod:${task.id}`} task={task} namespace={namespace} onUpdated={onTaskUpdated} />

      {task.metadata && (
        <details className="task-inspector-section">
          <summary>Metadata</summary>
          <StructuredDataSummary data={task.metadata} />
          <RawJsonDetails data={task.metadata} />
        </details>
      )}
    </div>
  )
}
