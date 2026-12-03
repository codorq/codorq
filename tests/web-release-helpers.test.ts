import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyReleaseFilter,
  applyReleaseTriage,
  buildHierarchyRows,
  calculateLeafProgress,
  describeMoveSelection,
  evaluateReleaseDispatchPolicy,
  parseReleaseFilter,
  releasesRequestUrl,
  resolveMembershipRoot,
  selectableRootIds,
  serializeReleaseFilter,
  validateMoveSelection,
  type HierarchyTask,
  type ReleaseSummary
} from '../web/src/tasks/releaseHelpers.js'

// Tier 1 of docs/plans/RELEASE_UI_ACCEPTANCE_SCENARIOS.md §2.2: the calculations the UI is not
// allowed to get wrong, tested without a DOM. The invariants under test are §1.2 items 1, 3 and 5.

const release = (id: string, over: Partial<ReleaseSummary> = {}): ReleaseSummary => ({
  id,
  name: id,
  rank: 1,
  state: 'planned',
  revision: 1,
  ...over
})

const task = (id: string, over: Partial<HierarchyTask> = {}): HierarchyTask => ({
  id,
  title: id,
  status: 'ready',
  ...over
})

test('leaf progress counts executable leaves once and ignores containers', () => {
  const progress = calculateLeafProgress([
    task('s1', { isSummaryTask: true, status: 'in_progress' }),
    task('t1', { summaryTaskId: 's1', status: 'done' }),
    task('t2', { summaryTaskId: 's1', status: 'ready' })
  ])
  assert.equal(progress.total, 2)
  assert.equal(progress.done, 1)
  assert.equal(progress.percentage, 50)
})

test('leaf progress excludes cancelled leaves from the denominator and survives an empty release', () => {
  const progress = calculateLeafProgress([
    task('s1', { isSummaryTask: true }),
    task('t1', { summaryTaskId: 's1', status: 'done' }),
    task('t2', { summaryTaskId: 's1', status: 'cancelled' })
  ])
  assert.equal(progress.total, 1)
  assert.equal(progress.done, 1)
  assert.equal(progress.percentage, 100)

  const empty = calculateLeafProgress([])
  assert.deepEqual(empty, { total: 0, done: 0, percentage: 0 })
})

test('a nested summary is a container, not a leaf, at any depth', () => {
  // Invariant 5: a summary with children must never be counted, however deep it sits.
  const progress = calculateLeafProgress([
    task('top', { isSummaryTask: true }),
    task('mid', { parentSummaryTaskId: 'top', isSummaryTask: true }),
    task('leaf', { summaryTaskId: 'mid', status: 'done' })
  ])
  assert.equal(progress.total, 1)
  assert.equal(progress.done, 1)
})

test('membership root walks transitively and only the top is a root', () => {
  const tasks = [
    task('top', { isSummaryTask: true }),
    task('mid', { parentSummaryTaskId: 'top', isSummaryTask: true }),
    task('leaf', { summaryTaskId: 'mid' })
  ]
  assert.deepEqual(resolveMembershipRoot(tasks, 'leaf'), { rootId: 'top', depth: 2 })
  assert.deepEqual(resolveMembershipRoot(tasks, 'mid'), { rootId: 'top', depth: 1 })
  assert.deepEqual(resolveMembershipRoot(tasks, 'top'), { rootId: 'top', depth: 0 })
})

test('an unresolvable chain is reported, never silently treated as its own root', () => {
  const cycle = [task('a', { summaryTaskId: 'b' }), task('b', { summaryTaskId: 'a' })]
  assert.deepEqual(resolveMembershipRoot(cycle, 'a'), { unresolvable: 'cycle' })

  // A parent that is not in the list is the "unparented or unresolved" case the portfolio view
  // already tolerates: the task stands alone rather than disappearing.
  const orphan = [task('t', { summaryTaskId: 'missing' })]
  assert.deepEqual(resolveMembershipRoot(orphan, 't'), { rootId: 't', depth: 0 })
})

test('hierarchy rows indent one level only and caption deeper chains with their parent', () => {
  const rows = buildHierarchyRows([
    task('top', { isSummaryTask: true, title: 'Core Engine' }),
    task('child', { summaryTaskId: 'top', title: 'Storage adapter' }),
    task('mid', { parentSummaryTaskId: 'top', isSummaryTask: true, title: 'DB Engine' }),
    task('deep', { summaryTaskId: 'mid', title: 'Migrations' }),
    task('solo', { title: 'Fix typo' })
  ])
  const byId = new Map(rows.map((row) => [row.task.id, row]))

  assert.equal(byId.get('top')?.depth, 0)
  assert.equal(byId.get('top')?.isRoot, true)
  assert.equal(byId.get('child')?.depth, 1)
  assert.equal(byId.get('child')?.viaTitle, undefined)
  // Invariant 3: no third indentation level; the chain is shown as a caption instead.
  assert.equal(byId.get('deep')?.depth, 1)
  assert.equal(byId.get('deep')?.viaTitle, 'DB Engine')
  assert.equal(byId.get('deep')?.isRoot, false)
  assert.equal(byId.get('solo')?.isRoot, true)
  assert.equal(byId.get('solo')?.depth, 0)
})

test('hierarchy rows keep every descendant adjacent to its own root', () => {
  // The property that matters is grouping, not a particular inter-group order: a descendant must
  // never be separated from its root by an unrelated row, whatever order the caller sorted by.
  const rows = buildHierarchyRows([
    task('solo'),
    task('child', { summaryTaskId: 'top' }),
    task('top', { isSummaryTask: true }),
    task('child2', { summaryTaskId: 'top' })
  ])
  const ids = rows.map((row) => row.task.id)
  assert.equal(ids.length, 4)
  assert.equal(ids.indexOf('child'), ids.indexOf('top') + 1)
  assert.equal(ids.indexOf('child2'), ids.indexOf('top') + 2)
  assert.ok(ids.indexOf('solo') < ids.indexOf('top') || ids.indexOf('solo') > ids.indexOf('child2'))
  // Groups follow the position of their root in the incoming order, which keeps the board stable
  // across refreshes: solo is first in the input, so its group is first here.
  assert.equal(ids[0], 'solo')
})

test('only roots are selectable and a descendant selection resolves to its root', () => {
  const tasks = [
    task('top', { isSummaryTask: true }),
    task('child', { summaryTaskId: 'top' }),
    task('solo')
  ]
  assert.deepEqual(selectableRootIds(tasks), ['top', 'solo'])
  // Invariant 1: selecting a descendant can never produce a non-root move.
  assert.deepEqual(validateMoveSelection(tasks, ['child']), {
    ok: false,
    reason: 'CHILD_RELEASE_DIVERGENCE',
    offending: [{ taskId: 'child', rootId: 'top' }]
  })
  assert.deepEqual(validateMoveSelection(tasks, ['top', 'solo']), { ok: true, rootIds: ['top', 'solo'] })
})

test('a move out of a released release is refused in both directions', () => {
  const tasks = [task('t', { releaseId: 'r-done' })]
  const releases = [release('r-done', { state: 'released' }), release('r-next', { state: 'planned' })]

  assert.deepEqual(validateMoveSelection(tasks, ['t'], { releases, targetReleaseId: 'r-next' }), {
    ok: false,
    reason: 'RELEASE_SCOPE_LOCKED',
    offending: [{ taskId: 't', rootId: 't' }]
  })
  assert.deepEqual(
    validateMoveSelection([task('t')], ['t'], { releases, targetReleaseId: 'r-done' }),
    { ok: false, reason: 'RELEASE_SCOPE_LOCKED', offending: [] }
  )
  // A cancelled release is a legitimate parking target, unlike a released one.
  assert.equal(
    validateMoveSelection([task('t')], ['t'], {
      releases: [release('r-x', { state: 'cancelled' })],
      targetReleaseId: 'r-x'
    }).ok,
    true
  )
})

test('the move confirmation counts summaries, tasks and active work honestly', () => {
  const tasks = [
    task('top', { isSummaryTask: true }),
    task('child', { summaryTaskId: 'top', status: 'in_progress' }),
    task('solo')
  ]
  const described = describeMoveSelection(tasks, ['top', 'solo'])
  assert.equal(described.summaries, 1)
  assert.equal(described.tasks, 2, 'the summary itself is not counted as a task')
  assert.deepEqual(described.activeWorkTaskIds, ['child'])
  assert.equal(describeMoveSelection(tasks, ['solo']).activeWorkTaskIds.length, 0)
})

test('the release filter round-trips through the URL and rejects unknown ids', () => {
  assert.equal(serializeReleaseFilter({ kind: 'all' }), null)
  assert.equal(serializeReleaseFilter({ kind: 'backlog' }), 'backlog')
  assert.equal(serializeReleaseFilter({ kind: 'release', releaseId: 'r1' }), 'r1')

  const releases = [release('r1')]
  assert.deepEqual(parseReleaseFilter(null, releases), { kind: 'all' })
  assert.deepEqual(parseReleaseFilter('backlog', releases), { kind: 'backlog' })
  assert.deepEqual(parseReleaseFilter('r1', releases), { kind: 'release', releaseId: 'r1' })
  // A release that no longer exists must not empty the board silently.
  assert.deepEqual(parseReleaseFilter('gone', releases), { kind: 'all' })
})

test('the backlog filter means null membership, not a release named Backlog', () => {
  const tasks = [task('a'), task('b', { releaseId: 'r1' })]
  assert.deepEqual(applyReleaseFilter(tasks, { kind: 'all' }).map((t) => t.id), ['a', 'b'])
  assert.deepEqual(applyReleaseFilter(tasks, { kind: 'backlog' }).map((t) => t.id), ['a'])
  assert.deepEqual(applyReleaseFilter(tasks, { kind: 'release', releaseId: 'r1' }).map((t) => t.id), ['b'])
})

test('filtering by release keeps a descendant visible with its root', () => {
  // The child inherits membership; hiding it because its own row lacks releaseId would make a
  // filtered release look emptier than it is.
  const tasks = [
    task('top', { isSummaryTask: true, releaseId: 'r1' }),
    task('child', { summaryTaskId: 'top' })
  ]
  assert.deepEqual(
    applyReleaseFilter(tasks, { kind: 'release', releaseId: 'r1' }).map((t) => t.id),
    ['top', 'child']
  )
  assert.deepEqual(applyReleaseFilter(tasks, { kind: 'backlog' }).map((t) => t.id), [])
})

test('release triage keeps matching root groups intact and orders them by the triage result', () => {
  const tasks = [
    task('done-root', { isSummaryTask: true, status: 'done' }),
    task('done-child', { summaryTaskId: 'done-root', status: 'done' }),
    task('open-root', { isSummaryTask: true, status: 'ready' }),
    task('open-child', { summaryTaskId: 'open-root', status: 'done' }),
    task('other-root', { status: 'ready' })
  ]
  assert.deepEqual(
    applyReleaseTriage(tasks, ['other-root', 'open-root']).map((entry) => entry.id),
    ['other-root', 'open-root', 'open-child'],
    'Open work does not leave a completed child behind or show an unrelated completed group first'
  )
})

test('release triage keeps hierarchy context while putting matching children before completed history', () => {
  const tasks = [
    task('ship', { isSummaryTask: true, status: 'draft' }),
    task('done-one', { summaryTaskId: 'ship', status: 'done' }),
    task('done-two', { summaryTaskId: 'ship', status: 'done' }),
    task('open-now', { summaryTaskId: 'ship', status: 'ready' }),
    task('done-three', { summaryTaskId: 'ship', status: 'done' })
  ]
  assert.deepEqual(
    applyReleaseTriage(tasks, ['open-now']).map((entry) => entry.id),
    ['ship', 'open-now', 'done-one', 'done-two', 'done-three'],
    'the root remains the contextual header, then the first actionable child follows it'
  )
})

test('the releases request always asks for cancelled releases too', () => {
  // Finding f6e8b59e: without this the rail's Show cancelled toggle has nothing to reveal, and the
  // reorder API refuses an order that omits any release of the workspace.
  const url = releasesRequestUrl('ws-1')
  assert.match(url, /^\/api\/releases\?workspaceId=ws-1&includeCancelled=true$/)
  assert.match(releasesRequestUrl('ws/with space'), /workspaceId=ws%2Fwith%20space/)
})

test('evaluateReleaseDispatchPolicy enforces the 3x3 execution matrix', () => {
  // planning_only: all denied
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'planning_only', taskReleaseExecution: 'inherit' }).eligible, false)
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'planning_only', taskReleaseExecution: 'allow_early' }).eligible, false)
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'planning_only', taskReleaseExecution: 'hold' }).eligible, false)

  // selective: allow_early allowed, inherit & hold denied
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'selective', taskReleaseExecution: 'inherit' }).eligible, false)
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'selective', taskReleaseExecution: 'allow_early' }).eligible, true)
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'selective', taskReleaseExecution: 'hold' }).eligible, false)

  // open: inherit & allow_early allowed, hold denied
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'open', taskReleaseExecution: 'inherit' }).eligible, true)
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'open', taskReleaseExecution: 'allow_early' }).eligible, true)
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'open', taskReleaseExecution: 'hold' }).eligible, false)
})
