import { buildTaskDisplayRef, isExecutableDraftTask } from './task-presentation.js'
import { readStringValue, normalizeStringArray, normalizeAgentRoles, readBooleanFlag } from './metadata-utils.js'
import { comparePriority, getPriorityShortLabel } from '../tasks/priority.js'
import { isTerminalTaskStatus, type TaskStatus } from '../tasks/status.js'
import { readWorkflowState } from '../shared-workflow-state.js'
import type { AgentRole } from '../agents.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type {
  TaskGraph,
  TaskGraphNode,
  TaskGraphPortfolioSummary,
  TaskGraphPortfolioSummaryRow,
  TaskGraphPortfolioTaskItem,
  TaskGraphStageCounts,
  TaskRecord
} from './task-record-types.js'

export const TASK_GRAPH_ACTIVE_SPRINT_STATUSES = new Set<TaskStatus>([
  'ready',
  'in_progress',
  'blocked',
  'ready_for_review',
  'review_in_progress',
  'changes_required',
  'ready_for_qa',
  'qa_in_progress',
  'qa_failed',
  'tested'
])

export const TASK_GRAPH_BOTTLENECK_STATUSES = new Set<TaskStatus>([
  'ready_for_review',
  'review_in_progress',
  'changes_required',
  'ready_for_qa',
  'qa_in_progress',
  'qa_failed',
  'tested'
])

export function workspaceIdFromTaskListId(listId: string): string | undefined {
  const marker = '::workspace-'
  const index = listId.indexOf(marker)
  if (index === -1) return undefined
  return listId.slice(index + marker.length) || undefined
}

export function incrementStageCount(counts: TaskGraphStageCounts, status: TaskStatus): void {
  counts[status] = (counts[status] || 0) + 1
}

export function countStages(tasks: Array<Pick<TaskRecord, 'status'>>): TaskGraphStageCounts {
  const counts: TaskGraphStageCounts = {}
  for (const task of tasks) incrementStageCount(counts, task.status)
  return counts
}

export function countPriorities(tasks: Array<Pick<TaskRecord, 'priority'>>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const task of tasks) {
    const key = getPriorityShortLabel(task.priority)
    counts[key] = (counts[key] || 0) + 1
  }
  return counts
}

export function taskGraphSummaryTaskId(task: Pick<TaskRecord, 'id' | 'metadata'>): string | undefined {
  const metadata = task.metadata || {}
  const parentSummaryTaskId = readStringValue(metadata.parentSummaryTaskId)
  const summaryTaskId = readStringValue(metadata.summaryTaskId)
  const parentTaskId = readStringValue(metadata.parentTaskId)
  const candidate = parentSummaryTaskId || summaryTaskId || parentTaskId
  return candidate && candidate !== task.id ? candidate : undefined
}

export function isTaskGraphSummaryCandidate(task: Pick<TaskGraphNode, 'id' | 'metadata'>, childIds: Set<string>): boolean {
  if (taskGraphSummaryTaskId(task)) return false
  if (childIds.has(task.id)) return true
  if (task.metadata?.isSummaryTask === true) return true
  if (task.metadata?.delivery) return true
  if (readWorkflowState(task.metadata)) return true
  return false
}

export function isParkedBacklogTask(task: Pick<TaskGraphNode, 'status' | 'metadata'>): boolean {
  if (task.status === 'draft') return true
  const backlogDecision = task.metadata?.backlogDecision
  if (backlogDecision && typeof backlogDecision === 'object' && !Array.isArray(backlogDecision)) {
    const outcome = readStringValue((backlogDecision as Record<string, unknown>).outcome)
    if (outcome === 'held') return true
  }
  const portfolio = task.metadata?.portfolio
  if (portfolio && typeof portfolio === 'object' && !Array.isArray(portfolio)) {
    const lane = readStringValue((portfolio as Record<string, unknown>).lane)
    if (lane === 'backlog' || lane === 'parked') return true
  }
  return false
}

export function isArchivedGraphTask(task: Pick<TaskGraphNode, 'status' | 'metadata'>): boolean {
  if (isTerminalTaskStatus(task.status)) return true
  const portfolio = task.metadata?.portfolio
  if (portfolio && typeof portfolio === 'object' && !Array.isArray(portfolio)) {
    return readStringValue((portfolio as Record<string, unknown>).lane) === 'archive'
  }
  return false
}

export function sortPortfolioItems<T extends { priority: number; updatedAt: string }>(items: T[]): T[] {
  return [...items].sort((left, right) => {
    const byPriority = comparePriority(left.priority, right.priority)
    if (byPriority !== 0) return byPriority
    return String(right.updatedAt).localeCompare(String(left.updatedAt))
  })
}

export function buildPortfolioTaskItem(
  task: Pick<TaskGraphNode, 'id' | 'title' | 'status' | 'priority' | 'updatedAt' | 'metadata'>,
  taskById: Map<string, Pick<TaskGraphNode, 'id' | 'title' | 'metadata'>>
): TaskGraphPortfolioTaskItem {
  const ref = buildTaskDisplayRef(task, taskById)
  const escalation = task.metadata?.staleAssignmentEscalation &&
    typeof task.metadata.staleAssignmentEscalation === 'object' &&
    !Array.isArray(task.metadata.staleAssignmentEscalation)
    ? task.metadata.staleAssignmentEscalation as Record<string, unknown>
    : null
  return {
    id: task.id,
    title: task.title,
    displayRef: ref.displayRef,
    status: task.status,
    priority: task.priority,
    updatedAt: task.updatedAt,
    assignedAgentId: readStringValue(task.metadata?.assignedAgentId),
    summaryTaskId: ref.summaryTaskId,
    summaryTitle: ref.summaryTitle,
    ...(escalation
      ? {
          staleReason: readStringValue(escalation.reason),
          staleDisposition: readStringValue(escalation.disposition)
        }
      : {})
  }
}

export function recommendTaskGraphActions(input: {
  row?: Pick<TaskGraphPortfolioSummaryRow, 'blockers' | 'bottlenecks' | 'staleAssignments' | 'stageCounts' | 'parked' | 'archived'>
  staleAssignments: number
  bottlenecks: number
  blockers: number
  ready: number
  parked: number
}): string[] {
  const actions: string[] = []
  if (input.row?.archived) return ['No action: archived summary is hidden from active sprint by default.']
  if (input.row?.parked) actions.push('Keep parked unless the lead explicitly promotes it into the active sprint.')
  if ((input.row?.staleAssignments.length || input.staleAssignments) > 0) {
    actions.push('Recover or reassign stale assignments before dispatching new work.')
  }
  if ((input.row?.blockers.length || input.blockers) > 0) {
    actions.push('Resolve blockers or park blocked work with a clear reason.')
  }
  if ((input.row?.bottlenecks.length || input.bottlenecks) > 0) {
    actions.push('Clear review, QA, or fix-back bottlenecks next.')
  }
  const readyCount = input.row?.stageCounts.ready || input.ready
  if (readyCount > 0) actions.push('Dispatch the highest-priority ready work to an idle eligible agent.')
  if (actions.length === 0 && input.parked > 0) actions.push('Promote only the next executable backlog item when active sprint capacity opens.')
  if (actions.length === 0) actions.push('Monitor in-progress work and wait for the next review or QA handoff.')
  return actions.slice(0, 3)
}

export function buildTaskGraphPortfolioSummary(
  graph: TaskGraph,
  input: {
    listId: string
    workspaceId?: string
    agents?: AgentInstanceRecord[]
    rowLimit?: number
    sampleLimit?: number
  }
): TaskGraphPortfolioSummary {
  const taskById = new Map(graph.tasks.map((task) => [task.id, task]))
  const childIds = new Set<string>()
  for (const task of graph.tasks) {
    const summaryTaskId = taskGraphSummaryTaskId(task)
    if (summaryTaskId) childIds.add(summaryTaskId)
  }

  const liveAgentIds = new Set(
    (input.agents || [])
      .filter((agent) => agent.status === 'active' && agent.isLive)
      .map((agent) => agent.id)
  )

  return buildTaskGraphPortfolioSummaryFromFacts({
    tasks: graph.tasks.map((task) => {
      const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        updatedAt: task.updatedAt,
        summaryParentId: taskGraphSummaryTaskId(task),
        summaryCandidate: isTaskGraphSummaryCandidate(task, childIds),
        parked: isParkedBacklogTask(task),
        archived: isArchivedGraphTask(task),
        blocked: task.status === 'blocked' || task.blockedBy.length > 0,
        staleAssigned: Boolean(assignedAgentId) && !liveAgentIds.has(assignedAgentId!),
        item: buildPortfolioTaskItem(task, taskById)
      }
    })
  }, input)
}

// A complete semantic universe for the portfolio calculator, never a partial TaskGraph.
// Credential readers must establish complete counts/relations before constructing this view.
export interface PortfolioTaskFact extends Pick<TaskGraphPortfolioTaskItem, 'id' | 'title' | 'status' | 'priority' | 'updatedAt'> {
  summaryParentId?: string
  summaryCandidate: boolean
  parked: boolean
  archived: boolean
  blocked: boolean
  staleAssigned: boolean
  item: TaskGraphPortfolioTaskItem
}

export interface PortfolioFacts {
  tasks: PortfolioTaskFact[]
}

export function buildTaskGraphPortfolioSummaryFromFacts(
  facts: PortfolioFacts,
  input: { listId: string; workspaceId?: string; rowLimit?: number; sampleLimit?: number }
): TaskGraphPortfolioSummary {
  const rowLimit = Math.max(1, Math.min(25, Math.floor(input.rowLimit || 8)))
  const sampleLimit = Math.max(1, Math.min(25, Math.floor(input.sampleLimit || 5)))
  const summaryTasks = facts.tasks.filter(task => task.summaryCandidate)
  const summaryIds = new Set(summaryTasks.map(task => task.id))
  const childrenBySummaryId = new Map<string, PortfolioTaskFact[]>()
  for (const task of facts.tasks) {
    const summaryTaskId = task.summaryParentId
    if (!summaryTaskId) continue
    const children = childrenBySummaryId.get(summaryTaskId) || []
    children.push(task)
    childrenBySummaryId.set(summaryTaskId, children)
  }

  const activeSprintTasks = facts.tasks.filter((task) =>
    TASK_GRAPH_ACTIVE_SPRINT_STATUSES.has(task.status) &&
    !task.parked &&
    !task.archived
  )
  const parkedBacklogTasks = facts.tasks.filter((task) =>
    task.parked && !task.archived
  )
  const archiveTasks = facts.tasks.filter((task) => task.archived)

  const makeRow = (summary: PortfolioTaskFact): TaskGraphPortfolioSummaryRow => {
    const children = childrenBySummaryId.get(summary.id) || []
    const rowTasks = children.length > 0 ? children : [summary]
    const blockers = sortPortfolioItems(
      rowTasks
        .filter((task) => task.blocked)
        .map((task) => task.item)
    ).slice(0, 3)
    const bottlenecks = sortPortfolioItems(
      rowTasks
        .filter((task) => TASK_GRAPH_BOTTLENECK_STATUSES.has(task.status))
        .map((task) => task.item)
    ).slice(0, 3)
    const staleAssignments = sortPortfolioItems(
      rowTasks
        .filter((task) => {
          return task.staleAssigned && TASK_GRAPH_ACTIVE_SPRINT_STATUSES.has(task.status)
        })
        .map((task) => task.item)
    ).slice(0, 3)
    const parked = summary.parked || rowTasks.every((task) => task.parked)
    const archived = summary.archived || rowTasks.every((task) => task.archived)
    const active = !parked && !archived && rowTasks.some((task) => TASK_GRAPH_ACTIVE_SPRINT_STATUSES.has(task.status))
    const stageCounts = countStages(rowTasks)
    const row: TaskGraphPortfolioSummaryRow = {
      id: summary.id,
      title: summary.title,
      status: summary.status,
      priority: summary.priority,
      updatedAt: summary.updatedAt,
      active,
      parked,
      archived,
      childCount: children.length,
      stageCounts,
      priorityCounts: countPriorities(rowTasks),
      blockers,
      bottlenecks,
      staleAssignments,
      nextActions: []
    }
    row.nextActions = recommendTaskGraphActions({
      row,
      staleAssignments: 0,
      bottlenecks: 0,
      blockers: 0,
      ready: 0,
      parked: 0
    })
    return row
  }

  const portfolioRows = sortPortfolioItems(summaryTasks.map(makeRow))
  const activeRows = portfolioRows.filter((row) => row.active)
  const parkedRows = portfolioRows.filter((row) => row.parked)
  const archivedRows = portfolioRows.filter((row) => row.archived)

  const bottlenecks = sortPortfolioItems(
    activeSprintTasks
      .filter((task) => TASK_GRAPH_BOTTLENECK_STATUSES.has(task.status))
      .map((task) => task.item)
  )
  const staleAssignments = sortPortfolioItems(
    activeSprintTasks
      .filter((task) => {
        return task.staleAssigned
      })
      .map((task) => task.item)
  )
  const blockers = activeSprintTasks.filter((task) => task.blocked)
  const ready = activeSprintTasks.filter((task) => task.status === 'ready')

  return {
    listId: input.listId,
    workspaceId: input.workspaceId,
    totalTasks: facts.tasks.length,
    statusCounts: countStages(facts.tasks),
    portfolio: {
      totalSummaries: portfolioRows.length,
      activeSummaries: activeRows.length,
      parkedSummaries: parkedRows.length,
      archivedSummaries: archivedRows.length,
      rows: portfolioRows.slice(0, rowLimit),
      truncated: portfolioRows.length > rowLimit
    },
    activeSprint: {
      summaryRows: activeRows.slice(0, rowLimit),
      executionRows: sortPortfolioItems(
        activeSprintTasks
          .filter((task) => !summaryIds.has(task.id))
          .map((task) => task.item)
      ).slice(0, rowLimit),
      truncated: activeRows.length > rowLimit || activeSprintTasks.length > rowLimit
    },
    parkedBacklog: {
      totalTasks: parkedBacklogTasks.length,
      statusCounts: countStages(parkedBacklogTasks),
      sample: sortPortfolioItems(parkedBacklogTasks.map((task) => task.item)).slice(0, sampleLimit),
      truncated: parkedBacklogTasks.length > sampleLimit
    },
    archive: {
      totalTasks: archiveTasks.length,
      statusCounts: countStages(archiveTasks)
    },
    bottlenecks: bottlenecks.slice(0, sampleLimit),
    staleAssignments: staleAssignments.slice(0, sampleLimit),
    nextActions: recommendTaskGraphActions({
      staleAssignments: staleAssignments.length,
      bottlenecks: bottlenecks.length,
      blockers: blockers.length,
      ready: ready.length,
      parked: parkedBacklogTasks.length
    }),
    note: 'Bounded portfolio summary. Active sprint rows are separated from parked backlog and archive; use task_graph mode=lite or mode=full for explicit graph detail.'
  }
}

export function getBacklogPromotionHold(
  task: TaskRecord,
  graph: TaskGraph
): { reasonCode: string; notes: string } | null {
  const taskWithBlockers = task as unknown as { blockedBy?: unknown[] }
  const blockedBy = Array.isArray(taskWithBlockers.blockedBy)
    ? taskWithBlockers.blockedBy
    : []
  if (blockedBy.length > 0) {
    return {
      reasonCode: 'awaiting_dependency',
      notes: `Task has ${blockedBy.length} unfinished dependenc${blockedBy.length === 1 ? 'y' : 'ies'}.`
    }
  }
  if (readStringValue(task.metadata?.requiredActor) === 'operator') {
    return {
      reasonCode: 'awaiting_operator',
      notes: 'Task requires an operator action before scheduler promotion.'
    }
  }
  const parentTaskId = readStringValue(task.metadata?.parentTaskId)
  const parentTask = parentTaskId ? graph.tasks.find((entry) => entry.id === parentTaskId) : undefined
  if (parentTask && readBooleanFlag(parentTask.metadata?.executionReady) !== true && parentTask.status !== 'done') {
    return {
      reasonCode: 'awaiting_workflow_gate',
      notes: `Parent workflow "${parentTask.title}" is not released for execution.`
    }
  }
  if (task.status === 'draft' && !isExecutableDraftTask(task)) {
    return {
      reasonCode: 'held_not_executable',
      notes: 'Draft is missing executable metadata such as acceptanceCriteria, testPlan, or required roles.'
    }
  }
  if (task.status === 'blocked' && !isRecoverableBlockedTask(task)) {
    return {
      reasonCode: 'held_not_executable',
      notes: 'Blocked task has no remaining graph blockers but is missing executable metadata.'
    }
  }
  return null
}

export function taskWasHeldByWorkflowGate(task: TaskRecord): boolean {
  const backlogDecision = task.metadata?.backlogDecision as Record<string, unknown> | undefined
  const dispatchDecision = task.metadata?.dispatchDecision as Record<string, unknown> | undefined
  return (
    readStringValue(backlogDecision?.reasonCode) === 'awaiting_workflow_gate' ||
    readStringValue(dispatchDecision?.reasonCode) === 'awaiting_workflow_gate'
  )
}

export function isRecoverableBlockedTask(task: TaskRecord): boolean {
  if (task.status !== 'blocked') return false
  const acceptanceCriteria = normalizeStringArray(task.metadata?.acceptanceCriteria)
  const testPlan = normalizeStringArray(task.metadata?.testPlan)
  const requiredRoles: AgentRole[] = normalizeAgentRoles(task.metadata?.requiredRoles)
  const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
  const ownerAgent = readStringValue(task.metadata?.ownerAgent)
  return acceptanceCriteria.length > 0 && testPlan.length > 0 && (requiredRoles.length > 0 || Boolean(assignedAgentId) || Boolean(ownerAgent))
}
