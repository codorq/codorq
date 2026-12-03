import { executableLeaves } from '../../../src/core/task-metrics.js'
// Pure release-planning calculations for the Work -> Tasks UI.
//
// These are separated from the components because they carry the invariants of
// docs/plans/RELEASE_PLANNING_V1.md §4 and docs/plans/RELEASE_UI_ACCEPTANCE_SCENARIOS.md §1.2:
// membership belongs to a whole subtree rooted at a top summary or a standalone task, the UI shows
// at most one level of indentation, and progress counts executable leaves exactly once. Getting any
// of those wrong is invisible in a screenshot, so they are tested without a DOM.

export type ReleaseState = 'planned' | 'active' | 'released' | 'cancelled'
export type ReleaseExecutionMode = 'planning_only' | 'selective' | 'open'
export type TaskReleaseExecution = 'inherit' | 'allow_early' | 'hold'

export interface ReleaseSummary {
  id: string
  name: string
  version?: string
  rank: number
  state: ReleaseState
  executionMode?: ReleaseExecutionMode | string | null
  revision: number
  startDate?: string
  targetDate?: string
}

export interface HierarchyTask {
  id: string
  title: string
  status: string
  releaseId?: string | null
  releaseExecution?: TaskReleaseExecution | string | null
  isSummaryTask?: boolean
  summaryTaskId?: string
  parentSummaryTaskId?: string
  parentTaskId?: string
  updatedAt?: string
  // Set by applyReleaseTriage on an ancestor that does not match the active filter itself but is
  // kept so a matching descendant has its place in the hierarchy (task 6fc6d62c, D3). Context
  // rows are shown as such and never counted as matches.
  contextOnly?: boolean

  metadata?: Record<string, unknown>
  createdAt?: string
}

export function evaluateReleaseDispatchPolicy(input: {
  executionMode?: ReleaseExecutionMode | string | null
  taskReleaseExecution?: TaskReleaseExecution | string | null
}): { eligible: boolean; reasonCode?: string; detail?: string } {
  const mode = input.executionMode || 'planning_only'
  const taskSetting = input.taskReleaseExecution || 'inherit'
  if (taskSetting === 'hold') {
    return { eligible: false, reasonCode: 'release_task_held', detail: 'The task is explicitly held in its release.' }
  }
  if (mode === 'planning_only') {
    return { eligible: false, reasonCode: 'release_planning_only', detail: 'The release is in planning-only mode.' }
  }
  if (mode === 'selective') {
    if (taskSetting === 'allow_early') {
      return { eligible: true }
    }
    return { eligible: false, reasonCode: 'release_selective_not_opted', detail: 'The release is in selective mode and this task is not marked allow_early.' }
  }
  if (mode === 'open') {
    return { eligible: true }
  }
  return { eligible: false, reasonCode: 'release_planning_only', detail: 'Release execution mode is unknown or planning-only.' }
}


export type ReleaseFilter =
  | { kind: 'all' }
  | { kind: 'backlog' }
  | { kind: 'release'; releaseId: string }

export interface HierarchyRow {
  task: HierarchyTask
  /** 0 for roots, 1 for everything below them: the UI never indents further (invariant 3). */
  depth: 0 | 1
  isRoot: boolean
  rootId: string
  /** Set when the row's own parent is not its root, so the chain stays visible without nesting. */
  viaTitle?: string
}

export type RootResolution =
  | { rootId: string; depth: number }
  | { unresolvable: 'cycle' | 'depth_cap' }

const MAX_ROOT_DEPTH = 8
const ACTIVE_WORK_STATUSES = new Set(['in_progress', 'review_in_progress', 'qa_in_progress'])
const TERMINAL_STATUSES = new Set(['done', 'cancelled'])

// Mirrors taskGraphSummaryTaskId on the server: first present of parentSummaryTaskId,
// summaryTaskId, parentTaskId, ignoring a self-reference.
function parentIdOf(task: HierarchyTask): string | undefined {
  const candidate = task.parentSummaryTaskId || task.summaryTaskId || task.parentTaskId
  return candidate && candidate !== task.id ? candidate : undefined
}

// The rail and the move bar resolve every task's root on each render. Rebuilding the id index per
// lookup made one checkbox toggle cost over a second on a 2,000-task workspace (task 45ced8e5), so
// the index and resolved roots are cached per task array; a new array (a new graph) starts fresh.
type MembershipIndex = { byId: Map<string, HierarchyTask>; roots: Map<string, RootResolution> }
const membershipIndexes = new WeakMap<readonly HierarchyTask[], MembershipIndex>()

function membershipIndex(tasks: readonly HierarchyTask[]): MembershipIndex {
  let index = membershipIndexes.get(tasks)
  if (!index) {
    index = { byId: new Map(tasks.map((task) => [task.id, task])), roots: new Map() }
    membershipIndexes.set(tasks, index)
  }
  return index
}

export function resolveMembershipRoot(tasks: HierarchyTask[], taskId: string): RootResolution {
  const index = membershipIndex(tasks)
  let resolution = index.roots.get(taskId)
  if (!resolution) {
    resolution = walkToRoot(index.byId, taskId)
    index.roots.set(taskId, resolution)
  }
  return resolution
}

function walkToRoot(byId: Map<string, HierarchyTask>, taskId: string): RootResolution {
  let current = byId.get(taskId)
  if (!current) return { rootId: taskId, depth: 0 }

  const seen = new Set<string>([current.id])
  let depth = 0
  for (;;) {
    const parentId = parentIdOf(current)
    if (!parentId) return { rootId: current.id, depth }
    const parent = byId.get(parentId)
    // A parent outside the list is the portfolio view's "unparented or unresolved" case: the task
    // stands on its own rather than vanishing from the board.
    if (!parent) return { rootId: current.id, depth }
    if (seen.has(parent.id)) return { unresolvable: 'cycle' }
    if (depth + 1 > MAX_ROOT_DEPTH) return { unresolvable: 'depth_cap' }
    seen.add(parent.id)
    current = parent
    depth += 1
  }
}

function rootIdOf(tasks: HierarchyTask[], taskId: string): string | undefined {
  const resolved = resolveMembershipRoot(tasks, taskId)
  return 'rootId' in resolved ? resolved.rootId : undefined
}

/** The release a task actually belongs to: its own membership is inherited from its root. */
export function effectiveReleaseId(tasks: HierarchyTask[], task: HierarchyTask): string | null {
  const rootId = rootIdOf(tasks, task.id)
  if (!rootId) return task.releaseId ?? null
  const root = membershipIndex(tasks).byId.get(rootId)
  return (root?.releaseId ?? task.releaseId) ?? null
}

export function selectableRootIds(tasks: HierarchyTask[]): string[] {
  return tasks.filter((task) => rootIdOf(tasks, task.id) === task.id).map((task) => task.id)
}

export interface LeafProgress {
  total: number
  done: number
  percentage: number
}

/**
 * Counts executable leaves once. A task with any child is a container — summary flag or not, at any
 * depth — and cancelled leaves leave the denominator so a release cannot be dragged below 100% by
 * work that was called off.
 */
export function calculateLeafProgress(tasks: HierarchyTask[]): LeafProgress {
  const leaves = executableLeaves(tasks)
  const done = leaves.filter((task) => task.status === 'done').length
  return {
    total: leaves.length,
    done,
    percentage: leaves.length === 0 ? 0 : Math.round((done / leaves.length) * 100)
  }
}

/**
 * Orders tasks so every descendant follows its root, and flattens anything below the first level
 * onto one indent with a "via <parent>" caption.
 */
export function buildHierarchyRows(tasks: HierarchyTask[]): HierarchyRow[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const groups = new Map<string, HierarchyTask[]>()

  for (const task of tasks) {
    const rootId = rootIdOf(tasks, task.id) ?? task.id
    if (!groups.has(rootId)) groups.set(rootId, [])
    groups.get(rootId)!.push(task)
  }

  // A group sits where its root sits in the incoming order, which is the order the caller sorted
  // by. Ordering by first member instead would let a child hoist its whole subtree above rows the
  // operator expects to come first.
  const rootOrder = [...groups.keys()].sort((left, right) => {
    const leftIndex = tasks.findIndex((task) => task.id === left)
    const rightIndex = tasks.findIndex((task) => task.id === right)
    const leftFallback = leftIndex === -1 ? tasks.findIndex((task) => (rootIdOf(tasks, task.id) ?? task.id) === left) : leftIndex
    const rightFallback = rightIndex === -1 ? tasks.findIndex((task) => (rootIdOf(tasks, task.id) ?? task.id) === right) : rightIndex
    return leftFallback - rightFallback
  })

  const rows: HierarchyRow[] = []
  for (const rootId of rootOrder) {
    const members = groups.get(rootId) || []
    const root = members.find((task) => task.id === rootId)
    if (root) rows.push({ task: root, depth: 0, isRoot: true, rootId })
    for (const task of members) {
      if (task.id === rootId) continue
      const parentId = parentIdOf(task)
      const parent = parentId ? byId.get(parentId) : undefined
      rows.push({
        task,
        depth: 1,
        isRoot: false,
        rootId,
        viaTitle: parent && parent.id !== rootId ? parent.title : undefined
      })
    }
  }
  return rows
}

export type MoveValidation =
  | { ok: true; rootIds: string[] }
  | {
      ok: false
      reason: 'CHILD_RELEASE_DIVERGENCE' | 'RELEASE_SCOPE_LOCKED'
      offending: Array<{ taskId: string; rootId: string }>
    }

/**
 * The client-side half of the move guard. The server refuses these cases too; refusing here as well
 * is what lets the UI explain *which* row is the problem instead of surfacing a bare error code.
 */
export function validateMoveSelection(
  tasks: HierarchyTask[],
  selectedIds: string[],
  options: { releases?: ReleaseSummary[]; targetReleaseId?: string | null } = {}
): MoveValidation {
  const divergent = selectedIds
    .map((taskId) => ({ taskId, rootId: rootIdOf(tasks, taskId) ?? taskId }))
    .filter((entry) => entry.rootId !== entry.taskId)
  if (divergent.length > 0) {
    return { ok: false, reason: 'CHILD_RELEASE_DIVERGENCE', offending: divergent }
  }

  const releaseById = new Map((options.releases || []).map((release) => [release.id, release]))
  const target = options.targetReleaseId ? releaseById.get(options.targetReleaseId) : undefined
  if (target?.state === 'released') {
    return { ok: false, reason: 'RELEASE_SCOPE_LOCKED', offending: [] }
  }

  const lockedSources = selectedIds
    .map((taskId) => ({ taskId, task: tasks.find((candidate) => candidate.id === taskId) }))
    .filter(({ task }) => {
      const current = task?.releaseId ? releaseById.get(task.releaseId) : undefined
      return current?.state === 'released'
    })
    .map(({ taskId }) => ({ taskId, rootId: taskId }))
  if (lockedSources.length > 0) {
    return { ok: false, reason: 'RELEASE_SCOPE_LOCKED', offending: lockedSources }
  }

  return { ok: true, rootIds: [...selectedIds] }
}

export interface MoveSelectionSummary {
  summaries: number
  tasks: number
  activeWorkTaskIds: string[]
}

/** What the confirmation dialog states before an operator commits a bulk move. */
export function describeMoveSelection(tasks: HierarchyTask[], selectedIds: string[]): MoveSelectionSummary {
  const selected = new Set(selectedIds)
  const affected = tasks.filter((task) => selected.has(rootIdOf(tasks, task.id) ?? task.id))
  const summaries = affected.filter((task) => task.isSummaryTask === true).length
  return {
    summaries,
    tasks: affected.length - summaries,
    activeWorkTaskIds: affected.filter((task) => ACTIVE_WORK_STATUSES.has(task.status)).map((task) => task.id)
  }
}

export function serializeReleaseFilter(filter: ReleaseFilter): string | null {
  if (filter.kind === 'all') return null
  return filter.kind === 'backlog' ? 'backlog' : filter.releaseId
}

/** Whether a Tasks URL asks for the Releases view: `view=releases`, or a legacy bare `release`. */
export function readReleaseView(search: string): boolean {
  const params = new URLSearchParams(search)
  const view = params.get('view')
  if (view === 'releases') return true
  if (view === 'triage') return false
  return params.has('release')
}

// One remembered choice per workspace, shared by every release-scoped view, so the Overview and the
// Tasks board never disagree about which release the operator last chose.
const RELEASE_SELECTION_STORAGE_PREFIX = 'codorq.release-selection.'

export function getRememberedRelease(workspaceId: string | undefined): string | null {
  if (typeof window === 'undefined' || !workspaceId) return null
  try {
    return window.localStorage.getItem(`${RELEASE_SELECTION_STORAGE_PREFIX}${workspaceId}`)
  } catch {
    return null
  }
}

export function rememberRelease(workspaceId: string | undefined, filter: ReleaseFilter) {
  if (typeof window === 'undefined' || !workspaceId) return
  try {
    const serialized = serializeReleaseFilter(filter)
    const storageKey = `${RELEASE_SELECTION_STORAGE_PREFIX}${workspaceId}`
    if (serialized) {
      window.localStorage.setItem(storageKey, serialized)
    } else {
      window.localStorage.setItem(storageKey, 'all')
    }
  } catch {
    // noop
  }
}

/** An unknown id falls back to All rather than showing an empty board with no explanation. */
export function parseReleaseFilter(raw: string | null | undefined, releases: ReleaseSummary[]): ReleaseFilter {
  if (!raw) return { kind: 'all' }
  if (raw === 'backlog') return { kind: 'backlog' }
  return releases.some((release) => release.id === raw)
    ? { kind: 'release', releaseId: raw }
    : { kind: 'all' }
}

export function applyReleaseFilter(tasks: HierarchyTask[], filter: ReleaseFilter): HierarchyTask[] {
  if (filter.kind === 'all') return [...tasks]
  return tasks.filter((task) => {
    const releaseId = effectiveReleaseId(tasks, task)
    return filter.kind === 'backlog' ? releaseId === null : releaseId === filter.releaseId
  })
}

export interface ReleaseTriageOptions {
  /**
   * An explicit status filter (an Overview drilldown, a chosen status set) shows the matching leaves
   * only, with the ancestors a match needs marked `contextOnly`. The default Open/Recent triage keeps
   * a matching group whole, so a release still shows its completed history under its open work.
   */
  leafOnly?: boolean
}

/**
 * Applies the Triage result to a release hierarchy. `visibleTaskIds` is already filtered and sorted
 * by taskQuery. By default a root group remains visible, whole, when any member matches, and groups
 * follow their first matching member's triage position. With `leafOnly` only matching members are
 * kept plus their ancestors as context, ordered just before the first match they explain, and a
 * group with no match disappears (task 6fc6d62c, D3: a status drilldown shows matching leaves,
 * never every descendant of a matching ancestor).
 */
export function applyReleaseTriage(
  tasks: HierarchyTask[],
  visibleTaskIds: readonly string[],
  options: ReleaseTriageOptions = {}
): HierarchyTask[] {
  const visibleOrder = new Map<string, number>(visibleTaskIds.map((id, index) => [id, index]))
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const groups = new Map<string, HierarchyTask[]>()
  for (const task of tasks) {
    if (options.leafOnly && !visibleOrder.has(task.id)) continue
    const rootId = rootIdOf(tasks, task.id) ?? task.id
    const group = groups.get(rootId) || []
    group.push(task)
    groups.set(rootId, group)
  }

  if (options.leafOnly) {
    for (const [rootId, members] of groups) {
      const present = new Set(members.map((task) => task.id))
      const context: HierarchyTask[] = []
      for (const member of [...members]) {
        const memberOrder = visibleOrder.get(member.id) ?? Number.POSITIVE_INFINITY
        let cursor = byId.get(parentIdOf(member) ?? '')
        let hops = 0
        while (cursor && hops < 64) {
          if (!present.has(cursor.id)) {
            present.add(cursor.id)
            context.push({ ...cursor, contextOnly: true })
          }
          // A context ancestor sits just before the first match it explains, not at the end.
          const placed = visibleOrder.get(cursor.id)
          if (placed === undefined || placed > memberOrder - 0.5) visibleOrder.set(cursor.id, memberOrder - 0.5)
          if (cursor.id === rootId) break
          cursor = byId.get(parentIdOf(cursor) ?? '')
          hops++
        }
      }
      const root = byId.get(rootId)
      if (root && !present.has(rootId)) context.push({ ...root, contextOnly: true })
      members.push(...context)
    }
  }

  return [...groups.entries()]
    .map(([rootId, members]) => ({
      // Keep the summary/root first when the hierarchy renders, but let the active task-query
      // ordering decide the order of its descendants.  Keeping the source order here made an
      // expanded release begin with old completed children even while the shared Triage control
      // truthfully said "Open" (or "Recent").
      members: [...members].sort((left, right) => {
        if (left.id === rootId) return -1
        if (right.id === rootId) return 1
        return (visibleOrder.get(left.id) ?? Number.POSITIVE_INFINITY)
          - (visibleOrder.get(right.id) ?? Number.POSITIVE_INFINITY)
      }),
      order: Math.min(...members.map((task) => visibleOrder.get(task.id) ?? Number.POSITIVE_INFINITY)),
      fallback: tasks.findIndex((task) => task.id === rootId)
    }))
    .filter((group) => Number.isFinite(group.order))
    .sort((left, right) => left.order - right.order || left.fallback - right.fallback)
    .flatMap((group) => group.members)
}

/**
 * The releases request the board must make. Cancelled releases are always fetched: the rail's
 * "Show cancelled" toggle has nothing to reveal without them, and /api/releases/reorder rejects an
 * order that omits any release of the workspace (findings f6e8b59e and 8c8d20c4).
 */
export function releasesRequestUrl(workspaceId: string): string {
  return `/api/releases?workspaceId=${encodeURIComponent(workspaceId)}&includeCancelled=true`
}

export function isTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status)
}

/** Reordering always sends the complete ranked workspace order, including hidden cancelled releases. */
export function reorderedIds(all: ReleaseSummary[], releaseId: string, direction: -1 | 1): string[] {
  const ids = [...all].sort((a, b) => a.rank - b.rank).map(release => release.id)
  const from = ids.indexOf(releaseId), to = from + direction
  if (from === -1 || to < 0 || to >= ids.length) return ids
  const next = [...ids]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}
