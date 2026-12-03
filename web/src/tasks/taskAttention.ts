import type { TaskNode } from '../types'
import { normalizePriorityLevel } from '../shared/priority'

export type TaskBucket =
  | 'needs_me'
  | 'active'
  | 'ready_for_dev'
  | 'review'
  | 'qa'
  | 'blocked'
  | 'recently_changed'

export const BUCKET_LABELS: Record<TaskBucket, string> = {
  needs_me: 'Needs me',
  active: 'Active',
  ready_for_dev: 'Ready for dev',
  review: 'Review',
  qa: 'QA',
  blocked: 'Blocked',
  recently_changed: 'Recently changed'
}

export const BUCKET_ORDER: TaskBucket[] = [
  'needs_me',
  'active',
  'ready_for_dev',
  'review',
  'qa',
  'blocked',
  'recently_changed'
]

export type TaskSeverity = 'critical' | 'high' | 'medium' | 'low' | 'none'

export const SEVERITY_RANK: Record<TaskSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  none: 0
}

export function statusSeverity(status: string): TaskSeverity {
  switch (status) {
    case 'qa_failed':
      return 'critical'
    case 'blocked':
    case 'changes_required':
    case 'ready_for_qa':
      return 'high'
    case 'ready_for_review':
    case 'review_in_progress':
    case 'qa_in_progress':
      return 'medium'
    case 'ready':
    case 'in_progress':
    case 'draft':
      return 'low'
    case 'done':
    default:
      return 'none'
  }
}

const RECENT_MS = 30 * 60 * 1000

export function taskBuckets(task: TaskNode, myAgentId?: string): Set<TaskBucket> {
  const buckets = new Set<TaskBucket>()
  const owner = task.ownerAgent
  const assigned = (task.metadata?.assignedAgentId as string | undefined) ?? owner
  if (myAgentId && assigned === myAgentId) buckets.add('needs_me')

  switch (task.status) {
    case 'in_progress':
    case 'review_in_progress':
    case 'qa_in_progress':
      buckets.add('active')
      break
  }

  switch (task.status) {
    case 'ready':
      if (assigned) buckets.add('ready_for_dev')
      break
    case 'ready_for_review':
    case 'review_in_progress':
    case 'changes_required':
      buckets.add('review')
      break
    case 'ready_for_qa':
    case 'qa_in_progress':
    case 'qa_failed':
      buckets.add('qa')
      break
    case 'blocked':
      buckets.add('blocked')
      break
  }

  const updated = Date.parse(task.updatedAt)
  if (Number.isFinite(updated) && Date.now() - updated < RECENT_MS) {
    buckets.add('recently_changed')
  }

  return buckets
}

export function bucketCounts(tasks: TaskNode[], myAgentId?: string): Record<TaskBucket, number> {
  const counts: Record<TaskBucket, number> = {
    needs_me: 0,
    active: 0,
    ready_for_dev: 0,
    review: 0,
    qa: 0,
    blocked: 0,
    recently_changed: 0
  }
  for (const task of tasks) {
    for (const bucket of taskBuckets(task, myAgentId)) counts[bucket]++
  }
  return counts
}

export function compareTasksByAttention(left: TaskNode, right: TaskNode): number {
  const leftSev = SEVERITY_RANK[statusSeverity(left.status)]
  const rightSev = SEVERITY_RANK[statusSeverity(right.status)]
  if (leftSev !== rightSev) return rightSev - leftSev
  const leftPrio = normalizePriorityLevel(left.priority)
  const rightPrio = normalizePriorityLevel(right.priority)
  if (leftPrio !== rightPrio) return leftPrio - rightPrio
  const leftUpdated = Date.parse(left.updatedAt) || 0
  const rightUpdated = Date.parse(right.updatedAt) || 0
  return rightUpdated - leftUpdated
}

export function formatRelativeAge(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`
  return `${Math.floor(ms / 86_400_000)}d`
}

export function relativeAgeFromIso(iso?: string): string {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return '—'
  return formatRelativeAge(Date.now() - t)
}

export function workspaceIdFromListId(listId: string): string | undefined {
  const marker = '::workspace-'
  const idx = listId.indexOf(marker)
  if (idx < 0) return undefined
  return listId.slice(idx + marker.length) || undefined
}
