import { useCallback, useEffect, useMemo, useState } from 'react'
import type { TaskGraphResponse, TaskNode } from './types'
import { fetchJson, formatTs } from './utils'
import { TaskRow } from './tasks/TaskRow'
import { agentNameLookup } from './shared/agentNames'
import { TaskInspectorPanel } from './tasks/TaskInspectorPanel'
import {
  DEFAULT_UNHELD_REASON,
  REVIEW_QUEUE_DEFINITIONS,
  compareReviewQueueTasks,
  computeReviewQueueBreakdown,
  filterReviewTasksByDisposition,
  findTaskById,
  formatReviewQueueSubbreakdown,
  getTaskQueueDisposition,
  isReviewQueueStatus,
  matchesReviewQuery,
  resolveReviewQueueEmptyLabel,
  type ReviewDispositionFilter,
  type ReviewQueueSort
} from './review/reviewQueue'
import { readWorkspaceIdFromLocation, subscribeToWorkspaceScope, writeWorkspaceIdToUrl } from './shared/workspaceScope'

interface ReviewTask extends TaskNode {
  workspaceId: string
  workspaceTitle: string
  repositoryPath: string
}

interface RepositoryReview {
  path: string
  workspaces: Array<{
    id: string
    title: string
    status: string
    graph: TaskGraphResponse['graph']
    agents?: Array<{ id: string; displayName?: string }>
  }>
}

const AUTO_REFRESH_MS = 30_000

function readTaskIdFromUrl(): string {
  return new URLSearchParams(window.location.search).get('taskId') || ''
}

function writeTaskIdToUrl(taskId: string) {
  const url = new URL(window.location.href)
  if (taskId) url.searchParams.set('taskId', taskId)
  else url.searchParams.delete('taskId')
  window.history.replaceState(null, '', url.toString())
}

export function ReviewTab({ namespace }: { namespace: string }) {
  const [repositories, setRepositories] = useState<RepositoryReview[]>([])
  // Empty string is the shared convention for "All workspaces" (see shared/workspaceScope): the
  // global top-bar picker is the single source of truth (AC1), so this never defaults to picking
  // one workspace on its own -- it only ever reflects what the picker (or a followed deep link) set.
  const [workspaceScope, setWorkspaceScope] = useState(() => readWorkspaceIdFromLocation())
  useEffect(() => subscribeToWorkspaceScope(setWorkspaceScope), [])
  const [sortMode, setSortMode] = useState<ReviewQueueSort>('recent')
  const [dispositionFilter, setDispositionFilter] = useState<ReviewDispositionFilter>('all')
  const [query, setQuery] = useState('')
  const [selectedTaskId, setSelectedTaskId] = useState(() => readTaskIdFromUrl())
  const [taskNotFoundId, setTaskNotFoundId] = useState('')
  const [loading, setLoading] = useState(true)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [searchError, setSearchError] = useState('')
  const [lastSyncedAt, setLastSyncedAt] = useState('')

  const loadData = useCallback(async (background = false) => {
    try {
      if (background) setRefreshing(true)
      else setLoading(true)
      const data = await fetchJson<{ repositories: RepositoryReview[] }>(
        `/api/repositories/review?namespace=${encodeURIComponent(namespace)}`
      )
      setRepositories(data.repositories || [])
      setHasLoaded(true)
      setError('')
      setLastSyncedAt(new Date().toISOString())
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError))
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [namespace])

  useEffect(() => {
    void loadData()
    const timer = window.setInterval(() => void loadData(true), AUTO_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [loadData])

  useEffect(() => {
    const handleHistory = () => setSelectedTaskId(readTaskIdFromUrl())
    window.addEventListener('popstate', handleHistory)
    return () => window.removeEventListener('popstate', handleHistory)
  }, [])

  const agentLabel = useMemo(() => agentNameLookup(repositories.flatMap((repository) =>
    repository.workspaces.flatMap((workspace) => workspace.agents || []))), [repositories])
  const allTasks = useMemo<ReviewTask[]>(() => repositories.flatMap((repository) => (
    repository.workspaces.flatMap((workspace) => workspace.graph.tasks.map((task) => ({
      ...task,
      workspaceId: workspace.id,
      workspaceTitle: workspace.title,
      repositoryPath: repository.path
    })))
  )), [repositories])

  const scopedTasks = useMemo(
    () => workspaceScope
      ? allTasks.filter((task) => task.workspaceId === workspaceScope)
      : allTasks,
    [allTasks, workspaceScope]
  )

  const queueTasks = useMemo(
    () => scopedTasks
      .filter((task) => isReviewQueueStatus(task.status))
      .sort((left, right) => compareReviewQueueTasks(left, right, sortMode)),
    [scopedTasks, sortMode]
  )

  const filteredTasks = useMemo(
    () => filterReviewTasksByDisposition(queueTasks, dispositionFilter),
    [queueTasks, dispositionFilter]
  )

  const visibleTasks = useMemo(
    () => filteredTasks.filter((task) => matchesReviewQuery(task, query, task.workspaceTitle)),
    [filteredTasks, query]
  )

  const selectedTask = useMemo(
    () => scopedTasks.find((task) => task.id === selectedTaskId) || null,
    [scopedTasks, selectedTaskId]
  )

  const selectTask = useCallback((taskId: string) => {
    setSelectedTaskId(taskId)
    setSearchError('')
    writeTaskIdToUrl(taskId)
  }, [])

  // No requested id at all: pick the first queue task for convenience. A requested id that does not
  // resolve to any task in the namespace is a genuinely different case (AC4) -- it must surface a
  // not-found panel, never be silently replaced by an arbitrary other task.
  useEffect(() => {
    if (loading) return
    if (!selectedTaskId) {
      setTaskNotFoundId('')
      if (queueTasks.length > 0) selectTask(queueTasks[0].id)
      return
    }
    const linkedTask = allTasks.find((task) => task.id === selectedTaskId)
    if (!linkedTask) {
      setTaskNotFoundId(selectedTaskId)
      return
    }
    setTaskNotFoundId('')
    // The task exists but the current scope excludes it: follow it, the same way opening a task by
    // ID search does below, so a deep link is never hidden behind an unrelated scope choice.
    if (workspaceScope && workspaceScope !== linkedTask.workspaceId) {
      setWorkspaceScope(linkedTask.workspaceId)
      writeWorkspaceIdToUrl(linkedTask.workspaceId)
    }
  }, [loading, selectedTaskId, allTasks, queueTasks, selectTask, workspaceScope])

  const openById = useCallback(() => {
    const exactTask = findTaskById(allTasks, query)
    const task = exactTask || visibleTasks[0]
    if (!task) {
      setSearchError('No task matches this title or ID.')
      return
    }
    if (exactTask && workspaceScope && exactTask.workspaceId !== workspaceScope) {
      setWorkspaceScope(exactTask.workspaceId)
      writeWorkspaceIdToUrl(exactTask.workspaceId)
    }
    selectTask(task.id)
  }, [allTasks, query, selectTask, visibleTasks, workspaceScope])

  return (
    <div className="review-qa-tab">
      <div className="review-qa-toolbar">
        <label className="review-qa-search">
          <span>Task title or ID</span>
          <input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setSearchError('')
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') openById()
            }}
            placeholder="Search active queues or paste a task ID"
          />
        </label>
        <div className="review-qa-sort">
          <span>Order</span>
          <div role="group" aria-label="Queue order" className="review-qa-sort-options">
            <button
              type="button"
              className={`secondary ${sortMode === 'recent' ? 'active' : ''}`}
              aria-pressed={sortMode === 'recent'}
              onClick={() => setSortMode('recent')}
            >
              Recent
            </button>
            <button
              type="button"
              className={`secondary ${sortMode === 'priority' ? 'active' : ''}`}
              aria-pressed={sortMode === 'priority'}
              onClick={() => setSortMode('priority')}
            >
              Priority
            </button>
          </div>
        </div>
        <div className="review-qa-filter">
          <span>Disposition</span>
          <div role="group" aria-label="Queue disposition filter" className="review-qa-filter-options">
            <button
              type="button"
              className={`secondary ${dispositionFilter === 'all' ? 'active' : ''}`}
              aria-pressed={dispositionFilter === 'all'}
              onClick={() => setDispositionFilter('all')}
            >
              All
            </button>
            <button
              type="button"
              className={`secondary ${dispositionFilter === 'unheld' ? 'active' : ''}`}
              aria-pressed={dispositionFilter === 'unheld'}
              onClick={() => setDispositionFilter('unheld')}
            >
              No hold
            </button>
            <button
              type="button"
              className={`secondary ${dispositionFilter === 'held' ? 'active' : ''}`}
              aria-pressed={dispositionFilter === 'held'}
              onClick={() => setDispositionFilter('held')}
            >
              Held
            </button>
            <button
              type="button"
              className={`secondary ${dispositionFilter === 'coordination_human' ? 'active' : ''}`}
              aria-pressed={dispositionFilter === 'coordination_human'}
              onClick={() => setDispositionFilter('coordination_human')}
            >
              Coordination / Human
            </button>
          </div>
        </div>
        <button type="button" onClick={openById}>Open task</button>
        <button
          type="button"
          className={`secondary ${refreshing ? 'is-busy' : ''}`}
          disabled={refreshing}
          onClick={() => void loadData(true)}
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
        <span className="muted-badge">
          {lastSyncedAt ? `synced ${formatTs(lastSyncedAt)} · auto 30s` : 'waiting for first sync'}
        </span>
      </div>

      {(error || searchError) && (
        <p className="danger-text" role="alert">{error || searchError}</p>
      )}

      <div className="review-qa-summary" aria-label="Review and QA queue counts">
        {REVIEW_QUEUE_DEFINITIONS.map((queue) => {
          const matchingTasks = queueTasks.filter((task) => task.status === queue.status)
          const breakdown = computeReviewQueueBreakdown(matchingTasks)
          return (
            <div key={queue.status} className="review-qa-summary-card">
              <div className="review-qa-summary-main">
                <span>{queue.label}</span>
                <strong className={`status-badge status-${queue.status}`}>
                  {loading ? '…' : hasLoaded ? breakdown.total : '—'}
                </strong>
              </div>
              {!loading && hasLoaded && breakdown.total > 0 && (
                <div className="review-qa-summary-breakdown" aria-label={`${queue.label} breakdown`}>
                  {breakdown.unheld > 0 && (
                    <span className="breakdown-tag tag-unheld" title={DEFAULT_UNHELD_REASON}>
                      {breakdown.unheld} no hold
                    </span>
                  )}
                  {breakdown.claimed > 0 && (
                    <span className="breakdown-tag tag-claimed" title="Currently claimed and in progress">
                      {breakdown.claimed} claimed
                    </span>
                  )}
                  {breakdown.held > 0 && (
                    <span className="breakdown-tag tag-held" title="Execution is held">
                      {breakdown.held} held
                    </span>
                  )}
                  {breakdown.waitingHuman > 0 && (
                    <span className="breakdown-tag tag-human" title="Awaiting human approval/input">
                      {breakdown.waitingHuman} human
                    </span>
                  )}
                  {breakdown.coordination > 0 && (
                    <span className="breakdown-tag tag-coordination" title="Lead-only coordination container">
                      {breakdown.coordination} container
                    </span>
                  )}
                  {breakdown.blocked > 0 && (
                    <span className="breakdown-tag tag-blocked" title="Blocked by unresolved dependencies">
                      {breakdown.blocked} blocked
                    </span>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div className="review-qa-layout">
        <section className="review-qa-queues" aria-label="Review and QA queues">
          {REVIEW_QUEUE_DEFINITIONS.map((queue) => {
            const tasks = visibleTasks.filter((task) => task.status === queue.status)
            const totalInQueue = queueTasks.filter((task) => task.status === queue.status)
            const total = totalInQueue.length
            const queueBreakdown = computeReviewQueueBreakdown(totalInQueue)
            return (
              <section className="review-queue" key={queue.status} aria-labelledby={`queue-${queue.status}`}>
                <header className="review-queue-header">
                  <div className="review-queue-header-title">
                    <h3 id={`queue-${queue.status}`}>{queue.label}</h3>
                    {!loading && hasLoaded && (
                      <span className={`status-badge status-${queue.status}`}>
                        {query || dispositionFilter !== 'all' ? `${tasks.length}/${total}` : total}
                      </span>
                    )}
                  </div>
                  {!loading && hasLoaded && total > 0 && (
                    <div className="review-queue-subbreakdown muted">
                      {formatReviewQueueSubbreakdown(queueBreakdown)}
                    </div>
                  )}
                </header>
                <div className="review-queue-list">
                  {tasks.map((task) => {
                    const disposition = getTaskQueueDisposition(task)
                    const showBadge = disposition.type !== 'unheld' && disposition.type !== 'claimed'
                    return (
                      <div className={`review-queue-item disposition-${disposition.type}`} key={task.id}>
                        <div className="review-queue-context muted">
                          <span>{task.workspaceTitle}</span>
                          <code>{task.id.slice(0, 8)}</code>
                          {showBadge && (
                            <span className={`disposition-badge disposition-${disposition.type}`}>
                              {disposition.label}
                            </span>
                          )}
                        </div>
                        <TaskRow
                          task={task}
                          selected={task.id === selectedTaskId}
                          onSelect={selectTask}
                          agentLabel={agentLabel}
                        />
                        {showBadge && disposition.reason && (
                          <div className={`review-queue-disposition-reason disposition-${disposition.type}`}>
                            <span className="disposition-icon">
                              {disposition.type === 'held'
                                ? '⏸'
                                : disposition.type === 'waiting_human'
                                  ? '👤'
                                  : disposition.type === 'blocked'
                                    ? '⛔'
                                    : '📦'}
                            </span>
                            <span className="disposition-text">{disposition.reason}</span>
                          </div>
                        )}
                      </div>
                    )
                  })}
                  {!loading && hasLoaded && tasks.length === 0 && (
                    <p className="review-queue-empty muted">
                      {resolveReviewQueueEmptyLabel(query, dispositionFilter, total, queue.emptyLabel)}
                    </p>
                  )}
                  {loading && <p className="review-queue-empty muted">Loading queue…</p>}
                  {!loading && !hasLoaded && <p className="review-queue-empty muted">Queue unavailable.</p>}
                </div>
              </section>
            )
          })}
        </section>

        <section className="review-qa-inspector" aria-label="Selected task details">
          {taskNotFoundId && taskNotFoundId === selectedTaskId ? (
            <div className="task-inspector-out-of-view" role="status">
              <span>No task with ID "{taskNotFoundId}" was found in this namespace.</span>
              <button type="button" onClick={() => selectTask('')}>Back to queue</button>
            </div>
          ) : (
            <>
              {selectedTask && (
                <div className="review-qa-inspector-context">
                  <span>{selectedTask.workspaceTitle}</span>
                  <code>{selectedTask.repositoryPath}</code>
                  {!isReviewQueueStatus(selectedTask.status) && (
                    <span className="muted-badge">Opened by ID · outside active queues</span>
                  )}
                  {(() => {
                    const disp = getTaskQueueDisposition(selectedTask)
                    if (disp.type === 'unheld' || disp.type === 'claimed') return null
                    return (
                      <div className={`inspector-disposition-banner disposition-${disp.type}`} role="status">
                        <strong>{disp.label}:</strong> {disp.reason}
                      </div>
                    )
                  })()}
                </div>
              )}
              <TaskInspectorPanel
                task={selectedTask}
                workspaceId={selectedTask?.workspaceId}
                namespace={namespace}
                listId={selectedTask?.listId}
                tasks={scopedTasks}
                onSelectTask={selectTask}
              />
            </>
          )}
        </section>
      </div>
    </div>
  )
}
