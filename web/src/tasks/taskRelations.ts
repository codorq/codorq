import type { TaskNode } from '../types'

export type TaskRelationRef = {
  id: string
  task?: TaskNode
}

export type TaskRelations = {
  dependsOn: TaskRelationRef[]
  blockedBy: TaskRelationRef[]
  blocks: TaskRelationRef[]
}

function uniqueIds(ids: readonly string[]): string[] {
  return Array.from(new Set(ids.filter(Boolean)))
}

function resolveTaskRefs(ids: readonly string[], taskById: Map<string, TaskNode>): TaskRelationRef[] {
  return uniqueIds(ids).map((id) => ({ id, task: taskById.get(id) }))
}

export function buildTaskRelations(task: TaskNode, tasks: readonly TaskNode[]): TaskRelations {
  const taskById = new Map(tasks.map((entry) => [entry.id, entry]))
  const dependentIds = tasks
    .filter((entry) => entry.id !== task.id && entry.dependsOn.includes(task.id))
    .map((entry) => entry.id)

  return {
    dependsOn: resolveTaskRefs(task.dependsOn, taskById),
    blockedBy: resolveTaskRefs(task.blockedBy, taskById),
    blocks: resolveTaskRefs(dependentIds, taskById)
  }
}
