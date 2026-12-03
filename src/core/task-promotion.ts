import { readWorkflowState } from '../shared-workflow-state.js'
import { readBooleanFlag, readStringValue } from './metadata-utils.js'
import type { BacklogDecision } from './ready-backlog-fill.js'
import type { MemoryServiceOptions } from './service-options.js'
import type { SummaryTaskWorkflowRecord } from './summary-workflow.js'
import { getBacklogPromotionHold, taskWasHeldByWorkflowGate } from './task-graph-portfolio.js'
import type { TaskGraph, TaskRecord } from './task-record-types.js'
import { sortTasksForPullOrder } from './task-visibility.js'

export interface PromoteSummaryWorkflowGateHeldChildrenInput {
  workspaceId: string
  summaryTaskId: string
  actorAgentId?: string
}

export interface TaskPromotionDeps {
  options: Pick<MemoryServiceOptions, 'runtimeLogger' | 'schedulerDisabled'>
  getTaskGraphAsync(listId: string): Promise<TaskGraph>
  getTaskByIdAsync(taskId: string): Promise<TaskRecord | null>
  updateTaskAsync(input: unknown): Promise<TaskRecord>
  getSummaryWorkflowStateAsync(summaryTaskId: string): Promise<SummaryTaskWorkflowRecord | null>
  promoteSummaryWorkflowGateHeldChildrenAsync(
    input: PromoteSummaryWorkflowGateHeldChildrenInput
  ): Promise<{ promotedTaskIds: string[] }>
  recordBacklogDecisionAsync(workspaceId: string, task: TaskRecord, decision: BacklogDecision): Promise<void>
  maybeWakeIdleAgentsForWorkspaceAsync(workspaceId: string): Promise<void>
}

export async function maybePromoteUnblockedTasksAsync(
  deps: TaskPromotionDeps,
  completedTask: TaskRecord,
  actorAgentId?: string
): Promise<void> {
  const workspaceId = readStringValue(completedTask.metadata?.workspaceId)
  if (!workspaceId) return

  const graph = await deps.getTaskGraphAsync(completedTask.listId)
  const dependents = graph.tasks.filter((t) =>
    (t.status === 'blocked' || (t.status === 'draft' && readBooleanFlag(t.metadata?.executionReady) === true)) &&
    graph.dependencies.some((d) => d.taskId === t.id && d.dependsOnTaskId === completedTask.id)
  )

  for (const dependent of dependents) {
    if (dependent.blockedBy.length === 0) {
      try {
        await deps.updateTaskAsync({
          id: dependent.id,
          status: 'ready',
          actorAgentId,
          metadata: { blockedReason: null }
        })
        deps.options.runtimeLogger?.info('memory-service', 'task-auto-promoted', {
          taskId: dependent.id,
          fromStatus: dependent.status,
          toStatus: 'ready',
          triggerTaskId: completedTask.id
        })
      } catch (err) {
        deps.options.runtimeLogger?.warn('memory-service', 'task-auto-promote-failed', {
          taskId: dependent.id,
          triggerTaskId: completedTask.id,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }
}

export async function maybePromoteWorkflowGateHeldChildrenFromTaskTransitionAsync(
  deps: TaskPromotionDeps,
  previous: TaskRecord,
  next: TaskRecord,
  actorAgentId?: string
): Promise<void> {
  if (readStringValue(next.metadata?.parentTaskId)) return
  const previousWorkflow = readWorkflowState(previous.metadata)
  const nextWorkflow = readWorkflowState(next.metadata)
  const wasExecutionReady = readBooleanFlag(previous.metadata?.executionReady) === true || previousWorkflow?.executionReady === true
  const isExecutionReady = readBooleanFlag(next.metadata?.executionReady) === true || nextWorkflow?.executionReady === true
  if (wasExecutionReady || !isExecutionReady) return
  const workspaceId = readStringValue(next.metadata?.workspaceId)
  if (!workspaceId) return
  await deps.promoteSummaryWorkflowGateHeldChildrenAsync({
    workspaceId,
    summaryTaskId: next.id,
    actorAgentId
  })
}

export async function promoteSummaryWorkflowGateHeldChildrenAsync(
  deps: TaskPromotionDeps,
  input: PromoteSummaryWorkflowGateHeldChildrenInput
): Promise<{ promotedTaskIds: string[] }> {
  const workflow = await deps.getSummaryWorkflowStateAsync(input.summaryTaskId)
  const summaryTask = await deps.getTaskByIdAsync(input.summaryTaskId)
  if (!summaryTask) throw new Error(`Task not found: ${input.summaryTaskId}`)
  const released =
    workflow?.executionReady === true ||
    readBooleanFlag(summaryTask.metadata?.executionReady) === true ||
    summaryTask.status === 'done'
  if (!released) return { promotedTaskIds: [] }

  const graph = await deps.getTaskGraphAsync(summaryTask.listId)
  const candidates = sortTasksForPullOrder(
    graph,
    graph.tasks.filter((task) =>
      (task.status === 'draft' || task.status === 'blocked') &&
      readStringValue(task.metadata?.parentTaskId) === input.summaryTaskId &&
      taskWasHeldByWorkflowGate(task)
    )
  )

  const promotedTaskIds: string[] = []
  for (const task of candidates) {
    let hold = getBacklogPromotionHold(task, graph)
    if (hold?.reasonCode === 'awaiting_workflow_gate') {
      hold = null
    }
    if (hold) {
      await deps.recordBacklogDecisionAsync(input.workspaceId, task, {
        outcome: 'held',
        reasonCode: hold.reasonCode,
        notes: hold.notes
      })
      continue
    }
    await deps.recordBacklogDecisionAsync(input.workspaceId, task, {
      outcome: 'promoted',
      reasonCode: 'workflow_gate_released',
      notes: `Parent workflow "${summaryTask.title}" is released for execution.`,
      nextStatus: 'ready'
    })
    promotedTaskIds.push(task.id)
  }

  if (promotedTaskIds.length > 0 && !deps.options.schedulerDisabled) {
    await deps.maybeWakeIdleAgentsForWorkspaceAsync(input.workspaceId)
  }
  return { promotedTaskIds }
}
