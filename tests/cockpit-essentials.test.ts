import assert from 'node:assert/strict'
import test from 'node:test'
import type { TaskNode, WorkspaceSummary } from '../web/src/types.js'
import { FLOW_STAGES, projectFlowKpis, type FlowStage } from '../src/core/task-metrics.js'
import type { AttentionResponse, AttentionSignal } from '../web/src/cockpit/types.js'
import {
  BAND_ROW_LIMIT,
  boundBand,
  DEFAULT_ACTIVITY_WINDOW,
  executionDrilldownParams,
  flowDrilldownParams,
  parseActivityWindow,
  projectAllWorkspaceFlow,
  projectExecutionBands,
  projectSignalBands,
  serializeActivityWindow
} from '../web/src/cockpit/essentials.js'
import {
  buildTaskQueryContext,
  createDefaultTaskTriageState,
  filterAndSortTasks,
  taskTriageStateFromUrl,
  writeTaskTriageStateToUrl
} from '../web/src/tasks/taskQuery.js'

const NOW = Date.parse('2026-10-09T18:00:00.000Z')
const WINDOW = 90_000
const ago = (ms: number) => new Date(NOW - ms).toISOString()

function task(id: string, overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id,
    listId: 'work::workspace-ws-a',
    title: `Task ${id}`,
    status: 'ready',
    priority: 2,
    complexity: 2,
    tags: [],
    createdAt: ago(86_400_000),
    updatedAt: ago(60_000),
    dependsOn: [],
    blockedBy: [],
    isReady: true,
    ...overrides
  }
}

function claim(id: string, lastActivityMsAgo: number, overrides: Partial<TaskNode> = {}): TaskNode {
  return task(id, {
    status: 'in_progress',
    metadata: {
      assignedAgentId: `agent-${id}`,
      execution: { inProgressSince: ago(7_200_000), firstWorkEvidenceAt: ago(7_100_000), lastActivityAt: ago(lastActivityMsAgo) }
    },
    ...overrides
  })
}

function signal(id: string, overrides: Partial<AttentionSignal> = {}): AttentionSignal {
  return {
    id,
    workspaceId: 'ws-a',
    category: 'blocked_task',
    severity: 'high',
    subject: { kind: 'task', id: `task-${id}`, label: `Task ${id}` },
    reason: 'reason',
    detectedAt: ago(600_000),
    taskId: `task-${id}`,
    requiresOperator: false,
    leadActionable: false,
    ...overrides
  } as AttentionSignal
}

test('every band shows at most five rows and reports its true total, not the visible count', () => {
  for (const size of [0, 1, BAND_ROW_LIMIT, BAND_ROW_LIMIT + 1, 12]) {
    const band = boundBand(Array.from({ length: size }, (_, index) => index))
    assert.equal(band.rows.length, Math.min(size, BAND_ROW_LIMIT), `rows for ${size}`)
    assert.equal(band.total, size, `total for ${size}`)
  }
  assert.equal(boundBand([1, 2], 9).total, 9, 'a larger server total wins')
  assert.equal(boundBand([1, 2, 3], 1).total, 3, 'a total never undercounts the rows it holds')
})

test('Needs you holds only operator-required signals; lead runtime work stays in the Lead band', () => {
  const signals = [
    ...Array.from({ length: 7 }, (_, index) => signal(`op-${index}`, { requiresOperator: true, requestedAction: `Approve ${index}` })),
    signal('clarify', { requiresOperator: true, operatorGate: { state: 'clarification', question: 'Which?', urgency: { since: ago(1), ageMs: 1 } } as unknown as AttentionSignal['operatorGate'] }),
    signal('blocked-critical', { category: 'blocked_task', severity: 'critical' }),
    signal('dead', { category: 'transport_dead', leadActionable: true, subject: { kind: 'agent', id: 'agent-x', label: 'cx-old' } })
  ]
  const response = {
    ok: true,
    generatedAt: new Date(NOW).toISOString(),
    signals,
    counts: { bySeverity: { critical: 1, high: 9, medium: 0, low: 0 }, byCategory: {}, operatorActionRequired: 7, operatorClarification: 1, leadRuntimeQueue: 2 }
  } as unknown as AttentionResponse
  const bands = projectSignalBands(response, 'ws-a')
  assert.equal(bands.needsYou.total, 8, 'decisions and clarifications both count')
  assert.equal(bands.needsYou.rows.length, BAND_ROW_LIMIT)
  assert.ok(bands.needsYou.rows.every((row) => row.klass === 'operator_required'))
  assert.equal(bands.leadHandling.total, 2)
  assert.deepEqual(new Set(bands.leadHandling.rows.map((row) => row.key)).size, 2)
  assert.ok(!bands.needsYou.rows.some((row) => row.title.includes('blocked-critical')), 'urgency never promotes lead work into Needs you')
})

test('Stalled and Executing classify executable leaves only, with the true claim count', () => {
  const tasks = [
    ...Array.from({ length: 6 }, (_, index) => claim(`stale-${index}`, 3_600_000 + index * 60_000)),
    claim('fresh-old', 30_000),
    claim('fresh-new', 5_000),
    claim('summary', 3_600_000, { metadata: { isSummaryTask: true, execution: { inProgressSince: ago(7_200_000) } } }),
    task('child', { metadata: { parentSummaryTaskId: 'summary' } }),
    task('ready'),
    claim('review-old-stage', 5_000, { status: 'review_in_progress' })
  ]
  const bands = projectExecutionBands(tasks, WINDOW, NOW)
  assert.equal(bands.stalled.total, 6)
  assert.equal(bands.stalled.rows.length, BAND_ROW_LIMIT)
  assert.equal(bands.stalled.rows[0].taskId, 'stale-5', 'the longest-silent claim leads')
  assert.deepEqual(bands.executing.rows.map((row) => row.taskId), ['fresh-new', 'fresh-old'])
  assert.equal(bands.claims, 9, 'claims count every active leaf, including an unobserved review stage')
  assert.ok(!bands.stalled.rows.some((row) => row.taskId === 'summary'), 'containers never count as stalled')
})

test('the Stalled and Executing View all lists hold exactly the claims the band counted', () => {
  const tasks = [
    ...Array.from({ length: 6 }, (_, index) => claim(`stale-${index}`, 3_600_000)),
    claim('fresh', 5_000),
    claim('summary', 3_600_000, { metadata: { isSummaryTask: true, execution: { inProgressSince: ago(7_200_000) } } }),
    task('child', { metadata: { parentSummaryTaskId: 'summary' } })
  ]
  const bands = projectExecutionBands(tasks, WINDOW, NOW)
  const context = buildTaskQueryContext({ tasks, dependencies: [] })
  for (const execution of ['stalled', 'executing'] as const) {
    const params = executionDrilldownParams(execution, 'ws-a', 'rel-1')
    assert.equal(params.get('workspaceId'), 'ws-a')
    assert.equal(params.get('release'), 'rel-1')
    const state = taskTriageStateFromUrl(new URL(`http://localhost/app?${params.toString()}#tasks`))
    assert.equal(state.execution, execution)
    const listed = filterAndSortTasks(tasks, context, state, NOW, WINDOW).map((row) => row.id).sort()
    const counted = (execution === 'stalled' ? bands.stalled : bands.executing)
    assert.equal(listed.length, counted.total, `${execution} list length equals the band total`)
  }
  assert.equal(executionDrilldownParams('stalled', 'ws-a', 'all').get('release'), 'all', 'an explicit all keeps the Tasks list off its active-release default')
})

test('the execution filter round-trips through the URL and matches nothing without the workspace window', () => {
  const state = { ...createDefaultTaskTriageState(), execution: 'stalled' as const }
  const url = writeTaskTriageStateToUrl(new URL('http://localhost/app#tasks'), state)
  assert.equal(url.searchParams.get('taskExecution'), 'stalled')
  assert.equal(taskTriageStateFromUrl(url).execution, 'stalled')
  assert.equal(writeTaskTriageStateToUrl(url, createDefaultTaskTriageState()).searchParams.has('taskExecution'), false)
  assert.equal(taskTriageStateFromUrl(new URL('http://localhost/app?taskExecution=bogus#tasks')).execution, 'all')

  const tasks = [claim('stale', 3_600_000)]
  const context = buildTaskQueryContext({ tasks, dependencies: [] })
  assert.deepEqual(filterAndSortTasks(tasks, context, state, NOW).map((row) => row.id), [],
    'an unknown evidence window lists nothing rather than guessing')
  assert.deepEqual(filterAndSortTasks(tasks, context, state, NOW, WINDOW).map((row) => row.id), ['stale'])
})

test('a release scope keeps its tasks and workspace-wide signals, never another workspace, and counts other-release decisions it leaves out', () => {
  const response = {
    ok: true,
    generatedAt: new Date(NOW).toISOString(),
    signals: [
      signal('in-scope', { requiresOperator: true, requestedAction: 'Decide in scope', taskId: 'task-a', subject: { kind: 'task', id: 'task-a', label: 'A' } }),
      signal('other-release', { requiresOperator: true, requestedAction: 'Decide elsewhere', taskId: 'task-b', subject: { kind: 'task', id: 'task-b', label: 'B' } }),
      signal('taskless', { requiresOperator: true, taskId: undefined, subject: { kind: 'agent', id: 'agent-1', label: 'Agent' }, approval: { id: 'approval-1' } }),
      signal('foreign', { workspaceId: 'ws-b', requiresOperator: true, requestedAction: 'Other workspace', taskId: 'task-a' })
    ],
    counts: { bySeverity: { critical: 0, high: 4, medium: 0, low: 0 }, byCategory: {}, operatorActionRequired: 4, operatorClarification: 0, leadRuntimeQueue: 0 }
  } as unknown as AttentionResponse
  const scoped = projectSignalBands(response, 'ws-a', new Set(['task-a']))
  // Task 07705243: a decision tied to no task stays visible under a release filter (labelled
  // workspace-wide in the UI); only a decision on another release's task is left out, and counted.
  const titles = scoped.needsYou.rows.map((row) => row.title)
  assert.ok(titles.includes('Decide in scope'))
  assert.equal(titles.length, 2, 'the in-release decision and the task-less approval')
  assert.ok(!titles.includes('Decide elsewhere'))
  assert.equal(scoped.needsYou.total, 2, 'workspace-wide server counts are not a scoped total')
  assert.equal(scoped.hiddenOutOfScope, 1, 'only the decision tied to another release is left out')
  assert.equal(scoped.leadHiddenOutOfScope, 0)
  const unscoped = projectSignalBands(response, 'ws-a', null)
  assert.ok(!unscoped.needsYou.rows.some((row) => row.title === 'Other workspace'), 'another workspace never appears')
  assert.equal(unscoped.needsYou.total, 3, 'a response carrying a foreign signal does not trust its counts')
  assert.equal(unscoped.hiddenOutOfScope, 0)
})

function flowFixture(): TaskNode[] {
  const statuses = ['draft', 'ready', 'ready', 'in_progress', 'ready_for_review', 'qa_in_progress', 'changes_required', 'qa_failed',
    'blocked', 'tested', 'tested', 'done', 'done', 'done'] as const
  return [
    ...statuses.map((status, index) => task(`leaf-${index}`, { status, metadata: { parentSummaryTaskId: 'summary' } })),
    // A container with an active status must count nowhere and must not show up in a drilldown.
    task('summary', { status: 'in_progress', metadata: { isSummaryTask: true } }),
    task('cancelled-leaf', { status: 'cancelled' }),
    task('standalone', { status: 'done' })
  ]
}

test('flow KPIs count each executable leaf in exactly one stage, keep tested apart from done and report cancelled', () => {
  const flow = projectFlowKpis(flowFixture())
  assert.equal(flow.leafTotal, 15)
  assert.deepEqual(
    { draft: flow.draft, ready: flow.ready, inProgress: flow.inProgress, reviewQa: flow.reviewQa, rework: flow.rework, blocked: flow.blocked, tested: flow.tested, done: flow.done },
    { draft: 1, ready: 2, inProgress: 1, reviewQa: 2, rework: 2, blocked: 1, tested: 2, done: 4 }
  )
  const stageSum = (Object.keys(FLOW_STAGES) as FlowStage[]).reduce((sum, stage) => sum + flow[stage], 0)
  assert.equal(stageSum, flow.leafTotal, 'the stages are disjoint and cover every leaf')
  assert.equal(flow.cancelled, 1)
  assert.equal(flow.donePercent, 26, 'only done is complete: 4 of 15, rounded down')
  const empty = projectFlowKpis([task('only-cancelled', { status: 'cancelled' })])
  assert.equal(empty.leafTotal, 0)
  assert.equal(empty.donePercent, undefined, 'no leaves is unknown progress, never 0%')
})

test('a release scope counts the scoped leaves found over the whole graph', () => {
  const tasks = flowFixture()
  const scope = new Set(['summary', 'leaf-9', 'leaf-11', 'cancelled-leaf'])
  const flow = projectFlowKpis(tasks, scope)
  assert.deepEqual([flow.leafTotal, flow.tested, flow.done, flow.inProgress, flow.cancelled], [2, 1, 1, 0, 1],
    'the in-scope container stays a container even though its children are mostly out of scope')
})

test('meaningful activity ignores activity pings and no-op row updates', () => {
  const pingOnly = task('ping', {
    createdAt: ago(30 * 86_400_000),
    updatedAt: ago(1_000),
    metadata: { execution: { firstWorkEvidenceAt: ago(60_000), firstWorkEvidenceSource: 'task_activity_ping', lastActivityAt: ago(1_000) } }
  })
  assert.equal(projectFlowKpis([pingOnly]).lastMeaningfulActivityAt, ago(30 * 86_400_000), 'only creation is meaningful here')
  const transitioned = task('moved', {
    createdAt: ago(30 * 86_400_000),
    metadata: { execution: { lastTransition: { to: 'ready_for_review', at: ago(3_600_000) }, firstWorkEvidenceAt: ago(7_200_000), firstWorkEvidenceSource: 'task_update' } }
  })
  assert.equal(projectFlowKpis([pingOnly, transitioned]).lastMeaningfulActivityAt, ago(3_600_000))
})

test('every flow KPI drills down to a Tasks list holding exactly the leaves it counted', () => {
  const tasks = flowFixture()
  const flow = projectFlowKpis(tasks)
  const context = buildTaskQueryContext({ tasks, dependencies: [] })
  for (const stage of [...Object.keys(FLOW_STAGES), 'total'] as Array<FlowStage | 'total'>) {
    const params = flowDrilldownParams(stage, 'ws-a', 'all')
    assert.equal(params.get('release'), 'all')
    const state = taskTriageStateFromUrl(new URL(`http://localhost/app?${params.toString()}#tasks`))
    assert.equal(state.rowScope, 'leaves')
    const listed = filterAndSortTasks(tasks, context, state, NOW).map((row) => row.id)
    assert.equal(listed.length, stage === 'total' ? flow.leafTotal : flow[stage], `${stage} list length equals its count`)
    assert.ok(!listed.includes('summary') && !listed.includes('cancelled-leaf'))
  }
  const roundTrip = writeTaskTriageStateToUrl(new URL('http://localhost/app#tasks'), { ...createDefaultTaskTriageState(), rowScope: 'leaves' })
  assert.equal(roundTrip.searchParams.get('taskRows'), 'leaves')
  assert.equal(writeTaskTriageStateToUrl(new URL('http://localhost/app#tasks'), createDefaultTaskTriageState()).searchParams.has('taskRows'), false)
})

test('the activity window accepts only a positive amount of hours or days', () => {
  assert.equal(parseActivityWindow('all'), null)
  assert.deepEqual(parseActivityWindow('36h'), { amount: 36, unit: 'h' })
  assert.deepEqual(parseActivityWindow('14d'), { amount: 14, unit: 'd' })
  for (const invalid of [null, '', '0h', '-1d', '1.5d', '3w', '10000d', 'abc']) {
    assert.deepEqual(parseActivityWindow(invalid), DEFAULT_ACTIVITY_WINDOW, String(invalid))
  }
  assert.equal(serializeActivityWindow(parseActivityWindow('36h')), '36h')
  assert.equal(serializeActivityWindow(null), 'all')
})

function summary(id: string, tasks: TaskNode[], activeReleases: { id: string; name: string }[] = []): WorkspaceSummary {
  return { workspace: { id, title: `Workspace ${id}` }, flow: projectFlowKpis(tasks), activeReleases } as unknown as WorkspaceSummary
}

test('All mode aggregates the workspaces active in the window and keeps obligations of the others visible', () => {
  const recent = (id: string, status: TaskNode['status'], msAgo: number) =>
    task(id, { status, createdAt: ago(90 * 86_400_000), metadata: { execution: { lastTransition: { to: status, at: ago(msAgo) } } } })
  const summaries = [
    summary('busy', [recent('b1', 'in_progress', 3_600_000), recent('b2', 'done', 7_200_000)], [{ id: 'r-busy', name: '0.5.0' }]),
    summary('steady', [recent('s1', 'tested', 2 * 86_400_000)], [{ id: 'r-steady', name: '0.5.0' }]),
    // A heartbeat on an old task does not make the workspace recently active.
    summary('quiet', [task('q1', { status: 'blocked', createdAt: ago(60 * 86_400_000), updatedAt: ago(1_000),
      metadata: { execution: { firstWorkEvidenceAt: ago(1_000), firstWorkEvidenceSource: 'task_activity_ping' } } })]),
    { workspace: { id: 'legacy', title: 'Workspace legacy' } } as unknown as WorkspaceSummary
  ]
  const obligations = new Map([['quiet', 2], ['steady', 1]])

  const day = projectAllWorkspaceFlow(summaries, { amount: 24, unit: 'h' }, NOW, obligations)
  assert.deepEqual(day.rows.map((row) => row.workspaceId), ['busy'])
  assert.equal(day.workspaceCount, 4)
  assert.deepEqual(day.excludedWithObligations.map((item) => [item.workspaceId, item.count]), [['steady', 1], ['quiet', 2]])
  assert.deepEqual(day.unavailable, ['Workspace legacy'], 'a summary without progress figures is partial, never a false zero')
  assert.deepEqual([day.totals.leafTotal, day.totals.inProgress, day.totals.done, day.totals.donePercent], [2, 1, 1, 50])

  const week = projectAllWorkspaceFlow(summaries, { amount: 7, unit: 'd' }, NOW, obligations)
  assert.deepEqual(week.rows.map((row) => row.workspaceId), ['busy', 'steady'])
  assert.deepEqual(week.rows.map((row) => row.activeReleases.map((release) => release.id)), [['r-busy'], ['r-steady']],
    'same-named releases of different workspaces stay separate')
  assert.equal(week.totals.tested, 1)
  assert.equal(week.totals.done, 1, 'tested is never added to done')

  const all = projectAllWorkspaceFlow(summaries, null, NOW, obligations)
  assert.deepEqual(all.rows.map((row) => row.workspaceId).sort(), ['busy', 'quiet', 'steady'])
  assert.equal(all.excludedWithObligations.length, 0)
  assert.equal(all.totals.leafTotal, all.rows.reduce((sum, row) => sum + row.flow.leafTotal, 0))
})
