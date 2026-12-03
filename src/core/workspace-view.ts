// Operator-facing view summarizers extracted from MemoryService (service.ts split:
// my-work view/read-model slice). Pure mappers that turn review-finding and QA-result
// records into the compact items surfaced by workspace_my_work, driven by an explicit
// taskById lookup + a display-ref resolver rather than MemoryService internals.
// MemoryService keeps thin closures delegating here so workspace_my_work output is
// unchanged.

import type { ReviewFindingRecord, QaResultRecord } from './findings.js'
import type { TaskRecord } from './task-record-types.js'

export interface WorkspaceMyWorkFindingItem {
  id: string
  taskId: string
  taskTitle?: string
  taskDisplayRef?: string
  severity: ReviewFindingRecord['severity']
  category: ReviewFindingRecord['category']
  status: ReviewFindingRecord['status']
  title: string
  authorAgentId: string
  updatedAt: string
}

export interface WorkspaceMyWorkQaItem {
  id: string
  taskId: string
  taskTitle?: string
  taskDisplayRef?: string
  agentId: string
  outcome: 'pass' | 'fail'
  createdAt: string
  executedChecksCount: number
  failingChecksCount: number
}

type DisplayRefResolver = (task: TaskRecord) => { displayRef: string }

export function summarizeReviewFinding(
  finding: ReviewFindingRecord,
  taskById: Map<string, TaskRecord>,
  displayRefOf: DisplayRefResolver
): WorkspaceMyWorkFindingItem {
  const task = taskById.get(finding.taskId)
  const ref = task ? displayRefOf(task) : undefined
  return {
    id: finding.id,
    taskId: finding.taskId,
    taskTitle: task?.title,
    taskDisplayRef: ref?.displayRef,
    severity: finding.severity,
    category: finding.category,
    status: finding.status,
    title: finding.title,
    authorAgentId: finding.authorAgentId,
    updatedAt: finding.updatedAt
  }
}

export function summarizeQaResult(
  result: QaResultRecord,
  taskById: Map<string, TaskRecord>,
  displayRefOf: DisplayRefResolver
): WorkspaceMyWorkQaItem {
  const task = taskById.get(result.taskId)
  const ref = task ? displayRefOf(task) : undefined
  return {
    id: result.id,
    taskId: result.taskId,
    taskTitle: task?.title,
    taskDisplayRef: ref?.displayRef,
    agentId: result.agentId,
    outcome: result.outcome,
    createdAt: result.createdAt,
    executedChecksCount: result.executedChecks.length,
    failingChecksCount: result.failingChecks?.length || 0
  }
}
