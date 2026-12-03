import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import type { TaskNode } from '../web/src/types.js'
import { projectFlowKpis, projectTaskSnapshot } from '../src/core/task-metrics.js'
import { projectExecutionBands, projectReleaseKpis } from '../web/src/cockpit/essentials.js'
import { releaseScopeTaskIds } from '../web/src/workspaces/releaseScope.js'

// Task 07705243: one definition per count. Every task count on Directory, Overview tiles, Progress and
// the Stalled/Executing bands is over non-cancelled executable leaves, found over the whole graph and
// then restricted to the scope, so the same scope yields the same numbers on every surface.

const NOW = Date.parse('2026-10-10T12:00:00.000Z')
const WINDOW = 90_000
const ago = (ms: number) => new Date(NOW - ms).toISOString()

function task(id: string, overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id, listId: 'work::workspace-ws-a', title: `Task ${id}`, status: 'ready', priority: 2, complexity: 2, tags: [],
    createdAt: ago(86_400_000), updatedAt: ago(60_000), dependsOn: [], blockedBy: [], isReady: true,
    ...overrides
  }
}
const child = (id: string, parent: string, overrides: Partial<TaskNode> = {}) =>
  task(id, { ...overrides, metadata: { parentTaskId: parent, ...(overrides.metadata || {}) } })
const stalledClaim = (id: string, parent: string) => child(id, parent, {
  status: 'in_progress',
  metadata: { parentTaskId: parent, assignedAgentId: `agent-${id}`, execution: { inProgressSince: ago(7_200_000), firstWorkEvidenceAt: ago(7_100_000), lastActivityAt: ago(3_600_000) } }
})

// Release r1 (0.5): a summary with three leaves, a cancelled leaf, and a container whose only child
// belongs to r2. r2 (1.0): that moved child and its own blocked leaf. Backlog: one blocked leaf.
const fixture: TaskNode[] = [
  task('summary-05', { status: 'in_progress', releaseId: 'r1', metadata: { isSummaryTask: true } }),
  child('blocked-05', 'summary-05', { status: 'blocked' }),
  stalledClaim('claim-05', 'summary-05'),
  child('review-05', 'summary-05', { status: 'ready_for_review' }),
  child('cancelled-05', 'summary-05', { status: 'cancelled' }),
  task('box-05', { status: 'blocked', releaseId: 'r1' }),
  // Linked to the box only through the graph's top-level summaryTaskId: release membership reads the
  // metadata links, so this child follows its own release r2 while the box stays a container.
  task('moved-to-10', { status: 'ready', releaseId: 'r2', summaryTaskId: 'box-05' } as Partial<TaskNode>),
  task('blocked-10', { status: 'blocked', releaseId: 'r2' }),
  task('blocked-backlog', { status: 'blocked' })
]

test('the same release scope yields the same leaf, blocked, review and claim counts on every projection', () => {
  const scope = releaseScopeTaskIds(fixture, { kind: 'release', releaseId: 'r1' })!
  assert.ok(scope.has('box-05') && !scope.has('moved-to-10'), 'the moved child follows its own release')

  const flow = projectFlowKpis(fixture, scope)
  const snapshot = projectTaskSnapshot(fixture, WINDOW, NOW, scope)
  const cockpitHeader = projectReleaseKpis(fixture, WINDOW, NOW, scope)
  const bands = projectExecutionBands(fixture, WINDOW, NOW, scope)

  assert.deepEqual({ leaves: flow.leafTotal, blocked: flow.blocked, reviewQa: flow.reviewQa, cancelled: flow.cancelled },
    { leaves: 3, blocked: 1, reviewQa: 1, cancelled: 1 },
    'the summary and the box are containers; the cancelled leaf is reported, not counted')
  assert.equal(snapshot.leafTotal, flow.leafTotal, 'Overview Executing/Stalled and Progress count the same leaves')
  assert.equal(cockpitHeader.leafTotal, flow.leafTotal, 'the Cockpit header counts the same leaves')
  assert.equal(snapshot.stalled, 1)
  assert.equal(bands.stalled.total, snapshot.stalled, 'the Stalled band equals the snapshot')
  assert.equal(bands.claims, 1)

  // Regression: detecting leaves inside the scoped subset made the box (whose child left the
  // release) a blocked "leaf" there, so Blocked disagreed with Progress.
  const scopedSubsetLeaves = projectTaskSnapshot(fixture.filter((entry) => scope.has(entry.id)), WINDOW, NOW).leafTotal
  assert.equal(scopedSubsetLeaves, flow.leafTotal + 1, 'the old scoped-subset detection over-counts by the box')
})

test('the whole-workspace scope counts every executable leaf once, across releases and the backlog', () => {
  const flow = projectFlowKpis(fixture, null)
  const snapshot = projectTaskSnapshot(fixture, WINDOW, NOW, null)
  assert.equal(flow.leafTotal, 6, 'blocked-05, claim-05, review-05, moved-to-10, blocked-10, blocked-backlog')
  assert.equal(flow.blocked, 3)
  assert.equal(snapshot.leafTotal, flow.leafTotal)
})

test('the workspace directory and Metrics Overview render the canonical flow fields, labelled with their scope', () => {
  const tab = readFileSync(new URL('../web/src/WorkspacesTab.tsx', import.meta.url), 'utf8')
  const metrics = readFileSync(new URL('../web/src/workspaces/MetricsViews.tsx', import.meta.url), 'utf8')
  assert.match(tab, /summary\.flow \? summary\.flow\.leafTotal : counts\.total\} tasks/)
  assert.match(tab, /summary\.flow \? summary\.flow\.blocked : counts\.blocked\} blocked/)
  assert.match(tab, /live agents\s*<span className="muted"> · all releases<\/span>/)
  // Find leaves over the full graph before applying the release scope, including moved children.
  assert.match(tab, /releaseScopeTaskIds\(graph\?\.tasks \|\| \[\], releaseScope\)/)
  assert.match(tab, /projectTaskSnapshot\(graph\?\.tasks \|\| \[\], readInProgressEvidenceWindowMs\(bootstrap\.workspace\.metadata\), Date\.parse\(metricContext\.asOf\), scopeTaskIds\)/)
  assert.match(tab, /const scopedFlow = useMemo\(\s*\(\) => \(scopedSnapshot \? projectFlowKpis\(graph\?\.tasks \|\| \[\], scopeTaskIds\) : undefined\)/)
  // The Overview slot receives these canonical fields; MetricsViews only selects the visible slot.
  assert.match(tab, /render=\{report => <MetricsViews\b/)
  assert.match(tab, /overview=\{<>\s*<MetricsCompletion flow=\{scopedFlow\}/)
  assert.match(tab, /const overviewMetricRows = scopedSnapshot && scopedFlow \? <dl/)
  assert.match(tab, /metricsCountLink\('Blocked', \['blocked'\], scopedFlow\.blocked, 'blocked'\)/)
  assert.match(tab, /metricsCountLink\('In Review \/ QA', FLOW_STAGES\.reviewQa, scopedFlow\.reviewQa, 'in review \/ QA'\)/)
  assert.match(tab, /\{overviewMetricRows\}[\s\S]*?<\/>\}\s*delivery=/)
  assert.match(metrics, /tab\.id === 'overview' \? overview : tab\.id === 'delivery' \? delivery : flow/)
  assert.match(metrics, /data-metric="Tasks" data-metric-value=\{flow\?\.leafTotal\}/)
  assert.match(metrics, /\$\{flow\.done\} \/ \$\{flow\.leafTotal\} complete/)
  assert.match(metrics, /<progress max=\{flow\.leafTotal\} value=\{flow\.done\}/)
  assert.match(metrics, /Cancelled tasks and containers are excluded/)
  assert.doesNotMatch(tab, /scopedTaskCounts/, 'no second, row-based count remains')
})
