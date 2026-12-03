import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { TaskNode, TaskStatus } from '../types.js'
import { canTransitionTaskStatus } from '../shared/status.js'
import { getPriorityLabel } from '../shared/priority.js'
import { humanizeStatus } from '../utils.js'
import { activateOnEnterOrSpace } from '../a11y.js'
import { BOARD_PREVIEW_LANES } from './boardPreview.js'

type Props = {
  tasks: TaskNode[]
  selectedTaskId: string
  draggingTask: TaskNode | null
  agentLabel: (id: string) => string
  onOpen: (id: string) => void
  onDragStart: (id: string) => void
  onDragEnd: () => void
  onDrop: (status: TaskStatus) => void
}

/** Full Board and Overview share a lossless mapping of every workflow status. */
export function TaskBoard({ tasks, selectedTaskId, draggingTask, agentLabel, onOpen, onDragStart, onDragEnd, onDrop }: Props) {
  const boardRef = useRef<HTMLDivElement>(null)
  const pendingFocus = useRef('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})
  const [dropTarget, setDropTarget] = useState<TaskStatus | ''>('')
  useEffect(() => {
    if (!pendingFocus.current) return
    const card = Array.from(boardRef.current?.querySelectorAll<HTMLElement>('[data-task-id]') || [])
      .find(element => element.dataset.taskId === pendingFocus.current)
    card?.focus()
    pendingFocus.current = ''
  }, [visibleCounts])
  const lanes = useMemo(() => BOARD_PREVIEW_LANES.map(lane => ({
    ...lane,
    tasks: tasks.filter(task => lane.statuses.includes(task.status))
      .sort((a, b) => a.priority - b.priority || b.updatedAt.localeCompare(a.updatedAt))
  })), [tasks])
  const hasActiveWork = tasks.some(task => task.status === 'in_progress')
  const isExpanded = (lane: typeof lanes[number]) => expanded[lane.id]
    ?? (lane.tasks.length > 0 && lane.id !== 'completed' && (lane.id !== 'backlog' || !hasActiveWork))

  return <div ref={boardRef} className="workflow-board">
    <div className="board-lane-toggles" aria-label="Board lanes">
      {lanes.map(lane => <button key={lane.id} className={`board-lane-toggle board-lane-${lane.id}`}
        aria-expanded={isExpanded(lane)} aria-controls={`board-lane-${lane.id}`}
        onClick={() => setExpanded(current => ({ ...current, [lane.id]: !isExpanded(lane) }))}>
        <span>{lane.label}</span><strong>{lane.tasks.length}</strong>
        <span className="muted">{isExpanded(lane) ? 'Collapse' : 'Expand'}</span>
      </button>)}
    </div>
    <p className="muted board-help">Open a task to inspect or change its status. Drag to an exact status below to move it.</p>
    <div className="board-lanes">
      {lanes.map(lane => <section id={`board-lane-${lane.id}`} key={lane.id}
        className={`board-lane board-lane-${lane.id}`} aria-label={`${lane.label} tasks`} hidden={!isExpanded(lane)}>
        {isExpanded(lane) && <><div className="board-column-head"><h4>{lane.label}</h4><span>{lane.tasks.length}</span></div>
        <div className="board-status-targets" aria-label={`${lane.label} statuses`}>
          {lane.statuses.map(status => {
            const allowed = !!draggingTask && canTransitionTaskStatus(draggingTask.status, status)
            return <span key={status} className={`board-status-target ${dropTarget === status ? 'board-column-drop-target' : ''} ${draggingTask && !allowed ? 'board-column-drop-disabled' : ''}`}
              title={`Drop a task to move to ${humanizeStatus(status)}`}
              onDragOver={event => { if (allowed) { event.preventDefault(); setDropTarget(status) } }}
              onDragLeave={() => setDropTarget('')}
              onDrop={event => { event.preventDefault(); setDropTarget(''); if (allowed) onDrop(status) }}>
              {humanizeStatus(status)} <strong>{lane.tasks.filter(task => task.status === status).length}</strong>
            </span>
          })}
        </div>
        <div className="board-column-body">
          {lane.tasks.slice(0, visibleCounts[lane.id] ?? 40).map(task => {
            const assigned = task.metadata?.assignedAgentId
            const owner = typeof assigned === 'string' ? agentLabel(assigned) : 'Unassigned'
            const blockedReason = task.metadata?.blockedReason
            const reason = typeof blockedReason === 'string' ? blockedReason
              : blockedReason && typeof blockedReason === 'object' && 'summary' in blockedReason && typeof blockedReason.summary === 'string' ? blockedReason.summary : ''
            return <article key={task.id} data-task-id={task.id} className={`event board-card ${selectedTaskId === task.id ? 'task-card-selected' : ''} ${draggingTask?.id === task.id ? 'board-card-dragging' : ''}`}
              role="button" tabIndex={0} aria-current={selectedTaskId === task.id ? 'true' : undefined}
              draggable onDragStart={() => onDragStart(task.id)} onDragEnd={() => { setDropTarget(''); onDragEnd() }}
              onClick={() => onOpen(task.id)} onKeyDown={event => activateOnEnterOrSpace(event, () => onOpen(task.id))}>
              <div className="board-card-meta"><strong>{getPriorityLabel(task.priority)}</strong><span className={`status-badge status-${task.status}`}>{humanizeStatus(task.status)}</span></div>
              <strong className="board-card-title">{task.title}</strong>
              <p className="board-card-owner">{owner}</p>
              {(task.blockedBy.length > 0 || task.status === 'blocked') && <p className="board-card-blockers">
                {reason || (task.blockedBy.length ? `Blocked by ${task.blockedBy.map(id => tasks.find(t => t.id === id)?.title || id).join(', ')}` : 'Blocked — inspect task for details')}
              </p>}
            </article>
          })}
          {lane.tasks.length > (visibleCounts[lane.id] ?? 40) && <button className="secondary"
            onClick={() => {
              pendingFocus.current = lane.tasks[visibleCounts[lane.id] ?? 40].id
              setVisibleCounts(current => ({ ...current, [lane.id]: (current[lane.id] ?? 40) + 40 }))
            }}>
            Show more ({lane.tasks.length - (visibleCounts[lane.id] ?? 40)} remaining)
          </button>}
          {lane.tasks.length === 0 && <p className="muted">No tasks</p>}
        </div></>}
      </section>)}
    </div>
  </div>
}
