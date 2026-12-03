import { AGENT_ROLES, type AgentRole } from '../agents.js'
import { normalizeStringArray, readStringValue } from './metadata-utils.js'
import type { TaskRecord } from './service.js'

function readTaskSummaryTaskId(task: Pick<TaskRecord, 'id' | 'metadata'>): string | undefined {
  const metadata = task.metadata || {}
  const parentSummaryTaskId = readStringValue(metadata.parentSummaryTaskId)
  const summaryTaskId = readStringValue(metadata.summaryTaskId)
  const parentTaskId = readStringValue(metadata.parentTaskId)
  const candidate = parentSummaryTaskId || summaryTaskId || parentTaskId
  return candidate && candidate !== task.id ? candidate : undefined
}

export function buildTaskDisplayRef(
  task: Pick<TaskRecord, 'id' | 'title' | 'metadata'>,
  taskById: Map<string, Pick<TaskRecord, 'id' | 'title' | 'metadata'>>
): { displayRef: string; summaryTaskId?: string; summaryTitle?: string } {
  const summaryTaskId = readTaskSummaryTaskId(task)
  const summaryTitle = summaryTaskId ? taskById.get(summaryTaskId)?.title : undefined
  const displayRef = summaryTitle
    ? `${summaryTitle} > ${task.title} (${task.id})`
    : `${task.title} (${task.id})`
  return { displayRef, summaryTaskId, summaryTitle }
}

export function isExecutableDraftTask(task: TaskRecord): boolean {
  if (task.status !== 'draft') return false
  const acceptanceCriteria = normalizeStringArray(task.metadata?.acceptanceCriteria)
  const testPlan = normalizeStringArray(task.metadata?.testPlan)
  const requiredRoles = normalizeStringArray(task.metadata?.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
  const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
  const ownerAgent = readStringValue(task.metadata?.ownerAgent)
  return acceptanceCriteria.length > 0 && testPlan.length > 0 && (requiredRoles.length > 0 || Boolean(assignedAgentId) || Boolean(ownerAgent))
}
