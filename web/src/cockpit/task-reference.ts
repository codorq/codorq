import type { AttentionSignal, LiveEvent, SelectedEntity } from './types.js'
import { compactTaskId } from '../utils.js'

export { compactTaskId }

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function attentionSignalTaskId(signal: AttentionSignal): string | undefined {
  if (signal.taskId) return signal.taskId
  if (signal.subject.kind === 'task') return signal.subject.id

  try {
    const route = new URL(signal.primaryAction?.route || '', 'http://codorq.local')
    return readString(route.searchParams.get('taskId'))
  } catch {
    return undefined
  }
}

export function liveEventTaskId(event: LiveEvent): string | undefined {
  const payload = event.payload as Record<string, unknown>
  if (event.type.startsWith('task.')) {
    return readString(payload.taskId) ?? readString(payload.id)
  }
  return readString(payload.taskId)
}

export function selectedEntityTaskId(entity: SelectedEntity): string | undefined {
  if (!entity) return undefined
  return entity.kind === 'task' ? entity.id : entity.taskId
}

export function taskEventTitle(event: LiveEvent): string {
  const payload = event.payload as Record<string, unknown>
  const taskId = liveEventTaskId(event)
  const title = readString(payload.taskTitle) ?? readString(payload.title)
  if (title) return title

  const displayRef = readString(payload.taskDisplayRef)
  if (displayRef && taskId) {
    const suffix = ` (${taskId})`
    return displayRef.endsWith(suffix) ? displayRef.slice(0, -suffix.length) : displayRef
  }
  return displayRef ?? 'Task'
}
