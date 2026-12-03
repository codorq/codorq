import type { TaskNode, TaskStatus } from '../types.js'

export type BoardPreviewLane = {
  id: string
  label: string
  statuses: TaskStatus[]
  count: number
  tasks: TaskNode[]
}

// The logical lanes the 0.5 release gate (cef32db5, item 0.5-6) defines for the full Board,
// so the Overview preview already reads the way the full Board is specified to.
export const BOARD_PREVIEW_LANES: Array<Pick<BoardPreviewLane, 'id' | 'label' | 'statuses'>> = [
  { id: 'backlog', label: 'Backlog', statuses: ['draft', 'ready'] },
  { id: 'in_progress', label: 'In progress', statuses: ['in_progress'] },
  { id: 'blocked', label: 'Blocked', statuses: ['blocked'] },
  { id: 'review', label: 'Review', statuses: ['ready_for_review', 'review_in_progress', 'changes_required'] },
  { id: 'qa', label: 'QA', statuses: ['ready_for_qa', 'qa_in_progress', 'qa_failed'] },
  // QA-passed Git work awaiting serial integration is not complete yet (task f83b1e7b).
  { id: 'integration', label: 'Integration', statuses: ['tested'] },
  { id: 'completed', label: 'Completed', statuses: ['done', 'cancelled'] }
]

/** Lane counts plus the highest-priority tasks of each open lane; Completed stays a count. */
export function boardPreviewLanes(tasks: TaskNode[], tasksPerLane = 2): BoardPreviewLane[] {
  return BOARD_PREVIEW_LANES.map((lane) => {
    const laneTasks = tasks.filter((task) => lane.statuses.includes(task.status))
    const shown = lane.id === 'completed'
      ? []
      : [...laneTasks]
          .sort((a, b) => a.priority - b.priority || b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, tasksPerLane)
    return { ...lane, count: laneTasks.length, tasks: shown }
  })
}
