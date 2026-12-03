import type { TaskNode } from '../types.js'
import { isPlanningPrerequisiteTaskKind, inferWorkflowFromTaskKind } from '../../../src/shared-task-kinds.js'
import { executableLeaves } from '../../../src/core/task-metrics.js'

export function isWorkflowSummary(task: TaskNode, tasks: readonly TaskNode[]) {
  return task.metadata?.isSummaryTask === true || (task as TaskNode & { isSummaryTask?: boolean }).isSummaryTask === true || tasks.some(child => child.metadata?.parentTaskId === task.id)
}

export function workflowGate(task: TaskNode, tasks: readonly TaskNode[]) {
  const summary = isWorkflowSummary(task, tasks)
  const children = tasks.filter(child => child.metadata?.parentTaskId === task.id)
  const planning = children.filter(child => isPlanningPrerequisiteTaskKind(child.metadata?.kind))
  const planningOpen = planning.filter(child => !['done', 'cancelled'].includes(child.status))
  const execution = children.filter(child => !isPlanningPrerequisiteTaskKind(child.metadata?.kind) && child.metadata?.kind !== 'approval')
  const executionIds = new Set(execution.map(child => child.id))
  for (let changed = true; changed;) {
    changed = false
    for (const child of tasks) if (typeof child.metadata?.parentTaskId === 'string' && executionIds.has(child.metadata.parentTaskId) && !executionIds.has(child.id)) {
      executionIds.add(child.id)
      changed = true
    }
  }
  const leaves = executableLeaves(tasks).filter(child => executionIds.has(child.id))
  const plan = task.workflow?.planStatus || task.metadata?.planStatus
  const released = task.workflow?.executionReady ?? task.metadata?.executionReady === true
  const workflow = task.workflow?.workflow || (typeof task.metadata?.workflow === 'string' ? task.metadata.workflow : inferWorkflowFromTaskKind(task.metadata?.kind))
  const delivery = workflow === 'delivery'
  let next: string
  if (task.status === 'done') next = 'Complete. No implementation action is required.'
  else if (task.status === 'cancelled') next = 'Cancelled. No execution action is required.'
  else if (task.status === 'tested') next = task.metadata?.completionPolicy === 'non_git' ? 'Lead to confirm workflow closure for this tested task.' : 'Lead to finish delivery for this tested task.'
  else if (leaves.length && leaves.every(child => ['done', 'cancelled'].includes(child.status))) next = 'Lead to confirm packet completion; execution children are complete.'
  else if (leaves.some(child => child.status === 'tested')) next = 'Lead to finish pending delivery and remaining execution work.'
  else if (leaves.some(child => ['in_progress', 'review_in_progress', 'qa_in_progress'].includes(child.status))) next = 'Lead is handling active implementation, review or QA.'
  else if (task.status === 'blocked' || leaves.some(child => ['blocked', 'changes_required', 'qa_failed'].includes(child.status))) next = 'Lead to resolve blockers or requested corrections.'
  else if (summary && !delivery) next = `Lead to complete the ${workflow} workflow and record its outcome.`
  else if (summary && delivery && !released && plan === 'approved') next = 'Operator: release execution when ready.'
  else if (summary && delivery && !released && planning.length && !planningOpen.length) next = 'Operator: approve the completed plan.'
  else if (summary && !released) next = 'Lead to complete planning before operator approval.'
  else if (summary) next = 'Lead to release eligible implementation tasks.'
  else if (['ready_for_review', 'review_in_progress'].includes(task.status)) next = 'Independent reviewer to complete review.'
  else if (['ready_for_qa', 'qa_in_progress'].includes(task.status)) next = 'QA to validate the candidate.'
  else if (task.status === 'in_progress') next = 'Implementer to finish work and request review.'
  else if (['changes_required', 'qa_failed'].includes(task.status)) next = 'Implementer to address corrections and request fresh review.'
  else next = 'Lead to route this task according to its current status and eligibility.'
  const terminal = ['done', 'cancelled', 'tested'].includes(task.status) || (leaves.length > 0 && leaves.every(child => ['done', 'cancelled'].includes(child.status)))
  return { summary, planning: planning.length, planningOpen: planningOpen.length, execution: leaves.length,
    active: leaves.filter(child => ['in_progress', 'review_in_progress', 'qa_in_progress'].includes(child.status)).length,
    tested: leaves.filter(child => child.status === 'tested').length, done: leaves.filter(child => child.status === 'done').length,
    next, approve: next === 'Operator: approve the completed plan.' && summary && delivery && !terminal && !released && plan !== 'approved' && planning.length > 0 && planningOpen.length === 0,
    release: next === 'Operator: release execution when ready.' && summary && delivery && !terminal && !released && plan === 'approved' }
}
