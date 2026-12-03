// Fix coverage for task d733fe65: Work task browsing must use the full available width, task
// detail must be a stable, deep-linkable route rather than a permanent half-page inspector, and
// list rows must not overlap at constrained widths. These are source-pattern assertions, matching
// this repo's existing convention for frontend regressions (tests/web-keyboard-a11y.test.ts,
// tests/tasks-tab-direct-list.test.ts) since there is no render harness for these components.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

function src(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
}

test('App: a route-only navigation (same tab, different sub-route) is not swallowed by the popstate handler', () => {
  const app = src('web/src/App.tsx')
  // Red regression: activeRoute must be tracked as state and updated on both navigate() and
  // popstate. Deriving it inline from window.location.hash inside render is not enough, because
  // setActiveTab bails out of a re-render when the tab id is unchanged (e.g. back/forward between
  // two different #tasks/<id> routes never re-renders without a dedicated state update).
  assert.match(app, /const \[activeRoute, setActiveRoute\] = useState<string>\(routeFromHash\)/)
  // Store the shared resolver's canonical destination; both state setters must still run
  // together, including route-only changes within the same tab.
  assert.match(app, /const \{ url, canonicalTab: resolvedTab \} = resolveDestinationLocation\(/)
  assert.match(app, /setActiveTab\(resolvedTab\)\s*\n\s*setActiveRoute\(routeFromHash\(\)\)/)
  const popstateHandlerMatch = app.match(/window\.addEventListener\('popstate', handler\)/g)
  assert.ok(popstateHandlerMatch && popstateHandlerMatch.length >= 1)
  // The handler normalizes a legacy or invalid hash first -- it can arrive at any point in the
  // session, not only at load -- and then updates both pieces of state.
  assert.match(app, /const handler = \(\) => \{\s*\n\s*normalizeInvalidHash\(\)\s*\n\s*setActiveTab\(tabFromHash\(\)\)\s*\n\s*setActiveRoute\(routeFromHash\(\)\)/)
})

test('App: TasksTab receives the hash route and the shared navigate function, like AdminTab', () => {
  const app = src('web/src/App.tsx')
  const tasks = app.match(/<TasksTab\b[^>]+\/>/)?.[0] || ''
  assert.match(tasks, /namespace=\{namespace\}/)
  assert.match(tasks, /route=\{activeRoute === 'releases' \? '' : activeRoute\}/)
  assert.match(tasks, /onNavigate=\{navigate\}/)
  assert.match(tasks, /workspaceIds=\{scopeWorkspaceId \? undefined : groupMemberIds\}/)
  assert.match(tasks, /viewSwitchManaged/)
})

test('TasksTab: task selection navigates through the hash route, not a ?taskId= query parameter', () => {
  const tasksTab = src('web/src/TasksTab.tsx')
  assert.doesNotMatch(tasksTab, /readTaskIdFromUrl|writeTaskIdToUrl/, 'the old query-parameter based selection helpers must be fully removed')
  assert.doesNotMatch(tasksTab, /params\.(?:get|set)\('taskId'\)/, 'selection must not read/write a ?taskId= query parameter')
  assert.match(tasksTab, /onNavigate\?\.\('tasks', id \? `tasks\/\$\{encodeURIComponent\(id\)\}` : 'tasks'\)/)
  assert.match(tasksTab, /function taskIdFromRoute\(/)
})

test('TasksTab: browse mode renders the task list at full width, with no permanent split alongside a detail panel', () => {
  const tasksTab = src('web/src/TasksTab.tsx')
  const styles = src('web/src/styles.css')
  assert.doesNotMatch(tasksTab, /tasks-tab-split/, 'the permanent 50/50 grid must be gone')
  assert.doesNotMatch(styles, /\.tasks-tab-split/, 'its CSS rule must be gone too')
  assert.match(tasksTab, /tasks-tab-list-panel-full/)
  assert.match(tasksTab, /isDetailRoute \? \(/, 'list and detail must be mutually exclusive views, not simultaneous panels')
})

test('TasksTab: detail view has a breadcrumb back-link and a copy-link action, and moves focus on navigation', () => {
  const tasksTab = src('web/src/TasksTab.tsx')
  assert.match(tasksTab, /tasks-tab-breadcrumb/)
  assert.match(tasksTab, /onClick=\{backToList\}/)
  assert.match(tasksTab, /copyDetailLink/)
  assert.match(tasksTab, /detailHeadingRef\.current\?\.focus\(\)/)
})

test('TasksTab: a task excluded by active filters is not hidden as a stale split selection; the detail route offers a way back to the list or to clear filters', () => {
  const tasksTab = src('web/src/TasksTab.tsx')
  assert.match(tasksTab, /selectionIsOutOfView\(visibleTasks, routeTaskId\)/)
  assert.match(tasksTab, /This task does not match your current list filters\./)
  assert.match(tasksTab, /onClick=\{\(\) => applyTriageState\(clearAllTaskFilters\(triageState\)\)\}/)
  assert.match(tasksTab, /Back to filtered list/)
})

test('TasksTab: a route fetches its addressed task directly across lists instead of waiting on the current graph', () => {
  const tasksTab = src('web/src/TasksTab.tsx')
  assert.match(tasksTab, /\/api\/tasks\/get\?taskId=\$\{encodeURIComponent\(routeTaskId\)\}/)
  assert.match(tasksTab, /setSelectedListId\(data\.task\.listId\)/)
  assert.match(tasksTab, /status: 'not_found'/)
  assert.match(tasksTab, /status: 'error'/)
  assert.match(tasksTab, /setRouteRetryNonce/)
})

test('Task row layout: every trailing grid column is minmax(0, ...), not bare auto, so a long label truncates instead of overlapping', () => {
  const styles = src('web/src/styles.css')
  const selectRule = styles.match(/\.task-row-select \{[^}]*\}/)?.[0] || ''
  assert.match(selectRule, /grid-template-columns:\s*36px 72px minmax\(120px, 1fr\)(?: minmax\(0, [^)]*\)){3,4}/)
  assert.doesNotMatch(selectRule, /\bauto auto\b/, 'unbounded auto tracks let unexpectedly long content overlap neighboring columns')
})

test('Task row layout: owner, age, and status badge text truncates with an accessible full-value title, and markers/age hide before owner at the next tier', () => {
  const styles = src('web/src/styles.css')
  const taskRowTsx = src('web/src/tasks/TaskRow.tsx')

  for (const rule of ['.task-row-owner', '.task-row-age']) {
    const match = styles.match(new RegExp(`${rule.replace('.', '\\.')},?\\s*\\n?[^{]*\\{[^}]*\\}`))
    assert.ok(match, `${rule} rule must exist`)
    assert.match(match![0], /overflow: hidden/)
    assert.match(match![0], /text-overflow: ellipsis/)
  }
  // The full value must still reach the accessible tree / hover affordance, not just be visually cut off.
  assert.match(taskRowTsx, /className="task-row-owner muted" title=\{assignee\.id \?\? assignee\.label\}/)

  const collapseTier = styles.match(/@media \(max-width: 900px\) \{[^]*?\n\}/)?.[0] || ''
  assert.match(collapseTier, /\.task-row-age,\s*\n\s*\.task-row-markers \{\s*\n\s*display: none;/)
  assert.doesNotMatch(collapseTier, /\.task-row-owner\s*[,{]/, 'owner survives the first collapse tier; only age/markers drop')
})
