// React is imported explicitly because these components are mounted in node:test through tsx, which
// resolves the root tsconfig (classic JSX runtime); web/tsconfig.json's automatic runtime applies to
// the Vite build only. Without it the mounted tests fail with "React is not defined".
import * as React from 'react'
import { useEffect } from 'react'
import {
  buildHierarchyRows,
  type HierarchyRow,
  calculateLeafProgress,
  type HierarchyTask,
  type ReleaseSummary
} from './releaseHelpers'
import { BoundedListFooter, useBoundedList } from '../shared/boundedList'
import { formatTaskStatus } from '../shared/status'

// A page is counted in top-level groups, so a summary is never split from its children.
export const RELEASE_ROOT_PAGE_SIZE = 15
export const RELEASE_CHILD_PAGE_SIZE = 5
// The first screen spends one row budget across the whole tree (task fdf8f1c2): summaries in order,
// each with up to a page of its children, until the budget is used. Show more then adds full pages.
export const RELEASE_ROW_BUDGET = 8

export function initialReleaseAllocation(rootIds: string[], groups: Map<string, HierarchyRow[]>): {
  roots: number
  children: Map<string, number>
} {
  const children = new Map<string, number>()
  let budget = RELEASE_ROW_BUDGET
  let roots = 0
  for (const rootId of rootIds) {
    if (budget <= 0) break
    const rows = groups.get(rootId) || []
    const hasHead = Boolean(rows[0]?.isRoot)
    if (hasHead) budget -= 1
    const shown = Math.max(0, Math.min(rows.length - (hasHead ? 1 : 0), RELEASE_CHILD_PAGE_SIZE, budget))
    children.set(rootId, shown)
    budget -= shown
    roots += 1
  }
  return { roots: Math.max(1, roots), children }
}

type Props = {
  tasks: HierarchyTask[]
  releases: ReleaseSummary[]
  selectedRootIds: string[]
  onToggleRoot: (rootId: string) => void
  collapsedRootIds: string[]
  onToggleCollapsed: (rootId: string) => void
  emptyMessage?: string
  selectedTaskId?: string
  /** Names the result set (workspace, release filter, triage); a new one starts at the first page. */
  listIdentity: string
  /** The row that opened a task's detail view, revealed and focused again when the operator comes back. */
  returnTaskId?: string
  onSelectTask?: (taskId: string) => void
}

function releaseLabel(releases: ReleaseSummary[], releaseId: string | null | undefined): string {
  if (!releaseId) return 'Backlog'
  const release = releases.find((candidate) => candidate.id === releaseId)
  return release ? (release.version ? `${release.name} (${release.version})` : release.name) : 'Unknown release'
}

function childRowId(taskId: string): string {
  return `release-child-${taskId}`
}

// Mirrors validateMoveSelection's own lockedSources check (releaseHelpers.ts): a root whose
// release is already released is frozen server-side (RELEASE_SCOPE_LOCKED), so a selection
// control that looks enabled for it is misleading regardless of what the operator clicks.
function isMovableRoot(releases: ReleaseSummary[], task: HierarchyTask): boolean {
  if (!task.releaseId) return true
  const release = releases.find((candidate) => candidate.id === task.releaseId)
  return release?.state !== 'released'
}

/**
 * The bounded hierarchy: roots carry the checkbox and the expander, descendants are indented exactly
 * one level and are never independently selectable, because membership belongs to the whole subtree
 * (RELEASE_PLANNING_V1 §4.2). Anything below the first level keeps a "via <parent>" caption so a
 * legacy chain stays readable without a third indent.
 */
/** A root checkbox moves the summary with every descendant; it is not a select-all control. */
export function moveSelectionLabel(title: string, descendants: number): string {
  return descendants > 0
    ? `Select ${title} and its ${descendants} descendant task${descendants === 1 ? '' : 's'} to move between releases`
    : `Select ${title} to move between releases`
}

export function ReleaseHierarchyList({
  tasks,
  releases,
  selectedRootIds,
  onToggleRoot,
  collapsedRootIds,
  onToggleCollapsed,
  emptyMessage,
  selectedTaskId,
  listIdentity,
  returnTaskId,
  onSelectTask
}: Props) {
  const rows = buildHierarchyRows(tasks)
  const selected = new Set(selectedRootIds)
  const collapsed = new Set(collapsedRootIds)
  const childCount = new Map<string, number>()
  for (const row of rows) {
    // Context ancestors are shown for orientation only; they never count as matching children.
    if (!row.isRoot && !row.task.contextOnly) {
      childCount.set(row.rootId, (childCount.get(row.rootId) || 0) + 1)
    }
  }

  const rootIds = [...new Set(rows.map((row) => row.rootId))]
  const groups = new Map<string, HierarchyRow[]>()
  for (const row of rows) groups.set(row.rootId, [...(groups.get(row.rootId) || []), row])
  const rootTasks = new Map(rows.filter((row) => row.isRoot).map((row) => [row.task.id, row.task]))
  const anchorTaskId = selectedTaskId || returnTaskId
  const anchorRootId = anchorTaskId ? rows.find((row) => row.task.id === anchorTaskId)?.rootId : undefined
  const allocation = initialReleaseAllocation(rootIds, groups)
  const list = useBoundedList(listIdentity, rootIds.length, RELEASE_ROOT_PAGE_SIZE, {
    initial: allocation.roots,
    mustInclude: anchorRootId ? rootIds.indexOf(anchorRootId) : -1
  })

  useEffect(() => {
    if (!returnTaskId) return
    list.containerRef.current?.querySelector<HTMLElement>(`[data-task-id="${returnTaskId}"] .release-hierarchy-title`)?.focus()
  }, [returnTaskId, list.containerRef])
  // A summary root's rollup over its own executable leaves (task d8c29be5).
  const rollupOf = (rootId: string) => calculateLeafProgress(
    rows.filter((row) => row.rootId === rootId && !row.task.contextOnly).map((row) => row.task)
  )

  if (rows.length === 0) {
    return <p className="muted release-list-empty">{emptyMessage || 'No tasks match this filter.'}</p>
  }

  const renderRow = (row: HierarchyRow, renderedChildIds: string[], boundedProps?: { 'data-bounded-index': string }) => {
    const children = childCount.get(row.task.id) || 0
    const isCollapsed = collapsed.has(row.task.id)
    // A collapsed descendant stays in the DOM, natively `hidden`, instead of being unmounted:
    // the expander's aria-controls names these rows by id, and an IDREF list that resolves to
    // nothing while collapsed is itself an invalid disclosure relationship (review finding
    // c3d43d56). `hidden` removes the row from the accessibility tree and layout exactly like
    // unmounting did, while keeping the id a valid, resolvable target in both states.
    const isHiddenDescendant = !row.isRoot && collapsed.has(row.rootId)
    const rootTask = rootTasks.get(row.rootId)
    const rootTitle = rootTask?.title || row.rootId
    const parentId = row.task.parentSummaryTaskId || row.task.summaryTaskId || row.task.parentTaskId
    const missingParent = row.isRoot && parentId && parentId !== row.task.id
    const differentStoredRelease = !row.isRoot && row.task.releaseId && row.task.releaseId !== rootTask?.releaseId
    const membershipTitle = row.isRoot
      ? missingParent ? `Parent task ${parentId} is outside this view; showing this task's stored release` : undefined
      : `Release membership is inherited from the summary task ${rootTitle}`
    const taskTitle = membershipTitle ? `${row.task.title} — ${membershipTitle}` : row.task.title

    const isSelected = Boolean(selectedTaskId) && row.task.id === selectedTaskId

    const movable = row.isRoot && isMovableRoot(releases, row.task)

    return (
      <li
        key={row.task.id}
        id={row.isRoot ? undefined : childRowId(row.task.id)}
        hidden={isHiddenDescendant}
        className={`release-hierarchy-row depth-${row.depth}${isSelected ? ' release-hierarchy-row-selected' : ''}${row.task.contextOnly ? ' release-hierarchy-row-context' : ''}`}
        data-task-id={row.task.id}
        data-root-id={row.rootId}
        data-context-only={row.task.contextOnly ? 'true' : undefined}
        {...boundedProps}
      >
        {movable ? (
          <input
            type="checkbox"
            className="release-hierarchy-checkbox"
            checked={selected.has(row.task.id)}
            onChange={() => onToggleRoot(row.task.id)}
            title={moveSelectionLabel(row.task.title, children)}
            aria-label={moveSelectionLabel(row.task.title, children)}
          />
        ) : null}
        {row.isRoot && children > 0 ? (
          <button
            type="button"
            className="release-hierarchy-expander"
            aria-expanded={!isCollapsed}
            // Only rendered rows: children past the group's page are not in the DOM yet.
            aria-controls={renderedChildIds.join(' ')}
            onClick={() => onToggleCollapsed(row.task.id)}
          >
            {isCollapsed ? '▸' : '▾'}
            <span className="visually-hidden">
              {isCollapsed ? `Expand ${row.task.title}` : `Collapse ${row.task.title}`}
            </span>
          </button>
        ) : (
          <span className="release-hierarchy-expander-spacer" aria-hidden="true" />
        )}
        {onSelectTask ? (
          <button
            type="button"
            className="release-hierarchy-title"
            title={taskTitle}
            aria-current={isSelected ? 'true' : undefined}
            onClick={() => onSelectTask(row.task.id)}
          >
            {row.task.title}
          </button>
        ) : (
          <span className="release-hierarchy-title" title={taskTitle}>{row.task.title}</span>
        )}
        <span className={`status-badge status-${row.task.status}`}>{formatTaskStatus(row.task.status)}</span>
        {row.task.contextOnly ? (
          <span className="muted release-hierarchy-context" title="Shown for orientation; it does not match the active filter">context</span>
        ) : null}
        {row.viaTitle ? <span className="muted release-hierarchy-via" title={`Parent task: ${row.viaTitle}`}>via {row.viaTitle}</span> : null}
        {row.isRoot ? (
          <span className="muted release-hierarchy-membership" title={membershipTitle}>
            {releaseLabel(releases, row.task.releaseId)}
            {missingParent ? ` · parent ${parentId}` : children > 0 ? ' · descendants inherit' : ''}
          </span>
        ) : differentStoredRelease ? (
          <span className="muted release-hierarchy-membership" title={membershipTitle}>
            Stored: {releaseLabel(releases, row.task.releaseId)} · uses {releaseLabel(releases, rootTask?.releaseId)}
          </span>
        ) : null}
        {row.isRoot && children > 0 ? (
          <span className="muted release-hierarchy-children">
            {children} child{children === 1 ? '' : 'ren'} · {rollupOf(row.task.id).done}/{rollupOf(row.task.id).total} done
          </span>
        ) : null}
      </li>
    )
  }

  return (
    <>
      <ul ref={list.containerRef as React.RefObject<HTMLUListElement>} className="release-hierarchy" aria-label="Tasks by release membership">
        {rootIds.slice(0, list.visible).map((rootId, index) => (
          <ReleaseGroup
            key={rootId}
            rootId={rootId}
            rows={groups.get(rootId) || []}
            collapsed={collapsed.has(rootId)}
            anchorTaskId={anchorTaskId}
            initialChildren={allocation.children.get(rootId) ?? RELEASE_CHILD_PAGE_SIZE}
            listIdentity={listIdentity}
            container={list.containerRef}
            groupProps={list.itemProps(index)}
            renderRow={renderRow}
          />
        ))}
      </ul>
      <BoundedListFooter list={list} noun="top-level tasks" />
    </>
  )
}

/**
 * One top-level task and its descendants. A summary with many children shows its first page of them
 * and a Show more row of its own, so one large summary cannot make the whole page long.
 */
function ReleaseGroup({ rootId, rows, collapsed, anchorTaskId, initialChildren, listIdentity, container, groupProps, renderRow }: {
  rootId: string
  initialChildren: number
  listIdentity: string
  rows: HierarchyRow[]
  collapsed: boolean
  anchorTaskId?: string
  container: React.RefObject<HTMLElement | null>
  groupProps: { 'data-bounded-index': string }
  renderRow: (row: HierarchyRow, renderedChildIds: string[], boundedProps?: { 'data-bounded-index': string }) => React.ReactNode
}) {
  const head = rows[0]?.isRoot ? rows[0] : undefined
  const children = head ? rows.slice(1) : rows
  const anchorIndex = anchorTaskId ? children.findIndex((row) => row.task.id === anchorTaskId) : -1
  const list = useBoundedList(`${listIdentity}|${rootId}`, children.length, RELEASE_CHILD_PAGE_SIZE, {
    initial: initialChildren,
    mustInclude: anchorIndex,
    scope: `${rootId}:`,
    container
  })
  const shown = children.slice(0, list.visible)
  const renderedChildIds = shown.filter((row) => !row.task.contextOnly).map((row) => childRowId(row.task.id))
  return (
    <>
      {head && renderRow(head, renderedChildIds, groupProps)}
      {shown.map((row, index) => renderRow(row, renderedChildIds, !head && index === 0 ? groupProps : list.itemProps(index)))}
      {(list.visible < list.total || list.total > list.pageSize) && (
        <li className="release-hierarchy-more depth-1" hidden={collapsed}>
          <BoundedListFooter list={list} noun="subtasks" />
        </li>
      )}
    </>
  )
}
