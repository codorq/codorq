import {
  inferWorkflowFromTaskKind,
  normalizeTaskKind,
  getTaskKindTemplate,
  LIVING_BRIEF_TEMPLATE
} from '../../src/shared-task-kinds.js'
import {
  ACTIVE_SKILL_FAMILIES,
  type SkillFamily
} from '../../src/shared-skill-families.js'
import { normalizePriorityLevel } from './shared/priority.js'

export const DEFAULT_FETCH_TIMEOUT_MS = 12_000

export class RuntimeTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`Runtime not responding: request timed out after ${Math.round(timeoutMs / 1000)} seconds.`)
    this.name = 'RuntimeTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

export {
  inferWorkflowFromTaskKind,
  normalizeTaskKind,
  getTaskKindTemplate,
  LIVING_BRIEF_TEMPLATE,
  ACTIVE_SKILL_FAMILIES,
  type SkillFamily
}
import { normalizeExecutionAgentFamily } from '../../src/shared-agent-families.js'
import type { Dispatch, SetStateAction } from 'react'
import type {
  ExecutionAgentDraft,
  ExpectedTerminalSlot,
  LiveItem,
  MemoryEvent,
  RuntimeLogRecord,
  ReviewFinding,
  SearchResult,
  TaskEvent,
  TaskNode,
  WorkflowType,
} from './types.js'

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export async function fetchJson<T = Record<string, unknown>>(
  input: string,
  init?: { method?: string; body?: Record<string, unknown>; headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number }
): Promise<T> {
  const timeoutMs = init?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const handleExternalAbort = () => controller.abort(init?.signal?.reason)
  init?.signal?.addEventListener('abort', handleExternalAbort, { once: true })
  if (init?.signal?.aborted) handleExternalAbort()
  const timeout = timeoutMs > 0 ? setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs) : undefined

  try {
    const response = await fetch(input, {
      method: init?.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers || {})
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      signal: controller.signal
    })

    if (!response.ok) {
      const text = await response.text()
      try {
        const body = JSON.parse(text)
        if (body.error) throw new Error(body.error)
      } catch (parseError) {
        if (parseError instanceof Error && parseError.message !== text) throw parseError
      }
      throw new Error(`HTTP ${response.status}: ${text}`)
    }
    return response.json() as Promise<T>
  } catch (error) {
    if (timedOut) throw new RuntimeTimeoutError(timeoutMs)
    throw error
  } finally {
    if (timeout) clearTimeout(timeout)
    init?.signal?.removeEventListener('abort', handleExternalAbort)
  }
}

export function csvToList(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

export function humanizeStatus(value: string): string {
  return value
    .replace(/_/g, ' ')
    .replace(/\w/g, (char) => char.toUpperCase())
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : []
}

export function readTaskKind(metadata: Record<string, unknown> | undefined): string {
  return normalizeTaskKind(metadata?.kind)
}

export function workflowForTaskKind(taskKind: string): WorkflowType {
  return inferWorkflowFromTaskKind(taskKind)
}

export function prefillForTaskKind(kind: string) {
  return getTaskKindTemplate(kind)
}

export function readWorkflow(metadata: Record<string, unknown> | undefined): WorkflowType {
  const raw = readString(metadata?.workflow)
  if (raw === 'review' || raw === 'analysis') return raw
  if (raw === 'delivery') return raw
  return workflowForTaskKind(readTaskKind(metadata))
}

export function compactTaskId(taskId: string): string {
  return taskId.slice(0, 8)
}

export function formatTaskLabel(taskId: string | undefined, options: { title?: string; displayRef?: string } = {}): string {
  if (options.displayRef) return options.displayRef
  if (taskId && options.title) return `${options.title} (${compactTaskId(taskId)})`
  if (options.title) return options.title
  return taskId ? `Task (${compactTaskId(taskId)})` : 'Task'
}

export function readExpectedTerminalRoster(metadata: Record<string, unknown> | undefined): ExpectedTerminalSlot[] {
  const raw = metadata?.starterRoster
  if (!Array.isArray(raw)) return []
  return raw
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => ({
      slotId: undefined,
      label: readString(entry.label) || `${readString(entry.family) || 'codex'}-${readString(entry.role) || 'dev'}`,
      family: normalizeFamily(entry.family),
      role: readString(entry.role) || 'dev',
      status: 'expected' as const,
      assignedAgentId: undefined,
      lastMatchedAt: undefined,
      intervalSec: readString(entry.intervalSec),
      model: readString(entry.model),
      profile: readString(entry.profile)
    }))
}

export function normalizeFamily(value: unknown): ExecutionAgentDraft['family'] {
  return normalizeExecutionAgentFamily(value)
}

export function buildLaunchCommand(family: string, cwd: string): string {
  if (family === 'claude') return `cd "${cwd}" && claude`
  if (family === 'antigravity') return `cd "${cwd}" && agy`
  return `cd "${cwd}" && codex`
}

export function buildTerminalLaunchBundle(
  family: string,
  cwd: string,
  prompt: string
): string {
  return [
    buildLaunchCommand(family, cwd),
    '',
    '# Paste this prompt after the CLI starts:',
    prompt
  ].join('\n')
}

export function buildWorkspaceStartupPrompt(
  workspaceId: string,
  workspaceTitle: string,
  role: string,
  label: string
): string {
  return [
    `You are the ${role} terminal agent for Codorq workspace ${workspaceId} (${workspaceTitle}).`,
    `Your planned slot label is ${label}.`,
    'Start by loading the Codorq workspace bootstrap and align with the active summary task workflow gate.',
    'If this pane already has a Codorq identity bound to it, adopt it with identity_adopt instead of registering again; register only when the pane has no bound identity, then work from Codorq task, review, QA, and channel state.',
    'Codorq MCP is your source of truth; do not rely on terminal chat history or guessed SQL for state.',
    'Durable discipline is mandatory: persist all task updates, review findings, or QA results through MCP tools BEFORE reporting completion in the terminal.'
  ].join(' ')
}

export function starterActionLabel(workflow: WorkflowType): string {
  switch (workflow) {
    case 'review':
      return 'Start Review'
    case 'analysis':
      return 'Start Analysis'
    default:
      return 'Start Planning'
  }
}

export function createExecutionAgentDraft(
  family: ExecutionAgentDraft['family'],
  role: string,
  index: number
): ExecutionAgentDraft {
  return {
    family,
    role,
    label: suggestExecutionAgentLabel(family, role, index),
    intervalSec: suggestExecutionInterval(role),
    model: '',
    profile: ''
  }
}

export function defaultExecutionRoster(taskKind: string): ExecutionAgentDraft[] {
  const workflow = workflowForTaskKind(taskKind)
  if (workflow === 'review') {
    return [
      createExecutionAgentDraft('codex', 'lead', 0),
      createExecutionAgentDraft('codex', 'reviewer', 1),
      createExecutionAgentDraft('codex', 'qa', 2)
    ]
  }
  if (workflow === 'analysis') {
    return [
      createExecutionAgentDraft('codex', 'lead', 0),
      createExecutionAgentDraft('codex', 'reviewer', 1)
    ]
  }
  return [
    createExecutionAgentDraft('codex', 'lead', 0),
    createExecutionAgentDraft('codex', 'dev', 1),
    createExecutionAgentDraft('codex', 'qa', 2)
  ]
}

export function suggestExecutionAgentLabel(
  family: ExecutionAgentDraft['family'],
  role: string,
  index: number
): string {
  return `${family}-${role}-${index + 1}`
}

export function suggestExecutionInterval(role: string): string {
  switch (role) {
    case 'lead':
      return '120'
    case 'reviewer':
      return '150'
    case 'qa':
      return '180'
    default:
      return '90'
  }
}

export function updateExecutionAgentDraft(
  setExecutionAgents: Dispatch<SetStateAction<ExecutionAgentDraft[]>>,
  index: number,
  field: keyof Pick<ExecutionAgentDraft, 'label' | 'intervalSec' | 'model' | 'profile'>,
  value: string
) {
  setExecutionAgents((current: ExecutionAgentDraft[]) => current.map((entry, entryIndex) => entryIndex === index ? { ...entry, [field]: value } : entry))
}

export async function copyText(
  value: string,
  setStatus: (value: string) => void,
  setError: (value: string) => void,
  successMessage = 'Copied to clipboard.'
) {
  try {
    await navigator.clipboard.writeText(value)
    setError('')
    setStatus(successMessage)
  } catch (error) {
    setStatus('')
    setError(error instanceof Error ? error.message : String(error))
  }
}

export function roleSatisfies(
  required: string,
  agentRoles: string[]
): boolean {
  if (agentRoles.includes(required)) return true
  if (agentRoles.includes('dev')) {
    return required === 'frontend_dev' || required === 'backend_dev'
  }
  return false
}

export function agentSatisfiesRequiredRoles(
  agentRoles: string[],
  requiredRoles: string[]
): boolean {
  if (requiredRoles.length === 0) return true
  return requiredRoles.some((required) => roleSatisfies(required, agentRoles))
}

export function formatTs(value: string): string {
  if (!value) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString()
}

export function compareTasksByUpdatedAt(left: TaskNode, right: TaskNode): number {
  const leftTs = Date.parse(left.updatedAt)
  const rightTs = Date.parse(right.updatedAt)
  const safeLeftTs = Number.isFinite(leftTs) ? leftTs : 0
  const safeRightTs = Number.isFinite(rightTs) ? rightTs : 0
  return safeRightTs - safeLeftTs || compareTaskIdentity(left, right)
}

export function compareTasksByPriority(left: TaskNode, right: TaskNode): number {
  return normalizePriorityLevel(left.priority) - normalizePriorityLevel(right.priority) || left.complexity - right.complexity || compareTaskIdentity(left, right)
}

export function compareTasksByActivity(left: TaskNode, right: TaskNode): number {
  const activityDiff = getTaskActivityRank(left.status) - getTaskActivityRank(right.status)
  if (activityDiff !== 0) return activityDiff
  return compareTasksByUpdatedAt(left, right)
}

export function getTaskActivityRank(status: string): number {
  switch (status) {
    case 'in_progress':
    case 'review_in_progress':
    case 'qa_in_progress':
      return 0
    case 'blocked':
      return 1
    case 'ready_for_review':
    case 'changes_required':
    case 'ready_for_qa':
    case 'qa_failed':
      return 2
    case 'ready':
      return 3
    case 'draft':
      return 4
    case 'done':
    case 'cancelled':
      return 5
    default:
      return 6
  }
}

export function compareTaskIdentity(left: TaskNode, right: TaskNode): number {
  return left.title.localeCompare(right.title) || left.id.localeCompare(right.id)
}

export function compareFindingsBySeverity(left: ReviewFinding, right: ReviewFinding): number {
  return getFindingSeverityRank(left.severity) - getFindingSeverityRank(right.severity)
    || compareIsoTimestamp(right.updatedAt, left.updatedAt)
    || left.title.localeCompare(right.title)
}

export function getFindingSeverityRank(value: ReviewFinding['severity']): number {
  switch (value) {
    case 'critical':
      return 0
    case 'high':
      return 1
    case 'medium':
      return 2
    default:
      return 3
  }
}

export function compareIsoTimestamp(left: string, right: string): number {
  const leftTs = Date.parse(left)
  const rightTs = Date.parse(right)
  const safeLeft = Number.isFinite(leftTs) ? leftTs : 0
  const safeRight = Number.isFinite(rightTs) ? rightTs : 0
  return safeLeft - safeRight
}

export function toPreviewText(payload: Record<string, unknown>): string {
  const keys = ['event', 'eventType', 'topic', 'taskId', 'sender', 'note', 'status', 'entity', 'action']
  const parts: string[] = []
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim()) {
      parts.push(`${key}=${value.trim()}`)
    }
  }
  if (parts.length > 0) return parts.join(' • ')
  const compact = JSON.stringify(payload)
  return compact.length > 180 ? `${compact.slice(0, 180)}...` : compact
}

function readPreviewString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  return typeof value === 'string' ? value.trim() : ''
}

function readPreviewRecord(payload: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = payload[key]
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function compactPreview(value: unknown, fallback = 'n/a'): string {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

function compactChangeSet(payload: Record<string, unknown>): string {
  const changes: string[] = []
  for (const [key, value] of Object.entries(payload)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    if (!('from' in value) || !('to' in value)) continue
    const change = value as { from?: unknown; to?: unknown }
    changes.push(`${key} ${compactPreview(change.from, 'empty')} -> ${compactPreview(change.to, 'empty')}`)
  }
  return changes.slice(0, 4).join(', ')
}

export function formatRuntimeLogPreview(entry: RuntimeLogRecord): string {
  const prefix = `${entry.component}:${entry.event}`
  return entry.message ? `${prefix} ${entry.message}` : prefix
}

export function formatLivePreview(item: LiveItem): string {
  const payload = item.payload
  const eventName = (
    readPreviewString(payload, 'event') ||
    readPreviewString(payload, 'eventType') ||
    readPreviewString(payload, 'type')
  ).toUpperCase()

  if (eventName === 'TASK_UPDATED' || eventName === 'TASK_UPDATE' || eventName === 'TASK_UPDATED_EVENT') {
    const taskId = readPreviewString(payload, 'taskId')
    const title = readPreviewString(payload, 'taskDisplayRef') || readPreviewString(payload, 'title') || readPreviewString(payload, 'taskTitle')
    const taskLabel = formatTaskLabel(taskId || undefined, {
      title,
      displayRef: readPreviewString(payload, 'taskDisplayRef')
    })
    const changes = compactChangeSet(payload)
    return [`TASK_UPDATED`, taskLabel, changes || toPreviewText(payload)]
      .filter(Boolean)
      .join(' | ')
  }

  if (eventName === 'TASK_CREATE' || eventName === 'TASK_CREATED') {
    const taskId = readPreviewString(payload, 'taskId')
    const title = readPreviewString(payload, 'taskDisplayRef') || readPreviewString(payload, 'title') || readPreviewString(payload, 'taskTitle')
    const taskLabel = formatTaskLabel(taskId || undefined, {
      title,
      displayRef: readPreviewString(payload, 'taskDisplayRef')
    })
    const status = readPreviewString(payload, 'status')
    return ['TASK_CREATE', taskLabel, status].filter(Boolean).join(' | ')
  }

  if (eventName === 'CHANNEL_POST' || item.source === 'channel') {
    const topic = readPreviewString(payload, 'topic')
    const sender = readPreviewString(payload, 'sender')
    const message = readPreviewString(payload, 'message') || readPreviewString(payload, 'text')
    return ['CHANNEL_POST', topic || 'channel', sender, message].filter(Boolean).join(' | ')
  }

  if (eventName === 'MEMORY_UPSERT' || item.source === 'memory') {
    const metadata = readPreviewRecord(payload, 'metadata')
    const memoryType = readPreviewString(payload, 'memoryType') || compactPreview(metadata?.memoryType, '')
    const topic = readPreviewString(payload, 'topic') || compactPreview(metadata?.topic, '')
    const key = readPreviewString(payload, 'key') || readPreviewString(payload, 'id') || readPreviewString(payload, 'entity')
    return ['MEMORY_UPSERT', memoryType || 'memory', topic || key || toPreviewText(payload)].filter(Boolean).join(' | ')
  }

  return toPreviewText(payload)
}

export function formatMemorySearchPreview(item: SearchResult): string {
  return [
    item.scope || item.source,
    item.path || item.sessionId || 'n/a',
    `score ${item.score.toFixed(2)}`,
    item.memoryType ? `type=${item.memoryType}` : '',
    item.topic ? `topic=${item.topic}` : '',
    item.confidence ? `confidence=${item.confidence}` : ''
  ].filter(Boolean).join(' | ')
}

export function formatMemoryEventPreview(entry: MemoryEvent): string {
  const metadata = entry.metadata || {}
  const memoryType = compactPreview(metadata.memoryType, '')
  const topic = compactPreview(metadata.topic, '')
  return [
    `${entry.action}:${entry.entity}`,
    entry.actorAgent || 'system',
    memoryType ? `type=${memoryType}` : '',
    topic ? `topic=${topic}` : '',
    entry.projectPath || 'no-project'
  ].filter(Boolean).join(' | ')
}

const EVENT_LABELS: Record<string, string> = {
  task_created: 'Task created',
  task_updated: 'Task updated',
  task_list_upsert: 'List updated',
  task_dependency_added: 'Dependency added',
}

export function formatEventLabel(eventType: string): string {
  return EVENT_LABELS[eventType] || eventType.replace(/_/g, ' ')
}

export function formatEventSummary(event: TaskEvent): string {
  const p = event.payload
  if (!p) return ''

  if (event.eventType === 'task_created') {
    const parts: string[] = []
    if (typeof p.title === 'string') parts.push(`"${p.title}"`)
    if (typeof p.status === 'string') parts.push(p.status)
    return parts.join(' · ') || ''
  }

  if (event.eventType === 'task_updated') {
    const transitions: string[] = []
    for (const [key, val] of Object.entries(p)) {
      if (val && typeof val === 'object' && 'from' in val && 'to' in val) {
        const { from, to } = val as { from: unknown; to: unknown }
        transitions.push(`${key}: ${from ?? '∅'} → ${to ?? '∅'}`)
      }
    }
    const summary = transitions.join(' · ')
    if (typeof p.implementationNotes === 'string') {
      return summary ? `${summary} · notes: ${p.implementationNotes}` : p.implementationNotes
    }
    return summary || ''
  }

  if (event.eventType === 'task_list_upsert') {
    if (typeof p.title === 'string') return p.title
  }

  if (event.eventType === 'task_dependency_added') {
    const dep = typeof p.dependsOnTaskId === 'string' ? formatTaskLabel(p.dependsOnTaskId) : ''
    return dep ? `depends on ${dep}…` : ''
  }

  return toPreviewText(p)
}

export function describeDecisionHeadline(event: TaskEvent, task: TaskNode | null): string {
  const payload = event.payload || {}
  const taskLabel = formatTaskLabel(event.taskId ?? undefined, {
    title: task?.title || readPreviewString(payload, 'taskTitle') || readPreviewString(payload, 'title'),
    displayRef: task?.displayRef || readPreviewString(payload, 'taskDisplayRef')
  })

  if (event.eventType === 'task_updated') {
    const statusChange = payload.status
    if (statusChange && typeof statusChange === 'object' && 'to' in statusChange) {
      const nextStatus = typeof statusChange.to === 'string' ? humanizeStatus(statusChange.to) : 'updated'
      return `${taskLabel} moved to ${nextStatus}`
    }
    const ownerChange = payload.ownerAgent
    if (ownerChange && typeof ownerChange === 'object' && 'to' in ownerChange) {
      return `${taskLabel} reassigned`
    }
    if (payload.metadata && typeof payload.metadata === 'object') {
      return `${taskLabel} workflow updated`
    }
  }

  if (event.eventType === 'task_created') {
    return `Created ${taskLabel}`
  }

  if (event.eventType === 'task_dependency_added') {
    return `${taskLabel} sequencing updated`
  }

  return `${formatEventLabel(event.eventType)} • ${taskLabel}`
}

export function summarizeRecord(data: Record<string, unknown>, maxEntries = 6): string[] {
  return Object.entries(data)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, maxEntries)
    .map(([key, value]) => `${key}: ${formatDataValue(value)}`)
}

export function formatDataValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map((item) => formatDataValue(item)).join(', ')
  if (typeof value === 'object' && value) return `${Object.keys(value as Record<string, unknown>).length} field(s)`
  return 'n/a'
}
