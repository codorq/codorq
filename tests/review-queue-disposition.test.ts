import test from 'node:test'
import assert from 'node:assert/strict'
import type { TaskNode } from '../web/src/types.js'
import {
  DEFAULT_CLAIMED_REASON,
  DEFAULT_COORDINATION_REASON,
  DEFAULT_HELD_REASON,
  DEFAULT_UNHELD_REASON,
  computeReviewQueueBreakdown,
  describeHumanWaitReason,
  filterReviewTasksByDisposition,
  formatReviewQueueSubbreakdown,
  getTaskQueueDisposition,
  isLeadLaneCoordinationContainer,
  isSchedulerWakeStatus,
  isTaskExecutionHeld,
  isTaskWaitingForHuman,
  normalizeStringArray,
  readBooleanFlag,
  readStringValue,
  resolveReviewQueueEmptyLabel
} from '../web/src/review/reviewQueue.js'
import {
  isLeadLaneCoordinationContainer as serverIsLeadLaneCoordinationContainer,
  isSchedulerWakeStatus as serverIsSchedulerWakeStatus,
  isTaskWaitingForHuman as serverIsTaskWaitingForHuman
} from '../src/core/task-visibility.js'
import {
  normalizeStringArray as serverNormalizeStringArray,
  readBooleanFlag as serverReadBooleanFlag,
  readStringValue as serverReadStringValue
} from '../src/core/metadata-utils.js'

function createTask(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: 'test-task-1',
    listId: 'list-1',
    title: 'Test task',
    status: 'ready_for_qa',
    priority: 1,
    complexity: 1,
    createdAt: '2026-10-30T00:00:00.000Z',
    updatedAt: '2026-10-30T00:00:00.000Z',
    dependsOn: [],
    blockedBy: [],
    isReady: true,
    ...overrides
  }
}

test('parity: client metadata utils exactly match server metadata-utils across edge cases', () => {
  const testValues = [
    undefined,
    null,
    true,
    false,
    'true',
    'false',
    'TRUE',
    'FALSE',
    ' true ',
    '1',
    '0',
    1,
    0,
    '',
    '   ',
    'hello',
    ' hello ',
    ['a', ' b ', '', '  ', 123, null]
  ]

  for (const v of testValues) {
    assert.equal(
      readBooleanFlag(v),
      serverReadBooleanFlag(v),
      `readBooleanFlag mismatch for ${JSON.stringify(v)}`
    )
    assert.equal(
      readStringValue(v),
      serverReadStringValue(v),
      `readStringValue mismatch for ${JSON.stringify(v)}`
    )
    assert.deepEqual(
      normalizeStringArray(v),
      serverNormalizeStringArray(v),
      `normalizeStringArray mismatch for ${JSON.stringify(v)}`
    )
  }
})

test('parity: client isTaskWaitingForHuman matches server implementation across metadata shapes', () => {
  const cases: Array<Record<string, unknown> | undefined> = [
    undefined,
    {},
    { randomKey: 'val' },
    { waitingForHumanReason: 'Waiting for sign-off' },
    { waitingForHumanApprovalId: 'appr-1234' },
    { activityState: 'waiting_for_human' },
    { requiredActor: 'operator' },
    { blockedReason: 'awaiting_operator' },
    { activityState: 'running', requiredActor: 'agent' },
    // Edge cases: padded strings must match server behavior exactly
    { activityState: ' waiting_for_human ' },
    { requiredActor: ' operator ' },
    { blockedReason: ' awaiting_operator ' },
    { waitingForHumanReason: '   ' }
  ]

  for (const metadata of cases) {
    const clientResult = isTaskWaitingForHuman(metadata)
    const serverResult = serverIsTaskWaitingForHuman(metadata)
    assert.equal(
      clientResult,
      serverResult,
      `Mismatch for metadata: ${JSON.stringify(metadata)} (client: ${clientResult}, server: ${serverResult})`
    )
  }
})

test('describeHumanWaitReason formats specific reasons for all human wait variants', () => {
  assert.equal(
    describeHumanWaitReason({ waitingForHumanReason: 'Decision needed' }),
    'Decision needed'
  )
  assert.equal(
    describeHumanWaitReason({ waitingForHumanApprovalId: 'appr-99' }),
    'Pending operator approval: appr-99'
  )
  assert.equal(
    describeHumanWaitReason({ activityState: 'waiting_for_human' }),
    'Agent is waiting for operator input'
  )
  assert.equal(
    describeHumanWaitReason({ requiredActor: 'operator' }),
    'Requires operator action'
  )
  assert.equal(
    describeHumanWaitReason({ blockedReason: 'awaiting_operator' }),
    'Blocked awaiting operator decision'
  )
})

test('parity: client isSchedulerWakeStatus exactly mirrors server isSchedulerWakeStatus across all task statuses', () => {
  const allStatuses = [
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

  for (const status of allStatuses) {
    const clientVal = isSchedulerWakeStatus(status)
    const serverVal = serverIsSchedulerWakeStatus(status as any)
    assert.equal(
      clientVal,
      serverVal,
      `isSchedulerWakeStatus mismatch for status: ${status} (client: ${clientVal}, server: ${serverVal})`
    )
  }
})

test('parity: client isLeadLaneCoordinationContainer mirrors server implementation', () => {
  const cases: TaskNode[] = [
    createTask({ status: 'ready_for_qa' }),
    createTask({ status: 'ready_for_qa', metadata: { isSummaryTask: true } }),
    createTask({ status: 'ready_for_qa', metadata: { summaryTask: true } }),
    createTask({ status: 'ready_for_qa', metadata: { executionReady: false } }),
    createTask({ status: 'ready_for_qa', metadata: { portfolio: { lane: 'parked' } } }),
    createTask({ status: 'ready_for_qa', metadata: { portfolio: { lane: 'backlog' } } }),
    createTask({ status: 'ready_for_qa', metadata: { requiredRoles: ['lead'] } }),
    createTask({ status: 'ready', metadata: { backlogDecision: { outcome: 'held' } } }),
    // Blocked tasks are handled via blockedBy, server returns false because blocked takes scheduling priority
    createTask({ status: 'ready_for_qa', blockedBy: ['dep-1'], metadata: { isSummaryTask: true } }),
    // QA counterexample: tested status with executionReady: false is a coordination container on both
    createTask({ status: 'tested', blockedBy: [], metadata: { executionReady: false } }),
    createTask({ status: 'tested', metadata: { isSummaryTask: true } }),
    createTask({ status: 'tested', metadata: { requiredRoles: ['lead'] } }),
    // All scheduler wake statuses with coordination metadata return true on both client and server
    createTask({ status: 'ready', metadata: { isSummaryTask: true } }),
    createTask({ status: 'tested', metadata: { isSummaryTask: true } }),
    createTask({ status: 'ready_for_review', metadata: { isSummaryTask: true } }),
    createTask({ status: 'ready_for_qa', metadata: { isSummaryTask: true } }),
    createTask({ status: 'changes_required', metadata: { isSummaryTask: true } }),
    createTask({ status: 'qa_failed', metadata: { isSummaryTask: true } }),
    // Non-wake statuses return false on both client and server even if coordination metadata is set
    createTask({ status: 'draft', metadata: { isSummaryTask: true } }),
    createTask({ status: 'in_progress', metadata: { isSummaryTask: true } }),
    createTask({ status: 'blocked', metadata: { isSummaryTask: true } }),
    createTask({ status: 'review_in_progress', metadata: { isSummaryTask: true } }),
    createTask({ status: 'qa_in_progress', metadata: { isSummaryTask: true } }),
    createTask({ status: 'done', metadata: { isSummaryTask: true } }),
    createTask({ status: 'cancelled', metadata: { isSummaryTask: true } }),
    // Unapproved summary child plans
    createTask({ status: 'ready', metadata: { parentSummaryTaskId: 'p1', executionReady: false } }),
    createTask({ status: 'ready', metadata: { parentSummaryTaskId: 'p1', planStatus: 'approved' } }),
    // Role recognition parity: unrecognized roles do not match lead
    createTask({ status: 'ready_for_qa', metadata: { requiredRoles: ['unknown_role'] } }),
    // Implementation handoff evidence overrides backlogDecision outcome: 'held'
    createTask({
      status: 'ready',
      metadata: { backlogDecision: { outcome: 'held' }, reviewInstructions: 'Review needed' }
    }),
    createTask({
      status: 'ready',
      metadata: { backlogDecision: { outcome: 'held' }, handoff: { summary: 'Done implementation' } }
    }),
    createTask({
      status: 'ready',
      metadata: { backlogDecision: { outcome: 'held' }, handoff: { changedFiles: ['file.ts'] } }
    }),
    // Edge cases from Finding 8a72c57e: non-canonical metadata values (numeric, uppercase, padded)
    createTask({ status: 'ready_for_qa', metadata: { executionReady: 0 } }),
    createTask({ status: 'ready_for_qa', metadata: { executionReady: 1 } }),
    createTask({ status: 'ready_for_qa', metadata: { isSummaryTask: 'TRUE' } }),
    createTask({ status: 'ready_for_qa', metadata: { isSummaryTask: 'true' } }),
    createTask({ status: 'ready_for_qa', metadata: { requiredRoles: [' lead '] } }),
    createTask({ status: 'ready', metadata: { backlogDecision: { outcome: ' held ' } } })
  ]

  for (const task of cases) {
    const clientResult = isLeadLaneCoordinationContainer(task)
    const serverResult = serverIsLeadLaneCoordinationContainer(task as any)
    assert.equal(
      clientResult,
      serverResult,
      `Mismatch for task ${task.id} (client: ${clientResult}, server: ${serverResult})`
    )
  }
})

test('top-level isSummaryTask is recognized as coordination container in getTaskQueueDisposition even if metadata is absent', () => {
  const taskWithTopLevelOnly = createTask({
    id: 'top-level-summary',
    status: 'ready_for_qa',
    isSummaryTask: true
  })
  const disp = getTaskQueueDisposition(taskWithTopLevelOnly)
  assert.equal(disp.type, 'coordination')
  assert.equal(disp.label, 'Coordination container')
})

test('releaseClaimPolicy parity: release mode gates only initial ready status, not review or QA', () => {
  // ready_for_qa in selective mode without allow_early is NOT held (only ready is gated by release mode)
  const qaSelective = createTask({
    id: 'qa-selective',
    status: 'ready_for_qa',
    releaseExecutionMode: 'selective',
    releaseExecution: 'inherit'
  })
  assert.equal(isTaskExecutionHeld(qaSelective).held, false)
  assert.equal(getTaskQueueDisposition(qaSelective).type, 'unheld')

  // ready_for_qa in planning_only mode without allow_early is NOT held
  const qaPlanning = createTask({
    id: 'qa-planning',
    status: 'ready_for_qa',
    releaseExecutionMode: 'planning_only',
    releaseExecution: null
  })
  assert.equal(isTaskExecutionHeld(qaPlanning).held, false)
  assert.equal(getTaskQueueDisposition(qaPlanning).type, 'unheld')

  // ready status IS gated by release execution mode
  const readyPlanning = createTask({
    id: 'ready-planning',
    status: 'ready',
    releaseExecutionMode: 'planning_only',
    releaseExecution: null
  })
  assert.equal(isTaskExecutionHeld(readyPlanning).held, true)
  assert.equal(getTaskQueueDisposition(readyPlanning).type, 'held')
  assert.equal(getTaskQueueDisposition(readyPlanning).reason, 'Release is in planning-only mode; execution is held.')

  const readySelective = createTask({
    id: 'ready-selective',
    status: 'ready',
    releaseExecutionMode: 'selective',
    releaseExecution: 'inherit'
  })
  assert.equal(isTaskExecutionHeld(readySelective).held, true)
  assert.equal(getTaskQueueDisposition(readySelective).type, 'held')
  assert.equal(getTaskQueueDisposition(readySelective).reason, 'Release is in selective mode; task is not marked allow_early.')

  // ready status with allow_early in selective mode is NOT held
  const readyAllowEarly = createTask({
    id: 'ready-allow-early',
    status: 'ready',
    releaseExecutionMode: 'selective',
    releaseExecution: 'allow_early'
  })
  assert.equal(isTaskExecutionHeld(readyAllowEarly).held, false)
})

test('real graph shape for held QA task preserves explicit hold reason', () => {
  // Under task-graph-records.ts:1303, non-ready statuses receive releaseDispatch: { eligible: true }
  const realGraphHeldTask = createTask({
    id: 'real-held-qa',
    status: 'ready_for_qa',
    releaseExecution: 'hold',
    releaseDispatch: {
      eligible: true
    }
  })

  const heldCheck = isTaskExecutionHeld(realGraphHeldTask)
  assert.equal(heldCheck.held, true)
  assert.equal(heldCheck.reason, DEFAULT_HELD_REASON)

  const disp = getTaskQueueDisposition(realGraphHeldTask)
  assert.equal(disp.type, 'held')
  assert.equal(disp.label, 'Execution held')
  assert.equal(disp.reason, 'Explicit execution hold (releaseExecution: hold)')
})

test('claimed tasks in progress are labeled claimed without fabricating queue availability', () => {
  const underReview = createTask({
    id: 'task-review-in-progress',
    status: 'review_in_progress',
    releaseExecution: 'hold' // Hold does not pull back claimed work
  })
  const reviewDisp = getTaskQueueDisposition(underReview)
  assert.equal(reviewDisp.type, 'claimed')
  assert.equal(reviewDisp.label, 'Claimed')
  assert.equal(reviewDisp.reason, DEFAULT_CLAIMED_REASON)

  const underQa = createTask({
    id: 'task-qa-in-progress',
    status: 'qa_in_progress'
  })
  const qaDisp = getTaskQueueDisposition(underQa)
  assert.equal(qaDisp.type, 'claimed')
  assert.equal(qaDisp.label, 'Claimed')
})

test('tasks with blockedBy are classified as blocked rather than unheld', () => {
  const blockedTask = createTask({
    id: 'task-with-deps',
    status: 'ready_for_qa',
    blockedBy: ['dep-task-1', 'dep-task-2']
  })

  const disp = getTaskQueueDisposition(blockedTask)
  assert.equal(disp.type, 'blocked')
  assert.equal(disp.label, 'Blocked')
  assert.equal(disp.reason, 'Blocked by 2 unresolved dependencies')
})

test('residual unheld task is non-committal and does not fabricate queue availability', () => {
  const unheldTask = createTask({
    id: 'unheld-qa-1',
    status: 'ready_for_qa'
  })

  const disp = getTaskQueueDisposition(unheldTask)
  assert.equal(disp.type, 'unheld')
  assert.equal(disp.label, 'No known hold')
  assert.equal(disp.reason, DEFAULT_UNHELD_REASON)
  assert.equal(disp.isActionable, false)
})

test('resolveReviewQueueEmptyLabel displays emptyLabel when total is 0 even if search query is set', () => {
  // Regression case: query entered, queue empty (total 0) -> must show emptyLabel
  assert.equal(
    resolveReviewQueueEmptyLabel('test', 'all', 0, 'No tasks awaiting QA.'),
    'No tasks awaiting QA.'
  )
  // Query entered, matching 0 but total queue has 5 tasks -> must show 'No matching tasks in this queue.'
  assert.equal(
    resolveReviewQueueEmptyLabel('test', 'all', 5, 'No tasks awaiting QA.'),
    'No matching tasks in this queue.'
  )
  // Filter active, total 0 -> must show emptyLabel
  assert.equal(
    resolveReviewQueueEmptyLabel('', 'held', 0, 'No tasks awaiting QA.'),
    'No tasks awaiting QA.'
  )
})

test('formatReviewQueueSubbreakdown formats parts with proper separator and no leading separator when unheld/claimed are zero', () => {
  const auditCase = computeReviewQueueBreakdown([
    ...Array.from({ length: 33 }, (_, i) =>
      createTask({ id: `held-${i}`, status: 'ready_for_qa', releaseExecution: 'hold' })
    ),
    createTask({ id: 'human-1', status: 'ready_for_qa', metadata: { waitingForHumanReason: 'Input' } })
  ])
  assert.equal(formatReviewQueueSubbreakdown(auditCase), '33 held · 1 human')

  const unheldAndClaimed = computeReviewQueueBreakdown([
    createTask({ id: 'unheld-1', status: 'ready_for_qa' }),
    createTask({ id: 'claimed-1', status: 'qa_in_progress' })
  ])
  assert.equal(formatReviewQueueSubbreakdown(unheldAndClaimed), '1 no hold · 1 claimed')

  const empty = computeReviewQueueBreakdown([])
  assert.equal(formatReviewQueueSubbreakdown(empty), '')
})

test('mixed queue counts correctly aggregate totals and categories matching audit inventory', () => {
  const tasks: TaskNode[] = [
    // 1 unheld leaf
    createTask({ id: 'unheld-1', status: 'ready_for_qa' }),
    // 33 held tasks with real graph projection shape
    ...Array.from({ length: 33 }, (_, i) =>
      createTask({
        id: `held-${i + 1}`,
        status: 'ready_for_qa',
        releaseExecution: 'hold',
        releaseDispatch: { eligible: true }
      })
    ),
    // 1 task awaiting human input
    createTask({
      id: 'human-1',
      status: 'ready_for_qa',
      metadata: { waitingForHumanReason: 'Need operator sign-off' }
    }),
    // 2 coordination containers
    createTask({ id: 'summary-1', status: 'ready_for_qa', metadata: { isSummaryTask: true } }),
    createTask({ id: 'summary-2', status: 'ready_for_qa', metadata: { summaryTask: true } })
  ]

  assert.equal(tasks.length, 37)

  const breakdown = computeReviewQueueBreakdown(tasks)
  assert.equal(breakdown.total, 37)
  assert.equal(breakdown.unheld, 1)
  assert.equal(breakdown.held, 33)
  assert.equal(breakdown.waitingHuman, 1)
  assert.equal(breakdown.coordination, 2)
  assert.equal(breakdown.claimed, 0)
  assert.equal(breakdown.blocked, 0)
})

test('disposition filtering isolates unheld, held, and coordination/human sets without mutating array', () => {
  const unheld = createTask({ id: 'unheld-1' })
  const held = createTask({ id: 'held-1', releaseExecution: 'hold' })
  const human = createTask({ id: 'human-1', metadata: { waitingForHumanApprovalId: 'appr-1' } })
  const summary = createTask({ id: 'sum-1', metadata: { isSummaryTask: true } })

  const all = [unheld, held, human, summary]

  const filteredAll = filterReviewTasksByDisposition(all, 'all')
  assert.deepEqual(filteredAll.map((t) => t.id), ['unheld-1', 'held-1', 'human-1', 'sum-1'])

  const filteredUnheld = filterReviewTasksByDisposition(all, 'unheld')
  assert.deepEqual(filteredUnheld.map((t) => t.id), ['unheld-1'])

  const filteredHeld = filterReviewTasksByDisposition(all, 'held')
  assert.deepEqual(filteredHeld.map((t) => t.id), ['held-1'])

  const filteredCoordHuman = filterReviewTasksByDisposition(all, 'coordination_human')
  assert.deepEqual(filteredCoordHuman.map((t) => t.id), ['human-1', 'sum-1'])
})

test('scope changes update breakdown calculations when filtering tasks by workspace', () => {
  const ws1Tasks = [
    createTask({ id: 'ws1-unheld', workspaceId: 'ws-1' }),
    createTask({ id: 'ws1-held-1', workspaceId: 'ws-1', releaseExecution: 'hold' }),
    createTask({ id: 'ws1-held-2', workspaceId: 'ws-1', releaseExecution: 'hold' })
  ]

  const ws2Tasks = [
    createTask({ id: 'ws2-held-1', workspaceId: 'ws-2', releaseExecution: 'hold' }),
    createTask({ id: 'ws2-human', workspaceId: 'ws-2', metadata: { waitingForHumanReason: 'Input needed' } }),
    createTask({ id: 'ws2-sum', workspaceId: 'ws-2', metadata: { isSummaryTask: true } })
  ]

  const allTasks = [...ws1Tasks, ...ws2Tasks]

  // Global scope
  const globalBreakdown = computeReviewQueueBreakdown(allTasks)
  assert.equal(globalBreakdown.total, 6)
  assert.equal(globalBreakdown.unheld, 1)
  assert.equal(globalBreakdown.held, 3)
  assert.equal(globalBreakdown.waitingHuman, 1)
  assert.equal(globalBreakdown.coordination, 1)

  // Scope to Workspace 1
  const ws1Filtered = allTasks.filter((t) => t.workspaceId === 'ws-1')
  const ws1Breakdown = computeReviewQueueBreakdown(ws1Filtered)
  assert.equal(ws1Breakdown.total, 3)
  assert.equal(ws1Breakdown.unheld, 1)
  assert.equal(ws1Breakdown.held, 2)
  assert.equal(ws1Breakdown.waitingHuman, 0)
  assert.equal(ws1Breakdown.coordination, 0)

  // Scope to Workspace 2
  const ws2Filtered = allTasks.filter((t) => t.workspaceId === 'ws-2')
  const ws2Breakdown = computeReviewQueueBreakdown(ws2Filtered)
  assert.equal(ws2Breakdown.total, 3)
  assert.equal(ws2Breakdown.unheld, 0)
  assert.equal(ws2Breakdown.held, 1)
  assert.equal(ws2Breakdown.waitingHuman, 1)
  assert.equal(ws2Breakdown.coordination, 1)
})

test('overlapping dispositions preserve both explicit release hold and secondary wait/coordination states', () => {
  // Case A: held AND waiting for human
  const heldAndHuman = createTask({
    id: 'held-human-1',
    status: 'ready_for_qa',
    releaseExecution: 'hold',
    metadata: {
      waitingForHumanReason: 'Requires security approval'
    }
  })
  const dispA = getTaskQueueDisposition(heldAndHuman)
  assert.equal(dispA.isHeld, true)
  assert.equal(dispA.isWaitingHuman, true)
  assert.equal(dispA.isCoordination, false)
  assert.equal(dispA.type, 'held')
  assert.equal(dispA.label, 'Execution held · Awaiting human')
  assert.ok(dispA.reason.includes('Explicit execution hold'))
  assert.ok(dispA.reason.includes('Requires security approval'))

  // Case B: held AND coordination container
  const heldAndCoord = createTask({
    id: 'held-coord-1',
    status: 'ready_for_qa',
    releaseExecution: 'hold',
    metadata: {
      isSummaryTask: true
    }
  })
  const dispB = getTaskQueueDisposition(heldAndCoord)
  assert.equal(dispB.isHeld, true)
  assert.equal(dispB.isCoordination, true)
  assert.equal(dispB.isWaitingHuman, false)
  assert.equal(dispB.type, 'held')
  assert.equal(dispB.label, 'Execution held · Coordination container')
  assert.ok(dispB.reason.includes('Explicit execution hold'))
  assert.ok(dispB.reason.includes('Lead-only coordination container'))

  // Case C: breakdown counting counts both facets without hiding the hold
  const breakdown = computeReviewQueueBreakdown([heldAndHuman, heldAndCoord])
  assert.equal(breakdown.total, 2)
  assert.equal(breakdown.held, 2)
  assert.equal(breakdown.waitingHuman, 1)
  assert.equal(breakdown.coordination, 1)
  assert.equal(breakdown.unheld, 0)

  // Case D: filterReviewTasksByDisposition includes overlapping items in both filters
  const heldFiltered = filterReviewTasksByDisposition([heldAndHuman, heldAndCoord], 'held')
  assert.equal(heldFiltered.length, 2)

  const coordHumanFiltered = filterReviewTasksByDisposition([heldAndHuman, heldAndCoord], 'coordination_human')
  assert.equal(coordHumanFiltered.length, 2)
})

test('no-hold tooltip and disposition explicitly leaves broader eligibility and pause unverified', () => {
  const unheldTask = createTask({ status: 'ready_for_qa' })
  const disp = getTaskQueueDisposition(unheldTask)
  assert.equal(disp.type, 'unheld')
  assert.equal(disp.label, 'No known hold')
  assert.equal(disp.reason, DEFAULT_UNHELD_REASON)
  assert.ok(disp.reason.includes('broader execution eligibility and pause states remain unverified'))
  assert.ok(!disp.reason.includes('operator pause recorded'))
})
