import type { TaskGraphResponse, TaskNode } from '../types'
import { executableLeaves, observedExecutionState } from '../../../src/core/task-metrics.js'
import { normalizeComplexityLevel } from '../shared/complexity'
import { normalizePriorityLevel } from '../shared/priority'
import { resolveTaskAssignee } from './taskAssignee'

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

export const OPEN_TASK_STATUSES = TASK_STATUSES.filter(
  (status) => status !== 'done' && status !== 'cancelled'
)
export const DEFAULT_EXCLUDED_TAGS = ['meta', 'ots-2026', 'article', 'demo']

export type AssignmentFilter = 'all' | 'assigned' | 'unassigned'
export type BooleanFilter = 'all' | 'yes' | 'no'

/**
 * Blocked status and unresolved blockers are different facts and neither implies the other: a task
 * can sit at `status: blocked` with no dependency edge at all, and a `draft` task can carry an
 * unresolved dependency without ever being marked blocked. One boolean could only ever name one of
 * them, so the operator asking "what is blocked?" got whichever one the code happened to mean.
 */
export type BlockedFilter = 'all' | 'any' | 'blockers' | 'status' | 'none'

const LEGACY_BLOCKED_VALUES: Record<string, BlockedFilter> = { yes: 'blockers', no: 'none' }

/**
 * Observed execution of an active claim, not its status: the Cockpit Stalled and Executing bands
 * drill down here, so the list must use the same leaf classifier and evidence window as the band
 * count (task 9074a25f).
 */
export type ExecutionFilter = 'all' | 'executing' | 'stalled'
/**
 * Cockpit progress counts executable leaves only (no summary containers, task cfbbfa13), so its
 * drilldowns restrict the list the same way.
 */
export type RowScopeFilter = 'all' | 'leaves'
export type ExecutionFilterContext = { windowMs: number; nowMs: number; leafIds: ReadonlySet<string> }
export type TaskTimeField = 'created' | 'updated'
export type TaskTimeRange = 'all' | '1h' | '24h' | '7d' | '30d' | 'custom'
export type TaskSortPreset = 'importance' | 'priority-status' | 'status-priority' | 'recent' | 'custom'
export type TaskSortKey =
  | 'priority'
  | 'status'
  | 'updated'
  | 'created'
  | 'active-sprint'
  | 'critical-path'
  | 'dependents'
  | 'assignee'
  | 'title'
export type SortDirection = 'asc' | 'desc'

export type TaskSortRule = {
  key: TaskSortKey
  direction: SortDirection
}

export type TaskTriageState = {
  query: string
  statuses: string[]
  priorities: number[]
  complexities: number[]
  agents: string[]
  assignment: AssignmentFilter
  blocked: BlockedFilter
  blocking: BooleanFilter
  execution: ExecutionFilter
  rowScope: RowScopeFilter
  includeTags: string[]
  excludeTags: string[]
  timeField: TaskTimeField
  timeRange: TaskTimeRange
  customFrom: string
  customTo: string
  sortPreset: TaskSortPreset
  customSort: TaskSortRule[]
}

export type TaskQueryFacts = {
  assignedAgentId?: string
  assignedAgentLabel: string
  hasBlockers: boolean
  dependentCount: number
  activeSprint: boolean
  criticalPath: boolean
}

export type TaskQueryContext = {
  factsByTaskId: Map<string, TaskQueryFacts>
}

export const DEFAULT_CUSTOM_SORT: TaskSortRule[] = [
  { key: 'priority', direction: 'asc' },
  { key: 'status', direction: 'asc' },
  { key: 'updated', direction: 'desc' }
]

export function createDefaultTaskTriageState(): TaskTriageState {
  return {
    query: '',
    statuses: [...OPEN_TASK_STATUSES],
    priorities: [],
    complexities: [],
    agents: [],
    assignment: 'all',
    blocked: 'all',
    blocking: 'all',
    execution: 'all',
    rowScope: 'all',
    includeTags: [],
    excludeTags: [...DEFAULT_EXCLUDED_TAGS],
    timeField: 'updated',
    timeRange: 'all',
    customFrom: '',
    customTo: '',
    sortPreset: 'importance',
    customSort: DEFAULT_CUSTOM_SORT.map((rule) => ({ ...rule }))
  }
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim()
}

const TASK_ID_QUERY_PATTERN = /^[0-9a-f]+(-[0-9a-f]+)*$/i

/**
 * A copied/typed task reference is a navigation intent, not a prose search term: it is a full
 * UUID or a hex prefix of one, at least 8 hex characters (the compact ID length used throughout
 * this app), never containing spaces the way a title or description search would. Ordinary text
 * search keeps filtering the current list; an ID-shaped query instead resolves across the whole
 * namespace (task 5433b877).
 */
export function isTaskIdQuery(query: string): boolean {
  const trimmed = query.trim()
  if (!TASK_ID_QUERY_PATTERN.test(trimmed)) return false
  return trimmed.replace(/-/g, '').length >= 8
}

function normalizedUnique(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort()
}

function readStringArray(params: URLSearchParams, key: string, fallback: string[]): string[] {
  const value = params.get(key)
  if (value === null) return [...fallback]
  if (value === 'all' || value === '') return []
  return normalizedUnique(value.split(','))
}

function readEnum<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return value && allowed.includes(value as T) ? value as T : fallback
}

function readBlockedFilter(value: string | null): BlockedFilter {
  const legacy = value ? LEGACY_BLOCKED_VALUES[value] : undefined
  if (legacy) return legacy
  return readEnum(value, ['all', 'any', 'blockers', 'status', 'none'], 'all')
}

function readPriorities(params: URLSearchParams): number[] {
  const values = readStringArray(params, 'taskPriority', [])
  const priorities = values
    .filter((value) => /^[0-4]$/.test(value))
    .map(Number)
  return Array.from(new Set(priorities)).sort((left, right) => left - right)
}

function readComplexities(params: URLSearchParams): number[] {
  const values = readStringArray(params, 'taskComplexity', [])
  const complexities = values
    .filter((value) => /^[0-5]$/.test(value))
    .map(Number)
  return Array.from(new Set(complexities)).sort((left, right) => left - right)
}

const SORT_KEYS: readonly TaskSortKey[] = [
  'priority',
  'status',
  'updated',
  'created',
  'active-sprint',
  'critical-path',
  'dependents',
  'assignee',
  'title'
]

function readCustomSort(value: string | null): TaskSortRule[] {
  if (!value) return DEFAULT_CUSTOM_SORT.map((rule) => ({ ...rule }))
  const rules: TaskSortRule[] = []
  for (const item of value.split(',')) {
    const [key, direction] = item.split(':')
    if (!SORT_KEYS.includes(key as TaskSortKey)) continue
    if (direction !== 'asc' && direction !== 'desc') continue
    if (rules.some((rule) => rule.key === key)) continue
    rules.push({ key: key as TaskSortKey, direction })
    if (rules.length === 4) break
  }
  return rules.length > 0 ? rules : DEFAULT_CUSTOM_SORT.map((rule) => ({ ...rule }))
}

function readIsoLocal(value: string | null): string {
  if (!value) return ''
  return Number.isFinite(Date.parse(value)) ? value : ''
}

export function taskTriageStateFromUrl(url: URL): TaskTriageState {
  const defaults = createDefaultTaskTriageState()
  const params = url.searchParams
  const statusValues = readStringArray(params, 'taskStatus', defaults.statuses)
  const validStatuses = statusValues
    .filter((status) => TASK_STATUSES.includes(status as (typeof TASK_STATUSES)[number]))
  const statuses = statusValues.length > 0 && validStatuses.length === 0
    ? [...defaults.statuses]
    : validStatuses
  return {
    query: params.get('taskQuery') || '',
    statuses,
    priorities: readPriorities(params),
    complexities: readComplexities(params),
    agents: readStringArray(params, 'taskAgent', []),
    assignment: readEnum(params.get('taskAssignment'), ['all', 'assigned', 'unassigned'], 'all'),
    blocked: readBlockedFilter(params.get('taskBlocked')),
    blocking: readEnum(params.get('taskBlocking'), ['all', 'yes', 'no'], 'all'),
    execution: readEnum(params.get('taskExecution'), ['all', 'executing', 'stalled'], 'all'),
    rowScope: readEnum(params.get('taskRows'), ['all', 'leaves'], 'all'),
    includeTags: readStringArray(params, 'taskTags', []),
    excludeTags: readStringArray(params, 'taskExcludeTags', defaults.excludeTags),
    timeField: readEnum(params.get('taskTimeField'), ['created', 'updated'], 'updated'),
    timeRange: readEnum(params.get('taskTimeRange'), ['all', '1h', '24h', '7d', '30d', 'custom'], 'all'),
    customFrom: readIsoLocal(params.get('taskFrom')),
    customTo: readIsoLocal(params.get('taskTo')),
    sortPreset: readEnum(
      params.get('taskSort'),
      ['importance', 'priority-status', 'status-priority', 'recent', 'custom'],
      'importance'
    ),
    customSort: readCustomSort(params.get('taskSortKeys'))
  }
}

function arraysEqual(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function setParam(params: URLSearchParams, key: string, value: string | null): void {
  if (value === null) params.delete(key)
  else params.set(key, value)
}

export function writeTaskTriageStateToUrl(url: URL, state: TaskTriageState): URL {
  const next = new URL(url.toString())
  const params = next.searchParams
  const defaults = createDefaultTaskTriageState()

  setParam(params, 'taskQuery', state.query.trim() || null)
  setParam(params, 'taskStatus', arraysEqual(state.statuses, defaults.statuses) ? null : state.statuses.join(',') || 'all')
  setParam(params, 'taskPriority', state.priorities.length ? state.priorities.join(',') : null)
  setParam(params, 'taskComplexity', state.complexities.length ? state.complexities.join(',') : null)
  setParam(params, 'taskAgent', state.agents.length ? state.agents.join(',') : null)
  setParam(params, 'taskAssignment', state.assignment === 'all' ? null : state.assignment)
  setParam(params, 'taskBlocked', state.blocked === 'all' ? null : state.blocked)
  setParam(params, 'taskBlocking', state.blocking === 'all' ? null : state.blocking)
  setParam(params, 'taskExecution', state.execution === 'all' ? null : state.execution)
  setParam(params, 'taskRows', state.rowScope === 'all' ? null : state.rowScope)
  setParam(params, 'taskTags', state.includeTags.length ? state.includeTags.join(',') : null)
  setParam(
    params,
    'taskExcludeTags',
    arraysEqual(state.excludeTags, defaults.excludeTags) ? null : state.excludeTags.join(',') || 'all'
  )
  setParam(params, 'taskTimeField', state.timeField === 'updated' ? null : state.timeField)
  setParam(params, 'taskTimeRange', state.timeRange === 'all' ? null : state.timeRange)
  setParam(params, 'taskFrom', state.timeRange === 'custom' && state.customFrom ? state.customFrom : null)
  setParam(params, 'taskTo', state.timeRange === 'custom' && state.customTo ? state.customTo : null)
  setParam(params, 'taskSort', state.sortPreset === 'importance' ? null : state.sortPreset)
  setParam(
    params,
    'taskSortKeys',
    state.sortPreset === 'custom'
      ? state.customSort.map((rule) => `${rule.key}:${rule.direction}`).join(',')
      : null
  )
  return next
}

function readBoolean(value: unknown): boolean {
  return value === true
}

export function buildTaskQueryContext(
  graph: TaskGraphResponse['graph'] | null,
  agentLabel?: (id: string) => string | undefined
): TaskQueryContext {
  const factsByTaskId = new Map<string, TaskQueryFacts>()
  if (!graph) return { factsByTaskId }

  const dependentCountByTaskId = new Map<string, number>()
  for (const dependency of graph.dependencies || []) {
    dependentCountByTaskId.set(
      dependency.dependsOnTaskId,
      (dependentCountByTaskId.get(dependency.dependsOnTaskId) || 0) + 1
    )
  }

  const activeSummaryIds = new Set<string>()
  for (const task of graph.tasks) {
    const isSummary = readBoolean(task.metadata?.isSummaryTask) || readBoolean(task.metadata?.summaryTask)
    if (isSummary && task.status !== 'done' && task.status !== 'cancelled') activeSummaryIds.add(task.id)
  }

  for (const task of graph.tasks) {
    const assignee = resolveTaskAssignee(task, agentLabel)
    const dependentCount = dependentCountByTaskId.get(task.id) || 0
    const routing = task.metadata?.routing
    const routingCritical = routing && typeof routing === 'object' && !Array.isArray(routing)
      ? readBoolean((routing as Record<string, unknown>).criticalPath)
      : false
    const summaryId = task.summaryTaskId || (
      typeof task.metadata?.summaryTaskId === 'string'
        ? task.metadata.summaryTaskId
        : typeof task.metadata?.parentTaskId === 'string'
          ? task.metadata.parentTaskId
          : ''
    )
    factsByTaskId.set(task.id, {
      assignedAgentId: assignee.id,
      assignedAgentLabel: assignee.label,
      hasBlockers: (task.blockedBy || []).length > 0,
      dependentCount,
      activeSprint: Boolean(summaryId && activeSummaryIds.has(summaryId)),
      criticalPath: readBoolean(task.metadata?.criticalPath) || routingCritical || dependentCount > 0
    })
  }
  return { factsByTaskId }
}

function taskTimestamp(task: TaskNode, field: TaskTimeField): number {
  return Date.parse(field === 'created' ? task.createdAt : task.updatedAt)
}

function timeBounds(state: TaskTriageState, now: number): { from?: number; to?: number } {
  const durations: Partial<Record<TaskTimeRange, number>> = {
    '1h': 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000
  }
  const duration = durations[state.timeRange]
  if (duration) return { from: now - duration, to: now }
  if (state.timeRange !== 'custom') return {}
  const from = Date.parse(state.customFrom)
  const to = Date.parse(state.customTo)
  return {
    from: Number.isFinite(from) ? from : undefined,
    to: Number.isFinite(to) ? to : undefined
  }
}

function matchesBooleanFilter(value: boolean, filter: BooleanFilter): boolean {
  return filter === 'all' || (filter === 'yes' ? value : !value)
}

export function taskIsBlockedByStatus(task: TaskNode): boolean {
  return task.status === 'blocked'
}

function matchesBlockedFilter(task: TaskNode, facts: TaskQueryFacts, filter: BlockedFilter): boolean {
  const byStatus = taskIsBlockedByStatus(task)
  switch (filter) {
    case 'all': return true
    case 'any': return byStatus || facts.hasBlockers
    case 'blockers': return facts.hasBlockers
    case 'status': return byStatus
    case 'none': return !byStatus && !facts.hasBlockers
  }
}

export function taskMatchesTriageState(
  task: TaskNode,
  facts: TaskQueryFacts,
  state: TaskTriageState,
  now = Date.now(),
  execution?: ExecutionFilterContext,
  leafIds?: ReadonlySet<string>
): boolean {
  if (state.statuses.length > 0 && !state.statuses.includes(task.status)) return false
  if (state.execution !== 'all' && !matchesExecutionFilter(task, state.execution, execution)) return false
  if (state.rowScope === 'leaves' && !leafIds?.has(task.id)) return false
  if (state.priorities.length > 0 && !state.priorities.includes(normalizePriorityLevel(task.priority))) return false
  if (state.complexities.length > 0 && !state.complexities.includes(normalizeComplexityLevel(task.complexity))) return false
  if (state.agents.length > 0 && (!facts.assignedAgentId || !state.agents.includes(facts.assignedAgentId))) return false
  if (state.assignment === 'assigned' && !facts.assignedAgentId) return false
  if (state.assignment === 'unassigned' && facts.assignedAgentId) return false
  if (!matchesBlockedFilter(task, facts, state.blocked)) return false
  if (!matchesBooleanFilter(facts.dependentCount > 0, state.blocking)) return false

  const tags = new Set((task.tags || []).map(normalizeText))
  if (state.includeTags.some((tag) => !tags.has(normalizeText(tag)))) return false
  if (state.excludeTags.some((tag) => tags.has(normalizeText(tag)))) return false

  const bounds = timeBounds(state, now)
  const timestamp = taskTimestamp(task, state.timeField)
  if (bounds.from !== undefined && (!Number.isFinite(timestamp) || timestamp < bounds.from)) return false
  if (bounds.to !== undefined && (!Number.isFinite(timestamp) || timestamp > bounds.to)) return false

  const terms = normalizeText(state.query).split(/\s+/).filter(Boolean)
  if (terms.length > 0) {
    const searchIndex = normalizeText([
      task.id,
      task.id.slice(0, 8),
      task.title,
      task.description || '',
      ...(task.tags || []),
      task.displayRef || '',
      task.summaryTitle || '',
      facts.assignedAgentLabel
    ].join(' '))
    if (terms.some((term) => !searchIndex.includes(term))) return false
  }
  return true
}

const STATUS_RANK = new Map([
  'qa_failed',
  'changes_required',
  'blocked',
  'ready_for_review',
  'ready_for_qa',
  'in_progress',
  'review_in_progress',
  'qa_in_progress',
  'tested',
  'ready',
  'draft',
  'done',
  'cancelled'
].map((status, index) => [status, index]))

function compareValues(left: string | number, right: string | number): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  return String(left).localeCompare(String(right))
}

function sortValue(task: TaskNode, facts: TaskQueryFacts, key: TaskSortKey): string | number {
  switch (key) {
    case 'priority': return normalizePriorityLevel(task.priority)
    case 'status': return STATUS_RANK.get(task.status) ?? 99
    case 'updated': return Date.parse(task.updatedAt) || 0
    case 'created': return Date.parse(task.createdAt) || 0
    case 'active-sprint': return Number(facts.activeSprint)
    case 'critical-path': return Number(facts.criticalPath)
    case 'dependents': return facts.dependentCount
    case 'assignee': return facts.assignedAgentLabel
    case 'title': return task.title
  }
}

function compareImportance(
  left: TaskNode,
  right: TaskNode,
  leftFacts: TaskQueryFacts,
  rightFacts: TaskQueryFacts
): number {
  const priority = normalizePriorityLevel(left.priority) - normalizePriorityLevel(right.priority)
  if (priority !== 0) return priority
  if (leftFacts.activeSprint !== rightFacts.activeSprint) return Number(rightFacts.activeSprint) - Number(leftFacts.activeSprint)
  if (leftFacts.criticalPath !== rightFacts.criticalPath) return Number(rightFacts.criticalPath) - Number(leftFacts.criticalPath)
  if (leftFacts.dependentCount !== rightFacts.dependentCount) return rightFacts.dependentCount - leftFacts.dependentCount
  const leftBottleneck = left.status === 'ready_for_review' || left.status === 'ready_for_qa'
  const rightBottleneck = right.status === 'ready_for_review' || right.status === 'ready_for_qa'
  if (leftBottleneck !== rightBottleneck) return Number(rightBottleneck) - Number(leftBottleneck)
  const leftUpdated = Date.parse(left.updatedAt)
  const rightUpdated = Date.parse(right.updatedAt)
  if (Number.isFinite(leftUpdated) && Number.isFinite(rightUpdated) && leftUpdated !== rightUpdated) {
    return leftUpdated - rightUpdated
  }
  return left.id.localeCompare(right.id)
}

function sortRulesForPreset(state: TaskTriageState): TaskSortRule[] | null {
  switch (state.sortPreset) {
    case 'importance': return null
    case 'priority-status': return [
      { key: 'priority', direction: 'asc' },
      { key: 'status', direction: 'asc' },
      { key: 'updated', direction: 'desc' }
    ]
    case 'status-priority': return [
      { key: 'status', direction: 'asc' },
      { key: 'priority', direction: 'asc' },
      { key: 'updated', direction: 'desc' }
    ]
    case 'recent': return [
      { key: 'updated', direction: 'desc' },
      { key: 'priority', direction: 'asc' }
    ]
    case 'custom': return state.customSort
  }
}

export function compareTasksForTriage(
  left: TaskNode,
  right: TaskNode,
  context: TaskQueryContext,
  state: TaskTriageState
): number {
  const leftFacts = context.factsByTaskId.get(left.id) || emptyFacts()
  const rightFacts = context.factsByTaskId.get(right.id) || emptyFacts()
  const rules = sortRulesForPreset(state)
  if (!rules) return compareImportance(left, right, leftFacts, rightFacts)
  for (const rule of rules) {
    const compared = compareValues(sortValue(left, leftFacts, rule.key), sortValue(right, rightFacts, rule.key))
    if (compared !== 0) return rule.direction === 'asc' ? compared : -compared
  }
  return left.id.localeCompare(right.id)
}

export function filterAndSortTasks(
  tasks: TaskNode[],
  context: TaskQueryContext,
  state: TaskTriageState,
  now = Date.now(),
  executionWindowMs?: number
): TaskNode[] {
  const leafIds = state.execution === 'all' && state.rowScope === 'all'
    ? undefined
    : new Set(executableLeaves(tasks).map((task) => task.id))
  const execution = state.execution === 'all' || executionWindowMs === undefined || !leafIds
    ? undefined
    : { windowMs: executionWindowMs, nowMs: now, leafIds }
  return tasks
    .filter((task) => taskMatchesTriageState(
      task,
      context.factsByTaskId.get(task.id) || emptyFacts(),
      state,
      now,
      execution,
      leafIds
    ))
    .sort((left, right) => compareTasksForTriage(left, right, context, state))
}

// Without the workspace evidence window the classification is unknown, so nothing matches rather
// than a guess under a different window than the Cockpit count used.
function matchesExecutionFilter(task: TaskNode, filter: Exclude<ExecutionFilter, 'all'>, context?: ExecutionFilterContext): boolean {
  if (!context || !context.leafIds.has(task.id)) return false
  return observedExecutionState(task, context.windowMs, context.nowMs) === filter
}

export function resolveSelectedTaskId(
  allTasks: readonly TaskNode[],
  visibleTasks: readonly TaskNode[],
  selectedTaskId: string
): string {
  if (allTasks.length === 0) return selectedTaskId
  if (selectedTaskId && allTasks.some((task) => task.id === selectedTaskId)) return selectedTaskId
  // Nothing visible means nothing to select: an arbitrary task in the inspector
  // next to an empty list reads as a stale, unrelated result.
  return visibleTasks[0]?.id || ''
}

/**
 * Following a dependency link to a task the filters exclude is the feature, not a bug, so the
 * selection deliberately survives a result set that does not contain it. But the operator who just
 * narrowed the filters themselves is asking a different question, and answering it with an
 * unchanged inspector reads as a filter that did not apply. So a manual filter change pulls the
 * selection back into view, while every other path keeps it and the inspector says out loud that
 * what it shows is outside the current results.
 */
export function resolveSelectedTaskIdAfterFilterChange(
  visibleTasks: readonly TaskNode[],
  selectedTaskId: string
): string {
  if (selectedTaskId && visibleTasks.some((task) => task.id === selectedTaskId)) return selectedTaskId
  return visibleTasks[0]?.id || ''
}

export function selectionIsOutOfView(
  visibleTasks: readonly TaskNode[],
  selectedTaskId: string
): boolean {
  if (!selectedTaskId) return false
  return !visibleTasks.some((task) => task.id === selectedTaskId)
}

function emptyFacts(): TaskQueryFacts {
  return {
    assignedAgentLabel: 'unassigned',
    hasBlockers: false,
    dependentCount: 0,
    activeSprint: false,
    criticalPath: false
  }
}

export type QuickFilterPreset = 'open' | 'ready-unassigned' | 'blocked' | 'blocking' | 'high-open' | 'recent'

export function applyQuickFilterPreset(state: TaskTriageState, preset: QuickFilterPreset): TaskTriageState {
  const next = createDefaultTaskTriageState()
  next.query = state.query
  next.sortPreset = state.sortPreset
  next.customSort = state.customSort.map((rule) => ({ ...rule }))
  switch (preset) {
    case 'open':
      return next
    case 'ready-unassigned':
      next.statuses = ['ready']
      next.assignment = 'unassigned'
      next.blocked = 'none'
      return next
    case 'blocked':
      next.blocked = 'any'
      return next
    case 'blocking':
      next.blocking = 'yes'
      return next
    case 'high-open':
      next.priorities = [0, 1]
      return next
    case 'recent':
      next.timeField = 'updated'
      next.timeRange = '24h'
      return next
  }
}

export function clearAllTaskFilters(state: TaskTriageState): TaskTriageState {
  return {
    ...createDefaultTaskTriageState(),
    query: state.query,
    statuses: [],
    excludeTags: [],
    sortPreset: state.sortPreset,
    customSort: state.customSort.map((rule) => ({ ...rule }))
  }
}

export function activeQuickFilterPreset(state: TaskTriageState): QuickFilterPreset | null {
  const presets: QuickFilterPreset[] = ['open', 'ready-unassigned', 'blocked', 'blocking', 'high-open', 'recent']
  for (const preset of presets) {
    const candidate = applyQuickFilterPreset(state, preset)
    if (triageFilterDimensionsEqual(state, candidate)) return preset
  }
  return null
}

function triageFilterDimensionsEqual(left: TaskTriageState, right: TaskTriageState): boolean {
  return arraysEqual(left.statuses, right.statuses) &&
    arraysEqual(left.priorities, right.priorities) &&
    arraysEqual(left.complexities, right.complexities) &&
    arraysEqual(left.agents, right.agents) &&
    left.assignment === right.assignment &&
    left.blocked === right.blocked &&
    left.blocking === right.blocking &&
    left.execution === right.execution &&
    left.rowScope === right.rowScope &&
    arraysEqual(left.includeTags, right.includeTags) &&
    arraysEqual(left.excludeTags, right.excludeTags) &&
    left.timeField === right.timeField &&
    left.timeRange === right.timeRange &&
    left.customFrom === right.customFrom &&
    left.customTo === right.customTo
}

export function activeFilterCount(state: TaskTriageState): number {
  let count = 0
  if (!arraysEqual(state.statuses, OPEN_TASK_STATUSES)) count++
  if (state.priorities.length > 0) count++
  if (state.complexities.length > 0) count++
  if (state.agents.length > 0) count++
  if (state.assignment !== 'all') count++
  if (state.blocked !== 'all') count++
  if (state.blocking !== 'all') count++
  if (state.execution !== 'all') count++
  if (state.rowScope !== 'all') count++
  if (state.includeTags.length > 0) count++
  if (!arraysEqual(state.excludeTags, DEFAULT_EXCLUDED_TAGS)) count++
  if (state.timeRange !== 'all') count++
  return count
}
