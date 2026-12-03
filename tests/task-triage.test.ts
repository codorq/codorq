import assert from 'node:assert/strict'
import test from 'node:test'
import type { TaskGraphResponse, TaskIdLookupCandidate, TaskNode } from '../web/src/types.js'
import {
  DEFAULT_EXCLUDED_TAGS,
  OPEN_TASK_STATUSES,
  activeFilterCount,
  activeQuickFilterPreset,
  applyQuickFilterPreset,
  buildTaskQueryContext,
  clearAllTaskFilters,
  compareTasksForTriage,
  createDefaultTaskTriageState,
  filterAndSortTasks,
  isTaskIdQuery,
  resolveSelectedTaskId,
  resolveSelectedTaskIdAfterFilterChange,
  selectionIsOutOfView,
  taskMatchesTriageState,
  taskTriageStateFromUrl,
  writeTaskTriageStateToUrl
} from '../web/src/tasks/taskQuery.js'
import { resolveTaskAssignee } from '../web/src/tasks/taskAssignee.js'
import { selectTaskIdLookupCandidate } from '../web/src/tasks/taskIdLookup.js'

function task(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: 'task-0001',
    listId: 'work::workspace-codorq-runtime',
    title: 'Implement cockpit triage',
    description: 'Composable filters and runtime ordering',
    status: 'ready',
    priority: 2,
    complexity: 1,
    tags: ['cockpit'],
    createdAt: '2026-07-20T10:00:00.000Z',
    updatedAt: '2026-07-25T10:00:00.000Z',
    dependsOn: [],
    blockedBy: [],
    isReady: true,
    ...overrides
  }
}

function graph(tasks: TaskNode[], dependencies: TaskGraphResponse['graph']['dependencies'] = []): TaskGraphResponse['graph'] {
  return { tasks, dependencies }
}

test('choosing an ambiguous task-ID candidate exits the chooser without clearing its query', () => {
  const first: TaskIdLookupCandidate = {
    id: 'ccccdddd-3333-4333-8333-333333333333',
    listId: 'work::workspace-ws-a',
    title: 'First candidate',
    status: 'ready',
    priority: 1
  }
  const second: TaskIdLookupCandidate = {
    id: 'ccccdddd-4444-4444-8444-444444444444',
    listId: 'work::workspace-ws-b',
    title: 'Second candidate',
    status: 'draft',
    priority: 2
  }
  const selected = selectTaskIdLookupCandidate({
    query: 'ccccdddd',
    status: 'ambiguous',
    candidates: [first, second]
  }, second)

  assert.deepEqual(selected, {
    query: 'ccccdddd',
    status: 'found',
    candidates: [second]
  })
})

test('default triage state keeps open work and excludes terminal and meta tasks', () => {
  const items = [
    task({ id: 'open' }),
    task({ id: 'done', status: 'done' }),
    task({ id: 'cancelled', status: 'cancelled' }),
    task({ id: 'meta', tags: ['meta', 'ots-2026'] })
  ]
  const context = buildTaskQueryContext(graph(items))
  const visible = filterAndSortTasks(items, context, createDefaultTaskTriageState())

  assert.deepEqual(visible.map((item) => item.id), ['open'])
  assert.deepEqual(createDefaultTaskTriageState().statuses, OPEN_TASK_STATUSES)
  assert.deepEqual(createDefaultTaskTriageState().excludeTags, DEFAULT_EXCLUDED_TAGS)
})

test('selection resolution keeps a task the active filters exclude', () => {
  const items = [task({ id: 'open' }), task({ id: 'done', status: 'done' })]
  const context = buildTaskQueryContext(graph(items))
  const visible = filterAndSortTasks(items, context, createDefaultTaskTriageState())

  assert.deepEqual(visible.map((item) => item.id), ['open'])
  assert.equal(resolveSelectedTaskId(items, visible, 'done'), 'done')
  assert.equal(resolveSelectedTaskId(items, visible, ''), 'open')
  assert.equal(resolveSelectedTaskId(items, visible, 'gone-from-the-graph'), 'open')
  assert.equal(resolveSelectedTaskId(items, [], 'gone-from-the-graph'), '', 'nothing visible selects nothing')
  assert.equal(resolveSelectedTaskId([], visible, 'done'), 'done')
})

test('filter dimensions compose with AND and selected values use OR within a dimension', () => {
  const assigned = task({
    id: 'assigned',
    status: 'ready',
    priority: 1,
    tags: ['backend', 'urgent'],
    blockedBy: ['blocker'],
    metadata: { assignedAgentId: 'agent-1', assignedDisplayName: 'Agent One' }
  })
  const dependent = task({ id: 'dependent', status: 'changes_required', priority: 0 })
  const context = buildTaskQueryContext(
    graph([assigned, dependent], [{ taskId: 'dependent', dependsOnTaskId: 'assigned', depType: 'blocks', createdAt: '2026-07-25T00:00:00.000Z' }])
  )
  const state = {
    ...createDefaultTaskTriageState(),
    statuses: ['ready', 'changes_required'],
    priorities: [0, 1],
    complexities: [1, 3],
    agents: ['agent-1'],
    assignment: 'assigned' as const,
    blocked: 'blockers' as const,
    blocking: 'yes' as const,
    includeTags: ['backend', 'urgent'],
    excludeTags: []
  }

  assert.equal(taskMatchesTriageState(assigned, context.factsByTaskId.get('assigned')!, state), true)
  assert.equal(taskMatchesTriageState(dependent, context.factsByTaskId.get('dependent')!, state), false)
})

test('complexity filter matches normalized selected levels and composes with other dimensions', () => {
  const simple = task({ id: 'simple', complexity: 2, priority: 1 })
  const complex = task({ id: 'complex', complexity: 4, priority: 1 })
  const context = buildTaskQueryContext(graph([simple, complex]))
  const state = {
    ...createDefaultTaskTriageState(),
    priorities: [1],
    complexities: [4]
  }

  assert.equal(taskMatchesTriageState(simple, context.factsByTaskId.get(simple.id)!, state), false)
  assert.equal(taskMatchesTriageState(complex, context.factsByTaskId.get(complex.id)!, state), true)
  assert.equal(
    activeFilterCount(state),
    activeFilterCount({ ...state, complexities: [] }) + 1
  )
})

test('search matches ID, title, description, tags, and normalized agent display name', () => {
  const item = task({
    id: '8f2346f0-f763-40d6-8b19-b64a2d94ac0a',
    title: 'Šolska zbirka vzorcev',
    description: 'Scheduler dispatch ordering',
    tags: ['cockpit'],
    metadata: { assignedAgentId: 'agent-1', assignedDisplayName: 'Žitno Polje' }
  })
  const context = buildTaskQueryContext(graph([item]))
  const facts = context.factsByTaskId.get(item.id)!

  for (const query of ['8f2346f0', 'solska', 'dispatch', 'cockpit', 'zitno polje']) {
    assert.equal(taskMatchesTriageState(item, facts, { ...createDefaultTaskTriageState(), query }), true, query)
  }
  assert.equal(taskMatchesTriageState(item, facts, { ...createDefaultTaskTriageState(), query: 'dispatch missing' }), false)
})

test('time filters can target created or updated timestamps', () => {
  const item = task({
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-26T11:30:00.000Z'
  })
  const context = buildTaskQueryContext(graph([item]))
  const facts = context.factsByTaskId.get(item.id)!
  const now = Date.parse('2026-07-26T12:00:00.000Z')

  assert.equal(taskMatchesTriageState(item, facts, {
    ...createDefaultTaskTriageState(),
    timeField: 'updated',
    timeRange: '1h'
  }, now), true)
  assert.equal(taskMatchesTriageState(item, facts, {
    ...createDefaultTaskTriageState(),
    timeField: 'created',
    timeRange: '1h'
  }, now), false)
})

test('importance ordering mirrors priority, active sprint, critical path, dependents, bottleneck, age, and ID', () => {
  const summary = task({ id: 'summary', status: 'in_progress', priority: 4, metadata: { isSummaryTask: true } })
  const p0 = task({ id: 'p0', priority: 0 })
  const sprint = task({ id: 'sprint', priority: 1, summaryTaskId: 'summary' })
  const critical = task({ id: 'critical', priority: 1, metadata: { criticalPath: true } })
  const unblocksTwo = task({ id: 'unblocks-two', priority: 1 })
  const bottleneck = task({ id: 'bottleneck', priority: 1, status: 'ready_for_review' })
  const old = task({ id: 'old', priority: 1, updatedAt: '2026-07-20T00:00:00.000Z' })
  const newer = task({ id: 'newer', priority: 1, updatedAt: '2026-07-21T00:00:00.000Z' })
  const childA = task({ id: 'child-a', priority: 4 })
  const childB = task({ id: 'child-b', priority: 4 })
  const items = [newer, old, bottleneck, critical, sprint, p0, unblocksTwo, summary, childA, childB]
  const context = buildTaskQueryContext(graph(items, [
    { taskId: 'child-a', dependsOnTaskId: 'unblocks-two', depType: 'blocks', createdAt: '2026-07-25T00:00:00.000Z' },
    { taskId: 'child-b', dependsOnTaskId: 'unblocks-two', depType: 'blocks', createdAt: '2026-07-25T00:00:00.000Z' }
  ]))
  const state = { ...createDefaultTaskTriageState(), statuses: [] }
  const sorted = [newer, old, bottleneck, critical, sprint, p0, unblocksTwo]
    .sort((left, right) => compareTasksForTriage(left, right, context, state))

  assert.deepEqual(sorted.map((item) => item.id), [
    'p0',
    'sprint',
    'unblocks-two',
    'critical',
    'bottleneck',
    'old',
    'newer'
  ])
})

test('custom multi-key sort honors precedence and deterministic ID fallback', () => {
  const items = [
    task({ id: 'b', title: 'Beta', status: 'ready', priority: 0 }),
    task({ id: 'a', title: 'Alpha', status: 'blocked', priority: 2 }),
    task({ id: 'c', title: 'Alpha', status: 'blocked', priority: 1 })
  ]
  const context = buildTaskQueryContext(graph(items))
  const state = {
    ...createDefaultTaskTriageState(),
    statuses: [],
    excludeTags: [],
    sortPreset: 'custom' as const,
    customSort: [
      { key: 'status' as const, direction: 'asc' as const },
      { key: 'title' as const, direction: 'asc' as const },
      { key: 'priority' as const, direction: 'asc' as const }
    ]
  }

  assert.deepEqual(filterAndSortTasks(items, context, state).map((item) => item.id), ['c', 'a', 'b'])
})

test('URL state round-trips and invalid values fall back by dimension', () => {
  const state = {
    ...createDefaultTaskTriageState(),
    query: 'scheduler task',
    statuses: ['ready'],
    priorities: [0, 1],
    complexities: [2, 4],
    agents: ['agent-1'],
    assignment: 'unassigned' as const,
    blocked: 'none' as const,
    blocking: 'yes' as const,
    includeTags: ['backend'],
    excludeTags: [],
    timeField: 'created' as const,
    timeRange: '7d' as const,
    sortPreset: 'custom' as const,
    customSort: [{ key: 'priority' as const, direction: 'desc' as const }]
  }
  const source = new URL('http://localhost/app/?workspaceId=codorq-runtime&taskId=abc#tasks')
  const serialized = writeTaskTriageStateToUrl(source, state)
  const parsed = taskTriageStateFromUrl(serialized)

  assert.deepEqual(parsed, state)
  assert.equal(serialized.searchParams.get('workspaceId'), 'codorq-runtime')
  assert.equal(serialized.searchParams.get('taskId'), 'abc')

  const invalid = taskTriageStateFromUrl(new URL(
    'http://localhost/app/?taskStatus=not-a-status&taskComplexity=6,nope&taskAssignment=broken&taskTimeRange=century&taskSort=nope&taskSortKeys=bad:sideways'
  ))
  assert.deepEqual(invalid.statuses, OPEN_TASK_STATUSES)
  assert.deepEqual(invalid.complexities, [])
  assert.equal(invalid.assignment, 'all')
  assert.equal(invalid.timeRange, 'all')
  assert.equal(invalid.sortPreset, 'importance')
  assert.ok(invalid.customSort.length > 0)
})

test('quick presets preserve search and sort while replacing filter dimensions', () => {
  const state = {
    ...createDefaultTaskTriageState(),
    query: 'identity',
    sortPreset: 'recent' as const,
    priorities: [4],
    complexities: [5],
    includeTags: ['old-filter']
  }
  const next = applyQuickFilterPreset(state, 'ready-unassigned')

  assert.equal(next.query, 'identity')
  assert.equal(next.sortPreset, 'recent')
  assert.deepEqual(next.statuses, ['ready'])
  assert.equal(next.assignment, 'unassigned')
  assert.equal(next.blocked, 'none')
  assert.deepEqual(next.priorities, [])
  assert.deepEqual(next.complexities, [])
  assert.deepEqual(next.includeTags, [])
  assert.equal(activeQuickFilterPreset(next), 'ready-unassigned')

  const cleared = clearAllTaskFilters(next)
  assert.equal(cleared.query, 'identity')
  assert.equal(cleared.sortPreset, 'recent')
  assert.deepEqual(cleared.statuses, [])
  assert.deepEqual(cleared.complexities, [])
  assert.deepEqual(cleared.excludeTags, [])
})

test('blocked status and unresolved blockers are separate facts and neither preset hides the other', () => {
  const draftWithBlocker = task({ id: 'draft-blocked', status: 'draft', blockedBy: ['upstream'] })
  const statusBlockedNoEdge = task({ id: 'status-blocked', status: 'blocked', blockedBy: [] })
  const plainReady = task({ id: 'plain-ready', status: 'ready', blockedBy: [] })
  const items = [draftWithBlocker, statusBlockedNoEdge, plainReady]
  const context = buildTaskQueryContext(graph(items))
  const withBlocked = (blocked: ReturnType<typeof createDefaultTaskTriageState>['blocked']) => ({
    ...createDefaultTaskTriageState(),
    blocked
  })

  assert.deepEqual(
    filterAndSortTasks(items, context, withBlocked('blockers')).map((item) => item.id),
    ['draft-blocked'],
    'has-blockers must not claim a status-blocked task that has no dependency edge'
  )
  assert.deepEqual(
    filterAndSortTasks(items, context, withBlocked('status')).map((item) => item.id),
    ['status-blocked'],
    'status-blocked must not claim a draft task that merely has an unresolved dependency'
  )
  assert.deepEqual(
    filterAndSortTasks(items, context, withBlocked('any')).map((item) => item.id).sort(),
    ['draft-blocked', 'status-blocked'],
    'the operator asking for blocked work gets both kinds in one query'
  )
  assert.deepEqual(
    filterAndSortTasks(items, context, withBlocked('none')).map((item) => item.id),
    ['plain-ready']
  )

  assert.equal(applyQuickFilterPreset(createDefaultTaskTriageState(), 'blocked').blocked, 'any')
  assert.equal(activeQuickFilterPreset(withBlocked('any')), 'blocked')
})

test('legacy taskBlocked URLs keep meaning what they meant when they were shared', () => {
  assert.equal(taskTriageStateFromUrl(new URL('http://localhost/app/?taskBlocked=yes')).blocked, 'blockers')
  assert.equal(taskTriageStateFromUrl(new URL('http://localhost/app/?taskBlocked=no')).blocked, 'none')
  assert.equal(taskTriageStateFromUrl(new URL('http://localhost/app/?taskBlocked=sideways')).blocked, 'all')

  const state = { ...createDefaultTaskTriageState(), blocked: 'any' as const }
  const serialized = writeTaskTriageStateToUrl(new URL('http://localhost/app/'), state)
  assert.equal(serialized.searchParams.get('taskBlocked'), 'any')
  assert.equal(taskTriageStateFromUrl(serialized).blocked, 'any')
  assert.equal(activeFilterCount(state), 1)
})

test('blocking means has downstream dependents and admits every open status', () => {
  const readyBlocker = task({ id: 'ready-blocker', status: 'ready' })
  const reviewBlocker = task({ id: 'review-blocker', status: 'ready_for_review' })
  const draftBlocker = task({ id: 'draft-blocker', status: 'draft' })
  const leaf = task({ id: 'leaf', status: 'ready' })
  const items = [readyBlocker, reviewBlocker, draftBlocker, leaf]
  const context = buildTaskQueryContext(graph(items, [
    { taskId: 'leaf', dependsOnTaskId: 'ready-blocker', depType: 'blocks', createdAt: '2026-07-25T00:00:00.000Z' },
    { taskId: 'leaf', dependsOnTaskId: 'review-blocker', depType: 'blocks', createdAt: '2026-07-25T00:00:00.000Z' },
    { taskId: 'leaf', dependsOnTaskId: 'draft-blocker', depType: 'blocks', createdAt: '2026-07-25T00:00:00.000Z' }
  ]))
  const blocking = applyQuickFilterPreset(createDefaultTaskTriageState(), 'blocking')

  assert.deepEqual(
    filterAndSortTasks(items, context, blocking).map((item) => item.id).sort(),
    ['draft-blocker', 'ready-blocker', 'review-blocker'],
    'a blocker is a blocker whatever stage it sits at'
  )
  assert.equal(context.factsByTaskId.get('leaf')?.dependentCount, 0)
})

test('a manual filter change pulls the selection into view while link navigation keeps it', () => {
  const items = [task({ id: 'visible' }), task({ id: 'filtered-out', status: 'done' })]
  const context = buildTaskQueryContext(graph(items))
  const visible = filterAndSortTasks(items, context, createDefaultTaskTriageState())

  assert.deepEqual(visible.map((item) => item.id), ['visible'])
  assert.equal(selectionIsOutOfView(visible, 'filtered-out'), true)
  assert.equal(selectionIsOutOfView(visible, 'visible'), false)
  assert.equal(selectionIsOutOfView(visible, ''), false)

  assert.equal(resolveSelectedTaskIdAfterFilterChange(visible, 'filtered-out'), 'visible')
  assert.equal(resolveSelectedTaskIdAfterFilterChange(visible, 'visible'), 'visible')
  assert.equal(
    resolveSelectedTaskId(items, visible, 'filtered-out'),
    'filtered-out',
    'dependency-link navigation to a filtered-out task still survives'
  )
  assert.equal(
    resolveSelectedTaskIdAfterFilterChange([], 'filtered-out'),
    '',
    'an empty result set clears the selection so the inspector cannot show an unrelated task (75302ef9)'
  )
})

test('a recovered task reports no assignee even though its display name and routing survive', () => {
  const recovered = task({
    id: 'recovered',
    status: 'ready',
    ownerAgent: 'claude',
    metadata: {
      assignedDisplayName: 'cl-codorq-652',
      assignmentRecoveredAt: '2026-08-02T15:12:39.044Z',
      assignmentRecoveredFrom: 'claude-codorq-runtime-532',
      routing: {
        assignedAgentId: 'claude-codorq-runtime-532',
        implementationAssignedAgentId: 'claude-codorq-runtime-532'
      }
    }
  })
  const held = task({
    id: 'held',
    status: 'ready',
    ownerAgent: 'claude',
    metadata: { assignedAgentId: 'claude-codorq-runtime-534', assignedDisplayName: 'cl-codorq-655' }
  })
  const items = [recovered, held]
  const context = buildTaskQueryContext(graph(items))

  const assignee = resolveTaskAssignee(recovered)
  assert.equal(assignee.id, undefined)
  assert.equal(assignee.label, 'unassigned', 'the row must not keep showing the agent that no longer holds it')
  assert.equal(assignee.ownerFamily, 'claude', 'family ownership is still reported, just never as an assignment')

  assert.equal(resolveTaskAssignee(held).id, 'claude-codorq-runtime-534')
  assert.equal(resolveTaskAssignee(held).label, 'cl-codorq-655')
  assert.equal(
    resolveTaskAssignee(held, () => 'cl-renamed').label,
    'cl-renamed',
    'the live roster label wins over a display name recorded at assignment time'
  )

  const readyUnassigned = applyQuickFilterPreset(createDefaultTaskTriageState(), 'ready-unassigned')
  assert.deepEqual(
    filterAndSortTasks(items, context, readyUnassigned).map((item) => item.id),
    ['recovered'],
    'the filter and the row now answer from the same rule'
  )
  assert.deepEqual(
    filterAndSortTasks(items, context, { ...createDefaultTaskTriageState(), assignment: 'assigned' })
      .map((item) => item.id),
    ['held']
  )
})

test('isTaskIdQuery distinguishes an ID-shaped reference from ordinary prose', () => {
  // Full UUID.
  assert.equal(isTaskIdQuery('02611e30-1234-4abc-8def-0123456789ab'), true)
  // Unique 8+ char hex prefix (the reported repro's exact query).
  assert.equal(isTaskIdQuery('02611e30'), true)
  assert.equal(isTaskIdQuery('  02611e30  '), true, 'surrounding whitespace from a paste must not defeat detection')
  assert.equal(isTaskIdQuery('02611E30'), true, 'case-insensitive, since compact IDs are shown lowercase but a paste could carry either case')
  // Below the compact-ID length floor: too short to be a deliberate ID reference.
  assert.equal(isTaskIdQuery('02611e3'), false)
  // Ordinary prose, including hex-looking single words and multi-word queries.
  assert.equal(isTaskIdQuery('fix the daemon'), false)
  assert.equal(isTaskIdQuery('cafefeed is the deploy'), false, 'a query with spaces is prose even if the first word is hex-shaped')
  assert.equal(isTaskIdQuery(''), false)
  assert.equal(isTaskIdQuery('   '), false)
})
