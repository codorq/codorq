// Phase 1 file mirror (research e3dd23c6): write stable task detail and
// status queue projections under `.codorq/workspaces/<workspaceId>/...`.
// The database remains authoritative; these files are read-side cache targets.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { TaskStatus } from '../tasks/status.js'
import type { SummaryTaskWorkflowRecord } from './summary-workflow.js'
import type { TaskGraphNode, TaskRecord } from './task-record-types.js'
import { normalizeStringArray, readStringValue } from './metadata-utils.js'

export const TASK_FILE_MIRROR_VERSION = 1
const TASK_BODY_SIZE_BUDGET_BYTES = 12 * 1024
const TASK_BODY_HARD_CAP_BYTES = 24 * 1024
export const TASK_QUEUE_BODY_SIZE_BUDGET_BYTES = 8 * 1024

export interface TaskQueueMirrorItem {
  id: string
  title: string
  status: TaskStatus
  priority: number
  complexity: number
  updatedAt: string
  assignedAgentId?: string
  requiredRoles?: string[]
}

export interface TaskMirrorInput {
  workspaceId: string
  task: TaskRecord
  generatedAt: string
  detail?: Pick<TaskGraphNode, 'dependsOn' | 'blockedBy' | 'isReady'>
  workflow?: SummaryTaskWorkflowRecord | null
}

export interface TaskQueueMirrorsInput {
  workspaceId: string
  generatedAt: string
  queues: Record<string, TaskQueueMirrorItem[]>
}

function safePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_') || '_'
}

export function taskMirrorRelPath(workspaceId: string, taskId: string): string {
  return `workspaces/${safePathSegment(workspaceId)}/tasks/${safePathSegment(taskId)}.md`
}

export function taskQueueMirrorRelPath(workspaceId: string, status: string): string {
  return `workspaces/${safePathSegment(workspaceId)}/queues/${safePathSegment(status)}.md`
}

export function taskMirrorPath(baseDir: string, workspaceId: string, taskId: string): string {
  return join(baseDir, 'workspaces', safePathSegment(workspaceId), 'tasks', `${safePathSegment(taskId)}.md`)
}

export function taskQueueMirrorPath(baseDir: string, workspaceId: string, status: string): string {
  return join(baseDir, 'workspaces', safePathSegment(workspaceId), 'queues', `${safePathSegment(status)}.md`)
}

function yamlString(value: string): string {
  return JSON.stringify(value)
}

function cleanText(value: string | undefined | null): string {
  return (value ?? '').replace(/\r\n/g, '\n').trim()
}

function truncateInline(value: string, max = 120): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`
}

function renderList(values: string[]): string {
  if (values.length === 0) return '- none'
  return values.map((value) => `- ${value}`).join('\n')
}

function readRouting(task: TaskRecord): Record<string, unknown> {
  const routing = task.metadata?.routing
  return routing && typeof routing === 'object' && !Array.isArray(routing)
    ? routing as Record<string, unknown>
    : {}
}

function renderCompactRouting(task: TaskRecord): string {
  const routing = readRouting(task)
  const rows = [
    ['assignedAgentId', readStringValue(task.metadata?.assignedAgentId)],
    ['assignedDisplayName', readStringValue(task.metadata?.assignedDisplayName) || readStringValue(routing.assignedDisplayName)],
    ['requiredRoles', normalizeStringArray(task.metadata?.requiredRoles).join(', ')],
    ['implementationAssignedAgentId', readStringValue(task.metadata?.lastImplementerAgentId) || readStringValue(routing.implementationAssignedAgentId)],
    ['reviewAssignedAgentId', readStringValue(task.metadata?.lastReviewerAgentId) || readStringValue(routing.reviewAssignedAgentId)],
    ['ownerAgent', readStringValue(task.metadata?.ownerAgent) || task.ownerAgent || undefined]
  ].filter((entry): entry is [string, string] => Boolean(entry[1]))
  return rows.length === 0 ? '- none' : rows.map(([key, value]) => `- ${key}: ${value}`).join('\n')
}

function renderWorkflow(workflow?: SummaryTaskWorkflowRecord | null): string {
  if (!workflow) return '- none'
  const rows = [
    ['workflow', workflow.workflow],
    ['phase', workflow.phase],
    ['planStatus', workflow.planStatus],
    ['reviewStatus', workflow.reviewStatus],
    ['analysisStatus', workflow.analysisStatus],
    ['executionReady', String(workflow.executionReady)]
  ].filter((entry): entry is [string, string] => Boolean(entry[1]))
  return rows.map(([key, value]) => `- ${key}: ${value}`).join('\n')
}

function trimBody(body: string, budgetBytes: number, hardCapBytes: number): string {
  if (Buffer.byteLength(body, 'utf8') <= budgetBytes) return body
  let out = body
  while (Buffer.byteLength(out, 'utf8') > hardCapBytes) {
    out = out.slice(0, Math.max(0, out.length - 1024))
  }
  return `${out.trimEnd()}\n\n> [truncated: mirror exceeded ${budgetBytes}B budget; use MCP for full detail]`
}

export function renderTaskMirror(input: TaskMirrorInput): string {
  const { task } = input
  const acceptanceCriteria = normalizeStringArray(task.metadata?.acceptanceCriteria)
  const testPlan = normalizeStringArray(task.metadata?.testPlan)
  const assigned = readStringValue(task.metadata?.assignedAgentId) || 'none'
  const requiredRoles = normalizeStringArray(task.metadata?.requiredRoles)
  const sourceEtag = `task:${task.id}:${task.updatedAt}`
  const frontmatter = [
    '---',
    `mirrorVersion: ${TASK_FILE_MIRROR_VERSION}`,
    `workspaceId: ${input.workspaceId}`,
    `taskId: ${task.id}`,
    'sourceTool: task_get',
    `sourceEtag: ${yamlString(sourceEtag)}`,
    `generatedAt: ${input.generatedAt}`,
    '---'
  ].join('\n')

  const description = cleanText(task.description)
  const body = [
    `# ${task.title}`,
    `Status: ${task.status}`,
    `Priority: P${task.priority}`,
    `Complexity: C${task.complexity}`,
    `Assigned: ${assigned}`,
    `Required Roles: ${requiredRoles.length ? requiredRoles.join(', ') : 'none'}`,
    '',
    '## Description',
    description || 'none',
    '',
    '## Acceptance Criteria',
    renderList(acceptanceCriteria),
    '',
    '## Test Plan',
    renderList(testPlan),
    '',
    '## Routing Metadata',
    renderCompactRouting(task),
    '',
    '## Dependencies',
    renderList(input.detail?.dependsOn ?? []),
    '',
    '## Blocked By',
    renderList(input.detail?.blockedBy ?? []),
    '',
    '## Workflow',
    renderWorkflow(input.workflow)
  ].join('\n')

  return `${frontmatter}\n\n${trimBody(body, TASK_BODY_SIZE_BUDGET_BYTES, TASK_BODY_HARD_CAP_BYTES)}\n`
}

function sortQueueItems(items: TaskQueueMirrorItem[]): TaskQueueMirrorItem[] {
  return [...items].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.complexity !== b.complexity) return a.complexity - b.complexity
    const timeCompare = b.updatedAt.localeCompare(a.updatedAt)
    if (timeCompare !== 0) return timeCompare
    return a.id.localeCompare(b.id)
  })
}

function renderQueueLine(item: TaskQueueMirrorItem): string {
  const assigned = item.assignedAgentId ? ` assigned=${item.assignedAgentId}` : ' assigned=none'
  const roles = item.requiredRoles && item.requiredRoles.length > 0
    ? ` roles=${item.requiredRoles.join(',')}`
    : ' roles=none'
  return `- P${item.priority} C${item.complexity} ${item.id} ${truncateInline(item.title, 96)}${assigned}${roles}`
}

export function renderTaskQueueMirror(input: {
  workspaceId: string
  status: string
  generatedAt: string
  items: TaskQueueMirrorItem[]
}): string {
  const sourceEtag = `queue:${input.status}:${input.generatedAt}:${input.items.length}`
  const frontmatter = [
    '---',
    `mirrorVersion: ${TASK_FILE_MIRROR_VERSION}`,
    `workspaceId: ${input.workspaceId}`,
    `status: ${input.status}`,
    'sourceTool: task_list_by_status',
    `sourceEtag: ${yamlString(sourceEtag)}`,
    `generatedAt: ${input.generatedAt}`,
    '---'
  ].join('\n')
  const sorted = sortQueueItems(input.items)
  const lines: string[] = []
  let truncated = false
  for (const item of sorted) {
    const next = [...lines, renderQueueLine(item)]
    const body = [`# ${input.status}`, '', ...next].join('\n')
    if (Buffer.byteLength(body, 'utf8') > TASK_QUEUE_BODY_SIZE_BUDGET_BYTES) {
      truncated = true
      break
    }
    lines.push(next[next.length - 1])
  }
  if (lines.length === 0) lines.push('- none')
  if (truncated) {
    lines.push(`- truncated: ${sorted.length - lines.length} additional task(s); use task_list_by_status for full detail`)
  }
  return `${frontmatter}\n\n# ${input.status}\n\n${lines.join('\n')}\n`
}

function atomicWrite(target: string, contents: string): void {
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, contents, 'utf8')
  renameSync(tmp, target)
}

export function writeTaskMirror(baseDir: string, input: TaskMirrorInput): string {
  const target = taskMirrorPath(baseDir, input.workspaceId, input.task.id)
  atomicWrite(target, renderTaskMirror(input))
  return target
}

export function writeTaskQueueMirrors(baseDir: string, input: TaskQueueMirrorsInput): string[] {
  const paths: string[] = []
  for (const status of Object.keys(input.queues).sort()) {
    const target = taskQueueMirrorPath(baseDir, input.workspaceId, status)
    atomicWrite(target, renderTaskQueueMirror({
      workspaceId: input.workspaceId,
      status,
      generatedAt: input.generatedAt,
      items: input.queues[status] ?? []
    }))
    paths.push(target)
  }
  return paths
}
