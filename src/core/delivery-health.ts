import { readTaskActivityAt } from './task-activity-clock.js'
import type { TaskGraph, TaskGraphNode, TaskRecord } from './task-record-types.js'

export interface DeliveryHealthSnapshot {
  childrenTotal: number
  childrenDone: number
  childrenBlocked: number
  childrenChangesRequired: number
  lastActivityAt: string
  momentum: 'moving' | 'stalled' | 'blocked'
  criticalPath: string[]
  parallelizableNow: string[]
}

export interface DeliveryHealthOptions {
  now?: (() => number | Date | string) | number | Date | string
}

function resolveNowMs(now?: DeliveryHealthOptions['now']): number {
  if (now === undefined) return Date.now()
  if (typeof now === 'function') {
    const value = now()
    return typeof value === 'number' ? value : new Date(value).getTime()
  }
  return typeof now === 'number' ? now : new Date(now).getTime()
}

export function computeCriticalPath(children: TaskGraphNode[], graph: TaskGraph): string[] {
  const childIds = new Set(children.map(task => task.id))
  const unfinished = children.filter(task => task.status !== 'done')
  if (unfinished.length === 0) return []

  const memo = new Map<string, string[]>()

  const findLongestPath = (taskId: string): string[] => {
    if (memo.has(taskId)) return memo.get(taskId)!

    const task = graph.tasks.find(candidate => candidate.id === taskId)
    if (!task) return []

    const blockers = task.blockedBy.filter(blockerId => childIds.has(blockerId))
    if (blockers.length === 0) {
      const path = [taskId]
      memo.set(taskId, path)
      return path
    }

    let maxSubPath: string[] = []
    for (const blockerId of blockers) {
      const subPath = findLongestPath(blockerId)
      if (subPath.length > maxSubPath.length) maxSubPath = subPath
    }

    const path = [...maxSubPath, taskId]
    memo.set(taskId, path)
    return path
  }

  let longest: string[] = []
  for (const task of unfinished) {
    const path = findLongestPath(task.id)
    if (path.length > longest.length) longest = path
  }

  return longest
}

export function computeDeliveryHealthSnapshot(
  task: TaskRecord,
  graph: TaskGraph,
  options?: DeliveryHealthOptions
): DeliveryHealthSnapshot | undefined {
  const delivery = task.metadata?.delivery as any
  if (!delivery) return undefined

  const childIds = new Set<string>()
  if (delivery.phases) {
    for (const phase of delivery.phases) {
      if (phase.childTaskIds) {
        for (const childId of phase.childTaskIds) childIds.add(childId)
      }
    }
  }

  const children = graph.tasks.filter(child => childIds.has(child.id))
  if (children.length === 0) return undefined

  const childrenDone = children.filter(child => child.status === 'done').length
  const childrenBlocked = children.filter(child => child.status === 'blocked').length
  const childrenChangesRequired = children.filter(child => child.status === 'changes_required').length

  let momentum: DeliveryHealthSnapshot['momentum'] = 'moving'
  const fourHoursAgo = new Date(resolveNowMs(options?.now) - 4 * 60 * 60 * 1000).toISOString()
  const lastActivityAt = children.reduce(
    (latest, child) => readTaskActivityAt(child) > latest ? readTaskActivityAt(child) : latest,
    readTaskActivityAt(task)
  )

  if (childrenBlocked > 0) momentum = 'blocked'
  else if (lastActivityAt < fourHoursAgo && childrenDone < children.length) momentum = 'stalled'

  const criticalPath = computeCriticalPath(children, graph)
  const parallelizableNow = children
    .filter(child => child.status === 'ready' && child.blockedBy.length === 0)
    .map(child => child.id)

  return {
    childrenTotal: children.length,
    childrenDone,
    childrenBlocked,
    childrenChangesRequired,
    lastActivityAt,
    momentum,
    criticalPath,
    parallelizableNow
  }
}
