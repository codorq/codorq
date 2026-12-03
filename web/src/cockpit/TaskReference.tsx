import { useState } from 'react'
import { compactTaskId } from './task-reference'

type Props = {
  taskId: string
  onOpen: () => void
}

export function TaskReference({ taskId, onOpen }: Props) {
  const [copied, setCopied] = useState(false)

  return (
    <span className="cockpit-task-reference" onClick={(event) => event.stopPropagation()}>
      <button
        type="button"
        className="link-button cockpit-task-reference-open"
        title={`Open task ${taskId}`}
        aria-label={`Open task ${taskId}`}
        onClick={onOpen}
      >
        {compactTaskId(taskId)}
      </button>
      <button
        type="button"
        className="cockpit-task-reference-copy"
        title={copied ? 'Task ID copied' : `Copy task ID ${taskId}`}
        aria-label={copied ? 'Task ID copied' : `Copy task ID ${taskId}`}
        onClick={() => {
          if (!navigator.clipboard) return
          void navigator.clipboard.writeText(taskId)
            .then(() => {
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1400)
            })
            .catch(() => undefined)
        }}
      >
        {copied ? '✓' : '⧉'}
      </button>
    </span>
  )
}
