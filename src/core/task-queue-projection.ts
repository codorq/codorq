import type { TaskRecord } from './task-record-types.js'
import type { TaskQueueMirrorItem } from './task-file-mirror.js'
import { TASK_STATUSES } from '../tasks/status.js'
import { normalizeStringArray, readStringValue } from './metadata-utils.js'

/** Build queue data in input order; filesystem and graph access stay with the caller. */
export function buildTaskQueueProjection(
  workspaceId: string,
  tasks: TaskRecord[]
): Record<string, TaskQueueMirrorItem[]> {
  const queues = Object.fromEntries(TASK_STATUSES.map((status) => [status, [] as TaskQueueMirrorItem[]]))
  for (const task of tasks) {
    const taskWorkspaceId = readStringValue(task.metadata?.workspaceId)
    if (taskWorkspaceId !== workspaceId) continue
    const statusQueue = queues[task.status] ?? []
    statusQueue.push({
      id: task.id,
      title: task.title,
      status: task.status,
      priority: task.priority,
      complexity: task.complexity,
      updatedAt: task.updatedAt,
      assignedAgentId: readStringValue(task.metadata?.assignedAgentId),
      requiredRoles: normalizeStringArray(task.metadata?.requiredRoles)
    })
    queues[task.status] = statusQueue
  }
  return queues
}
