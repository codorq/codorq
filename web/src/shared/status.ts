import { z } from 'zod'

export const TASK_STATUSES = [
  'draft',
  'ready',
  'in_progress',
  'blocked',
  'ready_for_review',
  'review_in_progress',
  'changes_required',
  'ready_for_qa',
  'qa_in_progress',
  'qa_failed',
  'tested',
  'done',
  'cancelled'
] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]
export const TaskStatusSchema = z.enum(TASK_STATUSES)

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  draft: 'Draft',
  ready: 'Ready',
  in_progress: 'In progress',
  blocked: 'Blocked',
  ready_for_review: 'Ready for review',
  review_in_progress: 'In review',
  changes_required: 'Changes required',
  ready_for_qa: 'Ready for QA',
  qa_in_progress: 'In QA',
  qa_failed: 'QA failed',
  tested: 'Tested',
  done: 'Done',
  cancelled: 'Cancelled'
}

export function formatTaskStatus(status: string): string {
  if (Object.prototype.hasOwnProperty.call(TASK_STATUS_LABELS, status)) {
    return TASK_STATUS_LABELS[status as TaskStatus]
  }
  const normalized = status.replace(/_/g, ' ').trim()
  if (!normalized) return status
  return `${normalized[0].toUpperCase()}${normalized.slice(1)}`.replace(/\bqa\b/gi, 'QA')
}

export const TASK_STATUS_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  draft: ['ready', 'cancelled'],
  ready: ['in_progress', 'blocked', 'cancelled'],
  in_progress: ['blocked', 'ready_for_review', 'cancelled'],
  blocked: ['ready', 'cancelled'],
  ready_for_review: ['review_in_progress', 'cancelled'],
  review_in_progress: ['changes_required', 'ready_for_qa', 'cancelled'],
  changes_required: ['in_progress', 'blocked', 'cancelled'],
  ready_for_qa: ['qa_in_progress', 'cancelled'],
  qa_in_progress: ['qa_failed', 'tested', 'done', 'cancelled'],
  qa_failed: ['in_progress', 'blocked', 'cancelled'],
  tested: ['done', 'in_progress', 'cancelled'],
  done: [],
  cancelled: []
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'done' || status === 'cancelled'
}

export function getAllowedTaskTransitions(status: TaskStatus): TaskStatus[] {
  return TASK_STATUS_TRANSITIONS[status]
}

export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  return from === to || TASK_STATUS_TRANSITIONS[from].includes(to)
}
