import { useId, useState } from 'react'
import type { TaskNode } from '../types'
import { relativeAgeFromIso, statusSeverity } from './taskAttention'
import { getPriorityCode, getPriorityLabel, normalizePriorityLevel } from '../shared/priority'
import { resolveTaskAssignee } from './taskAssignee'
import { formatTaskStatus } from '../shared/status'

type Props = {
  task: TaskNode
  selected: boolean
  onSelect: (id: string) => void
  agentLabel?: (id: string) => string | undefined
}

export function TaskRow({ task, selected, onSelect, agentLabel }: Props) {
  const [copied, setCopied] = useState(false)
  const [helpDismissed, setHelpDismissed] = useState(false)
  const helpId = useId()
  const severity = statusSeverity(task.status)
  const assignee = resolveTaskAssignee(task, agentLabel)
  const blockedCount = task.blockedBy?.length ?? 0
  const isBlocked = task.status === 'blocked' || blockedCount > 0
  const isHeld = task.releaseExecution === 'hold'
  const isDeep = task.metadata?.executionHint === 'deep'
  const holdReason = task.releaseDispatch?.detail?.trim() || 'This task is explicitly held in its release.'
  const help = [
    isHeld ? `Execution held: ${holdReason} The workflow phase is unchanged; the hold prevents new execution claims.` : '',
    isDeep ? 'Deep: extended thinking or research requested. This is an approach hint, not execution status.' : ''
  ].filter(Boolean).join(' ')

  return (
    <div
      className={`task-row task-row-sev-${severity} ${selected ? 'task-row-selected' : ''}`}
    >
      <button
        type="button"
        className="task-row-select"
        data-task-id={task.id}
        onClick={() => onSelect(task.id)}
        aria-current={selected ? 'true' : undefined}
        aria-describedby={help ? helpId : undefined}
        title={help || undefined}
        onFocus={() => setHelpDismissed(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setHelpDismissed(true)
        }}
      >
        <span
          className={`task-row-prio task-row-prio-${normalizePriorityLevel(task.priority)}`}
          title={`Priority: ${getPriorityLabel(task.priority ?? 2)}`}
        >
          {task.priority === undefined ? '—' : getPriorityCode(task.priority)}
        </span>
        <code className="task-row-id" title={task.id} aria-label={`Task ID ${task.id}`}>{task.id.slice(0, 8)}</code>
        <span className="task-row-title" title={task.title}>{task.title}</span>
        <span className="task-row-state">
          <span className={`status-badge status-${task.status}`}>{formatTaskStatus(task.status)}</span>
          {isHeld && <span className="status-badge task-row-held">Held</span>}
        </span>
        <span className="task-row-owner muted" title={assignee.id ?? assignee.label}>{assignee.label}</span>
        <span className="task-row-age muted">{relativeAgeFromIso(task.updatedAt)}</span>
        <span className="task-row-markers">
          {isBlocked && <span className="task-row-marker marker-blocked" title="Blocked">⛔</span>}
          {task.isReady && task.status === 'ready' && <span className="task-row-marker marker-ready" title="Ready">●</span>}
          {isDeep && <span className="task-row-marker marker-deep" role="img" title="Deep: extended thinking or research requested" aria-label="Deep: extended thinking or research requested">◆</span>}
        </span>
      </button>
      <button
        type="button"
        className="task-row-copy"
        title={copied ? 'Task ID copied' : 'Copy full task ID'}
        aria-label={copied ? 'Task ID copied' : `Copy task ID ${task.id}`}
        onClick={() => {
          if (!navigator.clipboard) return
          void navigator.clipboard.writeText(task.id)
            .then(() => {
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1400)
            })
            .catch(() => undefined)
        }}
      >
        {copied ? '✓' : '⧉'}
      </button>
      {help && <span id={helpId} className={`task-row-help${helpDismissed ? ' task-row-help-dismissed' : ''}`} role="tooltip">{help}</span>}
    </div>
  )
}
