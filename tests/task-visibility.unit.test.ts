import test from 'node:test'
import assert from 'node:assert/strict'
import {
  listActionableTasksByStatusFromGraph,
  occupiedAgentIdsFromGraph,
  occupiedAgentIdsForDispatchFromGraph,
  activeAgentIdsFromRoster,
  sortTasksForPullOrder,
  buildDependentCountMap,
  buildTaskCriticalityMap,
  describeTaskCriticalityDiagnostic,
  resolveTaskMilestoneScopeKey,
  buildActiveSummaryTaskIdSet,
  taskBelongsToActiveSummary,
  isReviewOrQaBottleneckStatus,
  isSchedulerWakeStatus,
  isLeadLaneCoordinationContainer,
  isNonLeadExecutableTaskForAssignment,
  describeReadyImplementationRoleMismatch,
  compareTasksCriticalityRank,
  compareTasksForPullOrder
} from '../src/core/task-visibility.js'
import { buildWorkspaceQueueContext, rankAndFenceTasksForAgent } from '../src/core/brief-queue-policy.js'
import { buildIdleWakeAssignmentMetadata } from '../src/core/scheduler-assignment.js'

function task(partial: Record<string, unknown> = {}): any {
  return {
    id: 'task',
    title: 'task',
    status: 'ready',
    priority: 2,
    complexity: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
    blockedBy: [],
    dependsOn: [],
    metadata: {},
    ...partial
  }
}

function graph(tasks: any[], dependencies: any[] = []): any {
  return { tasks, dependencies }
}

test('listActionableTasksByStatusFromGraph: top-level assignedAgentId pin hides ready task from other agents', () => {
  const pinned = task({ id: 'p', metadata: { requiredRoles: ['dev'], assignedAgentId: 'agent-A' } })
  const g = graph([pinned])
  const activeAgentIds = new Set(['agent-A', 'agent-B'])

  const forB = listActionableTasksByStatusFromGraph(g, ['dev'], 'ready', 'agent-B', 20, activeAgentIds)
  assert.equal(forB.length, 0, 'agent B must not see a task pinned to live agent A')

  const forA = listActionableTasksByStatusFromGraph(g, ['dev'], 'ready', 'agent-A', 20, activeAgentIds)
  assert.equal(forA.length, 1, 'pinned agent A still sees its own task')
})

test('ready lead backlog checkpoints keep their explicit lead lane without exempting other non-implementation ready work', () => {
  assert.equal(describeReadyImplementationRoleMismatch(task({
    status: 'ready',
    metadata: { kind: 'ready_backlog_checkpoint', requiredRoles: ['lead'] }
  })), null)
  assert.match(describeReadyImplementationRoleMismatch(task({
    status: 'ready',
    metadata: { requiredRoles: ['qa'] }
  })) || '', /ready is an implementation stage/)
  assert.match(describeReadyImplementationRoleMismatch(task({
    status: 'ready',
    metadata: { kind: 'ready_backlog_checkpoint', requiredRoles: ['lead', 'qa'] }
  })) || '', /ready is an implementation stage/)
})

test('listActionableTasksByStatusFromGraph: routing.assignedAgentId also pins', () => {
  const pinned = task({ id: 'p', metadata: { requiredRoles: ['dev'], routing: { assignedAgentId: 'agent-A' } } })
  const g = graph([pinned])
  const forB = listActionableTasksByStatusFromGraph(g, ['dev'], 'ready', 'agent-B', 20, new Set(['agent-A', 'agent-B']))
  assert.equal(forB.length, 0, 'routing-pinned task hidden from agent B')
})

test('listActionableTasksByStatusFromGraph: pin releases when targeted agent is not live', () => {
  const pinned = task({ id: 'p', metadata: { requiredRoles: ['dev'], assignedAgentId: 'agent-A' } })
  const g = graph([pinned])
  // agent-A absent from the active set => treated as released
  const forB = listActionableTasksByStatusFromGraph(g, ['dev'], 'ready', 'agent-B', 20, new Set(['agent-B']))
  assert.equal(forB.length, 1, 'a dead/stale pin must become pullable by other role-eligible agents')
})

test('listActionableTasksByStatusFromGraph: implementer cannot pull their own review stage', () => {
  const review = task({
    id: 'review',
    status: 'ready_for_review',
    metadata: {
      requiredRoles: ['reviewer'],
      assignedAgentId: 'agent-A',
      lastImplementerAgentId: 'agent-A'
    }
  })
  const g = graph([review])

  const forImplementer = listActionableTasksByStatusFromGraph(g, ['dev', 'reviewer'], 'ready_for_review', 'agent-A', 20, new Set(['agent-A', 'agent-B']))
  assert.equal(forImplementer.length, 0, 'direct pin cannot bypass implementer/reviewer SoD')

  const forReviewer = listActionableTasksByStatusFromGraph(g, ['reviewer'], 'ready_for_review', 'agent-B', 20, new Set(['agent-A', 'agent-B']))
  assert.equal(forReviewer.length, 1, 'distinct reviewer can still pull the task')
})

test('listActionableTasksByStatusFromGraph: reviewer cannot pull their own QA stage unless SoD is explicitly relaxed', () => {
  const qa = task({
    id: 'qa',
    status: 'ready_for_qa',
    metadata: {
      requiredRoles: ['qa'],
      assignedAgentId: 'agent-reviewer',
      lastReviewerAgentId: 'agent-reviewer'
    }
  })
  const relaxed = task({
    id: 'relaxed',
    status: 'ready_for_qa',
    metadata: {
      requiredRoles: ['qa'],
      assignedAgentId: 'agent-reviewer',
      lastReviewerAgentId: 'agent-reviewer',
      routing: { allowSodRelaxation: true }
    }
  })
  const g = graph([qa, relaxed])

  const forReviewerQa = listActionableTasksByStatusFromGraph(g, ['reviewer', 'qa'], 'ready_for_qa', 'agent-reviewer', 20, new Set(['agent-reviewer', 'agent-qa']))
  assert.deepEqual(forReviewerQa.map((entry: any) => entry.id), ['relaxed'])

  const forDistinctQa = listActionableTasksByStatusFromGraph(g, ['qa'], 'ready_for_qa', 'agent-qa', 20, new Set(['agent-reviewer', 'agent-qa']))
  assert.equal(forDistinctQa.some((entry: any) => entry.id === 'qa'), true, 'distinct QA can still pull the non-relaxed task')
})

test('listActionableTasksByStatusFromGraph: single live agent can see their own review and QA stages', () => {
  const review = task({
    id: 'single-review',
    status: 'ready_for_review',
    metadata: {
      requiredRoles: ['reviewer'],
      assignedAgentId: 'agent-solo',
      lastImplementerAgentId: 'agent-solo'
    }
  })
  const qa = task({
    id: 'single-qa',
    status: 'ready_for_qa',
    metadata: {
      requiredRoles: ['qa'],
      assignedAgentId: 'agent-solo',
      lastImplementerAgentId: 'agent-solo',
      lastReviewerAgentId: 'agent-solo'
    }
  })

  const activeAgentIds = new Set(['agent-solo'])
  const reviewTasks = listActionableTasksByStatusFromGraph(graph([review]), ['dev', 'reviewer', 'qa'], 'ready_for_review', 'agent-solo', 20, activeAgentIds)
  const qaTasks = listActionableTasksByStatusFromGraph(graph([qa]), ['dev', 'reviewer', 'qa'], 'ready_for_qa', 'agent-solo', 20, activeAgentIds)

  assert.deepEqual(reviewTasks.map((entry: any) => entry.id), ['single-review'])
  assert.deepEqual(qaTasks.map((entry: any) => entry.id), ['single-qa'])
})

test('listActionableTasksByStatusFromGraph: non-lead pull ignores summary, checkpoint, and held parked rows', () => {
  const summary = task({
    id: 'summary',
    metadata: {
      isSummaryTask: true,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['Coordinate child tasks.'],
      testPlan: ['Lead verifies children.']
    }
  })
  const checkpoint = task({
    id: 'checkpoint',
    metadata: {
      kind: 'ready_backlog_checkpoint',
      requiredRoles: ['dev'],
      acceptanceCriteria: ['Lead replenishes backlog.'],
      testPlan: ['Lead confirms ready supply.']
    }
  })
  const held = task({
    id: 'held',
    metadata: {
      requiredRoles: ['dev'],
      backlogDecision: { outcome: 'held', reasonCode: 'parked' },
      acceptanceCriteria: ['Wait for lead promotion.'],
      testPlan: ['Lead confirms promotion gate.']
    }
  })
  const parked = task({
    id: 'parked',
    metadata: {
      requiredRoles: ['dev'],
      portfolio: { lane: 'parked' },
      acceptanceCriteria: ['Wait for active sprint capacity.'],
      testPlan: ['Lead promotes when ready.']
    }
  })
  const executable = task({
    id: 'executable',
    metadata: {
      requiredRoles: ['dev'],
      acceptanceCriteria: ['Implement a concrete change.'],
      testPlan: ['Run focused test.']
    }
  })
  const leadOnly = task({
    id: 'leadOnly',
    metadata: {
      requiredRoles: ['lead'],
      acceptanceCriteria: ['Lead decomposes this container.'],
      testPlan: ['Lead verifies child tasks exist.']
    }
  })
  const g = graph([summary, checkpoint, held, parked, leadOnly, executable])

  const forDev = listActionableTasksByStatusFromGraph(g, ['dev'], 'ready', 'agent-dev', 20, new Set(['agent-dev']))
  assert.deepEqual(forDev.map((entry: any) => entry.id), ['executable'])
  assert.equal(isNonLeadExecutableTaskForAssignment(summary), false)
  assert.equal(isNonLeadExecutableTaskForAssignment(checkpoint), false)
  assert.equal(isNonLeadExecutableTaskForAssignment(held), false)
  assert.equal(isNonLeadExecutableTaskForAssignment(parked), false)
  assert.equal(isNonLeadExecutableTaskForAssignment(leadOnly), false)
  assert.equal(isNonLeadExecutableTaskForAssignment(executable), true)
  assert.equal(isLeadLaneCoordinationContainer(summary), true)
  assert.equal(isLeadLaneCoordinationContainer(held), true)
  assert.equal(isLeadLaneCoordinationContainer(parked), true)
  assert.equal(isLeadLaneCoordinationContainer(leadOnly), true)
  assert.equal(isLeadLaneCoordinationContainer(checkpoint), false)

  const forLead = listActionableTasksByStatusFromGraph(g, ['lead'], 'ready', 'agent-lead', 20, new Set(['agent-lead']))
  const leadIds = new Set(forLead.map((entry: any) => entry.id))
  assert.equal(leadIds.has('summary'), false)
  assert.equal(leadIds.has('held'), false)
  assert.equal(leadIds.has('parked'), false)
  assert.equal(leadIds.has('leadOnly'), false)
  assert.equal(leadIds.has('checkpoint'), true)
  assert.equal(leadIds.has('executable'), true)
})

test('lead-implemented regular task at ready_for_review is not a lead-lane container (832a8a5d repro)', () => {
  const review = task({
    id: 'lead-implemented',
    status: 'ready_for_review',
    metadata: {
      requiredRoles: ['dev'],
      acceptanceCriteria: ['Concrete executable change.'],
      testPlan: ['Focused test.'],
      lastImplementerAgentId: 'agent-lead',
      backlogDecision: { outcome: 'held', reasonCode: 'awaiting_lead_checkpoint' },
      leadDecompositionAction: { reasonCode: 'lead_lane_decomposition_required' }
    }
  })
  assert.equal(isLeadLaneCoordinationContainer(review), false, 'stale hold must not reclassify an implemented task')
  assert.equal(isNonLeadExecutableTaskForAssignment(review), true)

  const forReviewer = listActionableTasksByStatusFromGraph(graph([review]), ['reviewer'], 'ready_for_review', 'agent-reviewer', 20, new Set(['agent-lead', 'agent-reviewer']))
  assert.deepEqual(forReviewer.map((entry: any) => entry.id), ['lead-implemented'], 'distinct reviewer can pull the lead-implemented task')
})

test('summary child at ready_for_review with renewed lead-lane hold still routes to its pinned reviewer (a06ab34e repro)', () => {
  const review = task({
    id: 'summary-child',
    status: 'ready_for_review',
    metadata: {
      requiredRoles: ['dev'],
      acceptanceCriteria: ['Concrete executable change.'],
      testPlan: ['Focused test.'],
      parentTaskId: 'summary-parent',
      lastImplementerAgentId: 'agent-dev',
      execution: { inProgressSince: '2026-08-01T00:00:00.000Z' },
      assignedAgentId: 'agent-reviewer',
      backlogDecision: { outcome: 'held', reasonCode: 'lead_lane_decomposition_required' },
      leadDecompositionAction: { reasonCode: 'lead_lane_decomposition_required' }
    }
  })
  assert.equal(isLeadLaneCoordinationContainer(review), false)
  assert.equal(isNonLeadExecutableTaskForAssignment(review), true)

  const forReviewer = listActionableTasksByStatusFromGraph(graph([review]), ['reviewer'], 'ready_for_review', 'agent-reviewer', 20, new Set(['agent-dev', 'agent-reviewer']))
  assert.deepEqual(forReviewer.map((entry: any) => entry.id), ['summary-child'], 'parentTaskId alone must not make a coordination container')
})

test('stale backlog hold is ignored on a ready task with execution evidence, kept without it', () => {
  const returned = task({
    id: 'returned',
    status: 'ready',
    metadata: {
      requiredRoles: ['dev'],
      acceptanceCriteria: ['Concrete executable change.'],
      testPlan: ['Focused test.'],
      lastImplementerAgentId: 'agent-dev',
      backlogDecision: { outcome: 'held', reasonCode: 'awaiting_lead_checkpoint' }
    }
  })
  const untouched = task({
    id: 'untouched',
    status: 'ready',
    metadata: {
      requiredRoles: ['dev'],
      backlogDecision: { outcome: 'held', reasonCode: 'awaiting_lead_checkpoint' }
    }
  })
  const inProgressEvidence = task({
    id: 'in-progress-evidence',
    status: 'ready',
    metadata: {
      requiredRoles: ['dev'],
      execution: { inProgressSince: '2026-08-01T00:00:00.000Z' },
      backlogDecision: { outcome: 'held', reasonCode: 'assigned_not_claimed_retry_exhausted' }
    }
  })
  assert.equal(isLeadLaneCoordinationContainer(returned), false, 'implementer evidence proves ordinary executable')
  assert.equal(isLeadLaneCoordinationContainer(inProgressEvidence), false, 'inProgressSince proves ordinary executable')
  assert.equal(isLeadLaneCoordinationContainer(untouched), true, 'pre-execution hold still classifies as container')
})

test('genuine summary and lead-only containers stay excluded even with execution evidence', () => {
  const summaryWithEvidence = task({
    id: 'summary-evidence',
    status: 'ready_for_review',
    metadata: {
      isSummaryTask: true,
      lastImplementerAgentId: 'agent-lead'
    }
  })
  const leadOnlyWithEvidence = task({
    id: 'lead-only-evidence',
    status: 'ready',
    metadata: {
      requiredRoles: ['lead'],
      lastImplementerAgentId: 'agent-lead'
    }
  })
  const notReleased = task({
    id: 'not-released',
    status: 'ready',
    metadata: {
      executionReady: false,
      lastImplementerAgentId: 'agent-dev'
    }
  })
  assert.equal(isLeadLaneCoordinationContainer(summaryWithEvidence), true)
  assert.equal(isLeadLaneCoordinationContainer(leadOnlyWithEvidence), true)
  assert.equal(isLeadLaneCoordinationContainer(notReleased), true)
  assert.equal(isNonLeadExecutableTaskForAssignment(summaryWithEvidence), false)
  assert.equal(isNonLeadExecutableTaskForAssignment(leadOnlyWithEvidence), false)
})

test('occupiedAgentIdsFromGraph collects agents on active-work statuses only', () => {
  const g = graph([
    task({ id: '1', status: 'in_progress', metadata: { assignedAgentId: 'busy' } }),
    task({ id: '2', status: 'ready', metadata: { assignedAgentId: 'idle' } })
  ])
  const occupied = occupiedAgentIdsFromGraph(g)
  assert.ok(occupied.has('busy'))
  assert.equal(occupied.has('idle'), false)
})

test('dispatch availability excludes only explicit held claims while generic occupancy preserves them', () => {
  const tasks = ['in_progress', 'review_in_progress', 'qa_in_progress'].map((status, index) =>
    task({ id: `held-${index}`, status, releaseExecution: 'hold', metadata: { assignedAgentId: `held-${index}` } }))
  tasks.push(task({ id: 'normal', status: 'in_progress', metadata: { assignedAgentId: 'normal' } }))
  tasks.push(task({ id: 'mixed-held', status: 'qa_in_progress', releaseExecution: 'hold', metadata: { assignedAgentId: 'mixed' } }))
  tasks.push(task({ id: 'mixed-live', status: 'review_in_progress', metadata: { assignedAgentId: 'mixed' } }))
  tasks.push(task({ id: 'not-explicit', status: 'in_progress', metadata: { assignedAgentId: 'not-explicit', executionReady: false } }))
  const g = graph(tasks)
  const before = JSON.stringify(g)
  assert.deepEqual([...occupiedAgentIdsForDispatchFromGraph(g)].sort(), ['mixed', 'normal', 'not-explicit'])
  for (let index = 0; index < 3; index++) assert.equal(occupiedAgentIdsFromGraph(g).has(`held-${index}`), true)
  assert.equal(JSON.stringify(g), before, 'availability does not release a hold or clear ownership')
})

test('activeAgentIdsFromRoster keeps only live agents', () => {
  const ids = activeAgentIdsFromRoster([
    { id: 'live', isLive: true } as any,
    { id: 'dead', isLive: false } as any
  ])
  assert.ok(ids.has('live'))
  assert.equal(ids.has('dead'), false)
})

test('sortTasksForPullOrder orders by priority then critical path', () => {
  const high = task({ id: 'high', priority: 0 })
  const lowCritical = task({ id: 'lowCritical', priority: 3 })
  const lowPlain = task({ id: 'lowPlain', priority: 3 })
  // lowCritical is depended on by lowPlain -> it is critical-path
  const g = graph([lowPlain, lowCritical, high], [{ taskId: 'lowPlain', dependsOnTaskId: 'lowCritical' }])
  const ordered = sortTasksForPullOrder(g, g.tasks).map((t: any) => t.id)
  assert.equal(ordered[0], 'high', 'highest priority (0) first')
  assert.ok(ordered.indexOf('lowCritical') < ordered.indexOf('lowPlain'), 'critical-path task ranks above its dependent at equal priority')
})

test('sortTasksForPullOrder prefers active sprint work over older generic backlog at equal priority', () => {
  const summary = task({ id: 'summary', status: 'ready', metadata: { isSummaryTask: true } })
  // sprintChild belongs to the active summary; genericOld is loose backlog updated earlier.
  const sprintChild = task({ id: 'sprintChild', priority: 2, updatedAt: '2026-02-01T00:00:00.000Z', metadata: { summaryTaskId: 'summary' } })
  const genericOld = task({ id: 'genericOld', priority: 2, updatedAt: '2026-01-01T00:00:00.000Z', metadata: {} })
  const g = graph([genericOld, sprintChild, summary])
  const ordered = sortTasksForPullOrder(g, g.tasks).map((t: any) => t.id)
  assert.ok(
    ordered.indexOf('sprintChild') < ordered.indexOf('genericOld'),
    'active-sprint child ranks above older generic backlog of equal priority'
  )
})

test('sortTasksForPullOrder falls back to age when no active summary exists (no regression)', () => {
  const older = task({ id: 'older', priority: 2, updatedAt: '2026-01-01T00:00:00.000Z' })
  const newer = task({ id: 'newer', priority: 2, updatedAt: '2026-02-01T00:00:00.000Z' })
  const g = graph([newer, older])
  const ordered = sortTasksForPullOrder(g, g.tasks).map((t: any) => t.id)
  assert.deepEqual(ordered, ['older', 'newer'], 'older generic backlog still surfaces first when no sprint context')
})

test('buildActiveSummaryTaskIdSet excludes done/cancelled summaries', () => {
  const activeSummary = task({ id: 'active', status: 'ready', metadata: { summaryTask: true } })
  const doneSummary = task({ id: 'done', status: 'done', metadata: { isSummaryTask: true } })
  const g = graph([activeSummary, doneSummary])
  const set = buildActiveSummaryTaskIdSet(g)
  assert.equal(set.has('active'), true)
  assert.equal(set.has('done'), false)
})

test('taskBelongsToActiveSummary matches summaryTaskId or parentTaskId', () => {
  const set = new Set(['s1'])
  assert.equal(taskBelongsToActiveSummary(task({ metadata: { summaryTaskId: 's1' } }), set), true)
  assert.equal(taskBelongsToActiveSummary(task({ metadata: { parentTaskId: 's1' } }), set), true)
  assert.equal(taskBelongsToActiveSummary(task({ metadata: { summaryTaskId: 'other' } }), set), false)
  assert.equal(taskBelongsToActiveSummary(task({ metadata: {} }), set), false)
})

test('buildDependentCountMap counts dependents', () => {
  const g = graph([], [{ taskId: 'a', dependsOnTaskId: 'x' }, { taskId: 'b', dependsOnTaskId: 'x' }])
  assert.equal(buildDependentCountMap(g).get('x'), 2)
})

test('status predicates', () => {
  assert.equal(isReviewOrQaBottleneckStatus('ready_for_review'), true)
  assert.equal(isReviewOrQaBottleneckStatus('ready'), false)
  assert.equal(isSchedulerWakeStatus('changes_required'), true)
  assert.equal(isSchedulerWakeStatus('in_progress'), false)
})

test('listActionableTasksByStatusFromGraph: ready_for_qa task with explicit assignedAgentId surfaces for assignee', () => {
  const qaTask = task({
    id: 'assigned-qa',
    status: 'ready_for_qa',
    metadata: {
      requiredRoles: ['qa'],
      assignedAgentId: 'qa-agent-1',
      lastImplementerAgentId: 'dev-agent-1',
      lastReviewerAgentId: 'rev-agent-1'
    }
  })
  const activeAgentIds = new Set(['qa-agent-1', 'dev-agent-1', 'rev-agent-1'])
  const g = graph([qaTask])
  const qaActionable = listActionableTasksByStatusFromGraph(g, ['qa'], 'ready_for_qa', 'qa-agent-1', 20, activeAgentIds)
  assert.deepEqual(qaActionable.map((t: any) => t.id), ['assigned-qa'], 'assigned QA task surfaces for assigned QA agent')
})

test('sortTasksForPullOrder: deep remaining open chain outranks shallow chain with equal direct dependent count', () => {
  // Deep chain: deepRoot -> m1 -> m2 -> leafDeep (depth 3, directDependentCount 1, soleBlockerCount 1)
  // Shallow chain: shallowRoot -> leafShallow (depth 1, directDependentCount 1, soleBlockerCount 1)
  const deepRoot = task({ id: 'deepRoot', priority: 1, updatedAt: '2026-02-01T00:00:00.000Z' })
  const m1 = task({ id: 'm1', status: 'blocked', priority: 1, blockedBy: ['deepRoot'] })
  const m2 = task({ id: 'm2', status: 'blocked', priority: 1, blockedBy: ['m1'] })
  const leafDeep = task({ id: 'leafDeep', status: 'blocked', priority: 1, blockedBy: ['m2'] })

  const shallowRoot = task({ id: 'shallowRoot', priority: 1, updatedAt: '2026-01-01T00:00:00.000Z' })
  const leafShallow = task({ id: 'leafShallow', status: 'blocked', priority: 1, blockedBy: ['shallowRoot'] })

  const g = graph(
    [shallowRoot, deepRoot, m1, m2, leafDeep, leafShallow],
    [
      { taskId: 'm1', dependsOnTaskId: 'deepRoot', depType: 'blocks' },
      { taskId: 'm2', dependsOnTaskId: 'm1', depType: 'blocks' },
      { taskId: 'leafDeep', dependsOnTaskId: 'm2', depType: 'blocks' },
      { taskId: 'leafShallow', dependsOnTaskId: 'shallowRoot', depType: 'blocks' }
    ]
  )

  const metrics = buildTaskCriticalityMap(g)
  assert.equal(metrics.get('deepRoot')?.directDependentCount, 1)
  assert.equal(metrics.get('deepRoot')?.downstreamDepth, 3)
  assert.equal(metrics.get('shallowRoot')?.directDependentCount, 1)
  assert.equal(metrics.get('shallowRoot')?.downstreamDepth, 1)

  const ordered = sortTasksForPullOrder(g, [shallowRoot, deepRoot]).map((t: any) => t.id)
  assert.deepEqual(
    ordered,
    ['deepRoot', 'shallowRoot'],
    'deeper remaining hard-dependency chain ranks ahead of shallower chain even when shallow task is older'
  )
})

test('sortTasksForPullOrder: sole open blocker outranks task whose dependents remain blocked by another open task', () => {
  // soleBlocker alone unblocks dSole immediately (soleBlockerCount = 1, directDependentCount = 1).
  // sharedBlocker blocks dShared1 and dShared2, but both also depend on open otherBlocker (soleBlockerCount = 0, directDependentCount = 2).
  const soleBlocker = task({ id: 'soleBlocker', priority: 1, updatedAt: '2026-02-01T00:00:00.000Z' })
  const sharedBlocker = task({ id: 'sharedBlocker', priority: 1, updatedAt: '2026-01-01T00:00:00.000Z' })
  const otherBlocker = task({ id: 'otherBlocker', status: 'in_progress', priority: 1 })
  const dSole = task({ id: 'dSole', status: 'blocked', priority: 1, blockedBy: ['soleBlocker'] })
  const dShared1 = task({ id: 'dShared1', status: 'blocked', priority: 1, blockedBy: ['sharedBlocker', 'otherBlocker'] })
  const dShared2 = task({ id: 'dShared2', status: 'blocked', priority: 1, blockedBy: ['sharedBlocker', 'otherBlocker'] })

  const g = graph(
    [sharedBlocker, soleBlocker, otherBlocker, dSole, dShared1, dShared2],
    [
      { taskId: 'dSole', dependsOnTaskId: 'soleBlocker', depType: 'blocks' },
      { taskId: 'dShared1', dependsOnTaskId: 'sharedBlocker', depType: 'blocks' },
      { taskId: 'dShared1', dependsOnTaskId: 'otherBlocker', depType: 'blocks' },
      { taskId: 'dShared2', dependsOnTaskId: 'sharedBlocker', depType: 'blocks' },
      { taskId: 'dShared2', dependsOnTaskId: 'otherBlocker', depType: 'blocks' }
    ]
  )

  const metrics = buildTaskCriticalityMap(g)
  assert.equal(metrics.get('soleBlocker')?.soleBlockerCount, 1)
  assert.deepEqual(metrics.get('soleBlocker')?.soleBlockerOf, ['dSole'])
  assert.equal(metrics.get('sharedBlocker')?.soleBlockerCount, 0)
  assert.equal(metrics.get('sharedBlocker')?.directDependentCount, 2)

  const ordered = sortTasksForPullOrder(g, [sharedBlocker, soleBlocker]).map((t: any) => t.id)
  assert.deepEqual(
    ordered,
    ['soleBlocker', 'sharedBlocker'],
    'task that immediately unblocks a waiting task (sole open blocker) outranks shared blocker with higher raw fan-out'
  )
})

test('buildTaskCriticalityMap: completed, cancelled, and satisfied source_integrated edges do not inflate rank', () => {
  // blockerStale only has done/cancelled dependents -> 0 open dependents, not criticalPath.
  // blockerActive has 1 open dependent whose second blocker is already done -> blockerActive is sole open blocker!
  // integratedCoBlocker is at status 'tested' with verified sourceIntegration matching acceptedCandidate commit -> satisfied!
  const blockerStale = task({ id: 'blockerStale', priority: 1, updatedAt: '2026-01-01T00:00:00.000Z' })
  const doneDependent = task({ id: 'doneDep', status: 'done', priority: 1 })
  const cancelledDependent = task({ id: 'cancelledDep', status: 'cancelled', priority: 1 })

  const blockerActive = task({ id: 'blockerActive', priority: 1, updatedAt: '2026-02-01T00:00:00.000Z' })
  const finishedCoBlocker = task({ id: 'finishedCoBlocker', status: 'done', priority: 1 })
  const integratedCoBlocker = task({
    id: 'integratedCoBlocker',
    status: 'tested',
    priority: 1,
    metadata: {
      acceptedCandidate: { commit: '0123456789abcdef0123456789abcdef01234567' },
      sourceIntegration: {
        verifiedAt: '2026-10-31T12:00:00.000Z',
        candidateCommit: '0123456789abcdef0123456789abcdef01234567'
      }
    }
  })
  const openTarget = task({ id: 'openTarget', status: 'blocked', priority: 1, blockedBy: ['blockerActive'] })

  const g = graph(
    [blockerStale, doneDependent, cancelledDependent, blockerActive, finishedCoBlocker, integratedCoBlocker, openTarget],
    [
      { taskId: 'doneDep', dependsOnTaskId: 'blockerStale', depType: 'blocks' },
      { taskId: 'cancelledDep', dependsOnTaskId: 'blockerStale', depType: 'blocks' },
      { taskId: 'openTarget', dependsOnTaskId: 'blockerActive', depType: 'blocks' },
      { taskId: 'openTarget', dependsOnTaskId: 'finishedCoBlocker', depType: 'blocks' },
      { taskId: 'openTarget', dependsOnTaskId: 'integratedCoBlocker', depType: 'source_integrated' }
    ]
  )

  const metrics = buildTaskCriticalityMap(g)
  assert.equal(metrics.get('blockerStale')?.directDependentCount, 0)
  assert.equal(metrics.get('blockerStale')?.downstreamDepth, 0)
  assert.equal(metrics.get('blockerStale')?.criticalPath, false)

  assert.equal(metrics.get('blockerActive')?.soleBlockerCount, 1)
  assert.equal(metrics.get('blockerActive')?.directDependentCount, 1)

  const ordered = sortTasksForPullOrder(g, [blockerStale, blockerActive]).map((t: any) => t.id)
  assert.deepEqual(ordered, ['blockerActive', 'blockerStale'])

  // Negative case: mismatched candidateCommit on source_integrated edge is NOT satisfied, so openTarget still has 2 open blockers
  const unverifiedCoBlocker = task({
    id: 'unverifiedCoBlocker',
    status: 'tested',
    priority: 1,
    metadata: {
      acceptedCandidate: { commit: '0123456789abcdef0123456789abcdef01234567' },
      sourceIntegration: {
        verifiedAt: '2026-10-31T12:00:00.000Z',
        candidateCommit: 'different-commit-not-matching-accepted'
      }
    }
  })
  const gNegative = graph(
    [blockerActive, unverifiedCoBlocker, openTarget],
    [
      { taskId: 'openTarget', dependsOnTaskId: 'blockerActive', depType: 'blocks' },
      { taskId: 'openTarget', dependsOnTaskId: 'unverifiedCoBlocker', depType: 'source_integrated' }
    ]
  )
  const negMetrics = buildTaskCriticalityMap(gNegative)
  assert.equal(negMetrics.get('blockerActive')?.soleBlockerCount, 0, 'unverified source_integrated edge continues to block openTarget')
})

test('buildTaskCriticalityMap: milestone/summary scope prevents out-of-scope dependents from inflating active-sprint criticality', () => {
  const activeSummary = task({ id: 'sprint-1', status: 'in_progress', metadata: { isSummaryTask: true } })
  const closedSummary = task({ id: 'sprint-0', status: 'done', metadata: { isSummaryTask: true } })

  // inSprintUnblocker unblocks an in-sprint child (1 in-scope dependent).
  // crossScopeTask is in sprint-1, but its 3 dependents belong to closed sprint-0 or generic backlog.
  const inSprintUnblocker = task({
    id: 'inSprintUnblocker',
    priority: 1,
    updatedAt: '2026-02-01T00:00:00.000Z',
    metadata: { summaryTaskId: 'sprint-1' }
  })
  const inSprintDependent = task({
    id: 'inSprintDependent',
    status: 'blocked',
    priority: 1,
    metadata: { summaryTaskId: 'sprint-1' }
  })

  const crossScopeTask = task({
    id: 'crossScopeTask',
    priority: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    metadata: { summaryTaskId: 'sprint-1' }
  })
  const outsideDep1 = task({ id: 'outsideDep1', status: 'blocked', priority: 1, metadata: { summaryTaskId: 'sprint-0' } })
  const outsideDep2 = task({ id: 'outsideDep2', status: 'blocked', priority: 1, metadata: {} })

  const g = graph(
    [activeSummary, closedSummary, crossScopeTask, inSprintUnblocker, inSprintDependent, outsideDep1, outsideDep2],
    [
      { taskId: 'inSprintDependent', dependsOnTaskId: 'inSprintUnblocker', depType: 'blocks' },
      { taskId: 'outsideDep1', dependsOnTaskId: 'crossScopeTask', depType: 'blocks' },
      { taskId: 'outsideDep2', dependsOnTaskId: 'crossScopeTask', depType: 'blocks' }
    ]
  )

  const activeSummaries = buildActiveSummaryTaskIdSet(g)
  assert.equal(resolveTaskMilestoneScopeKey(inSprintUnblocker, activeSummaries), 'summary:sprint-1')

  const metrics = buildTaskCriticalityMap(g)
  assert.equal(metrics.get('inSprintUnblocker')?.soleBlockerCount, 1)
  assert.equal(metrics.get('inSprintUnblocker')?.directDependentCount, 1)
  assert.equal(metrics.get('crossScopeTask')?.directDependentCount, 0)
  assert.equal(metrics.get('crossScopeTask')?.outOfScopeDependentCount, 2)

  const ordered = sortTasksForPullOrder(g, [crossScopeTask, inSprintUnblocker]).map((t: any) => t.id)
  assert.deepEqual(
    ordered,
    ['inSprintUnblocker', 'crossScopeTask'],
    'in-sprint unblocker ranks ahead of sprint peer whose only dependents are outside the active summary'
  )
})

test('buildTaskCriticalityMap: cyclic and missing-task dependency edges terminate cleanly and permutation-invariantly', () => {
  const cycA = task({ id: 'cycA', priority: 1 })
  const cycB = task({ id: 'cycB', priority: 1 })
  const cycC = task({ id: 'cycC', priority: 1 })
  const upstreamRoot = task({ id: 'upstreamRoot', priority: 1 })

  const edges = [
    { taskId: 'cycB', dependsOnTaskId: 'cycA', depType: 'blocks' },
    { taskId: 'cycC', dependsOnTaskId: 'cycB', depType: 'blocks' },
    { taskId: 'cycA', dependsOnTaskId: 'cycC', depType: 'blocks' },
    { taskId: 'cycA', dependsOnTaskId: 'cycA', depType: 'blocks' },
    { taskId: 'cycA', dependsOnTaskId: 'upstreamRoot', depType: 'blocks' },
    { taskId: 'missingTask', dependsOnTaskId: 'cycA', depType: 'blocks' },
    { taskId: 'cycA', dependsOnTaskId: 'ghostBlocker', depType: 'blocks' }
  ]

  // Permutation 1: [cycA, cycB, cycC, upstreamRoot]
  const g1 = graph([cycA, cycB, cycC, upstreamRoot], edges)
  const m1 = buildTaskCriticalityMap(g1)
  assert.equal(m1.get('cycA')?.downstreamDepth, 0, 'cyclic node depth is 0')
  assert.equal(m1.get('cycB')?.downstreamDepth, 0, 'cyclic node depth is 0')
  assert.equal(m1.get('cycC')?.downstreamDepth, 0, 'cyclic node depth is 0')
  assert.equal(m1.get('cycA')?.durationModel, 'unknown')
  assert.equal(m1.get('upstreamRoot')?.downstreamDepth, 1, 'node upstream of cycle has stable depth 1')

  // Permutation 2: Reversed task array [upstreamRoot, cycC, cycB, cycA]
  const g2 = graph([upstreamRoot, cycC, cycB, cycA], edges)
  const m2 = buildTaskCriticalityMap(g2)
  assert.equal(m2.get('cycA')?.downstreamDepth, 0)
  assert.equal(m2.get('cycB')?.downstreamDepth, 0)
  assert.equal(m2.get('cycC')?.downstreamDepth, 0)
  assert.equal(m2.get('upstreamRoot')?.downstreamDepth, 1, 'upstream node depth is identical regardless of input order')
})

test('buildTaskCriticalityMap: unknown-duration mode is explicit by default and estimated mode activates only when all scope estimates and units are valid', () => {
  // Unknown duration when estimates are absent or mixed-unit
  const t1 = task({ id: 't1', priority: 1, metadata: { estimatedMinutes: 30 } })
  const t2 = task({ id: 't2', status: 'blocked', priority: 1, metadata: {} })
  const partialGraph = graph([t1, t2], [{ taskId: 't2', dependsOnTaskId: 't1', depType: 'blocks' }])
  const partialMetrics = buildTaskCriticalityMap(partialGraph)
  assert.equal(partialMetrics.get('t1')?.durationModel, 'unknown')
  assert.equal(partialMetrics.get('t1')?.criticalPathDuration, null)
  assert.equal(partialMetrics.get('t1')?.slack, null)

  // Complete valid estimates in matching units:
  // Chain 1: shortEdgesLongTime (120m) -> leaf1 (60m) => total 180m, slack 0m (depth 1)
  // Chain 2: manyEdgesShortTime (10m) -> mid2 (10m) -> leaf2 (10m) => total 30m, slack 150m (depth 2)
  const shortEdgesLongTime = task({ id: 'shortEdgesLongTime', priority: 1, metadata: { estimatedMinutes: 120 } })
  const leaf1 = task({ id: 'leaf1', status: 'blocked', priority: 1, metadata: { estimatedMinutes: 60 } })
  const manyEdgesShortTime = task({ id: 'manyEdgesShortTime', priority: 1, metadata: { estimatedMinutes: 10 } })
  const mid2 = task({ id: 'mid2', status: 'blocked', priority: 1, metadata: { estimatedMinutes: 10 } })
  const leaf2 = task({ id: 'leaf2', status: 'blocked', priority: 1, metadata: { estimatedMinutes: 10 } })

  const estGraph = graph(
    [manyEdgesShortTime, shortEdgesLongTime, leaf1, mid2, leaf2],
    [
      { taskId: 'leaf1', dependsOnTaskId: 'shortEdgesLongTime', depType: 'blocks' },
      { taskId: 'mid2', dependsOnTaskId: 'manyEdgesShortTime', depType: 'blocks' },
      { taskId: 'leaf2', dependsOnTaskId: 'mid2', depType: 'blocks' }
    ]
  )
  const estMetrics = buildTaskCriticalityMap(estGraph)
  assert.equal(estMetrics.get('shortEdgesLongTime')?.durationModel, 'estimated')
  assert.equal(estMetrics.get('shortEdgesLongTime')?.durationUnit, 'minutes')
  assert.equal(estMetrics.get('shortEdgesLongTime')?.criticalPathDuration, 180)
  assert.equal(estMetrics.get('shortEdgesLongTime')?.slack, 0)

  assert.equal(estMetrics.get('manyEdgesShortTime')?.durationModel, 'estimated')
  assert.equal(estMetrics.get('manyEdgesShortTime')?.criticalPathDuration, 30)
  assert.equal(estMetrics.get('manyEdgesShortTime')?.slack, 150)

  const ordered = sortTasksForPullOrder(estGraph, [manyEdgesShortTime, shortEdgesLongTime]).map((t: any) => t.id)
  assert.deepEqual(
    ordered,
    ['shortEdgesLongTime', 'manyEdgesShortTime'],
    'when all tasks in scope have valid matching duration estimates, longer criticalPathDuration (zero slack) wins'
  )
})

test('eligibility, priority, manual criticalPath override, and deterministic tie-breaks remain intact', () => {
  // 1. Ineligible high-criticality task (blockedBy non-empty) never surfaces in listActionableTasksByStatusFromGraph
  const blockedHighScore = task({
    id: 'blockedHighScore',
    status: 'ready',
    priority: 1,
    blockedBy: ['upstream'],
    metadata: { requiredRoles: ['dev'] }
  })
  const d1 = task({ id: 'd1', status: 'blocked', priority: 1, blockedBy: ['blockedHighScore'] })
  const d2 = task({ id: 'd2', status: 'blocked', priority: 1, blockedBy: ['d1'] })
  const eligibleLeaf = task({
    id: 'eligibleLeaf',
    status: 'ready',
    priority: 1,
    blockedBy: [],
    metadata: { requiredRoles: ['dev'] }
  })
  const g1 = graph(
    [blockedHighScore, d1, d2, eligibleLeaf],
    [
      { taskId: 'd1', dependsOnTaskId: 'blockedHighScore', depType: 'blocks' },
      { taskId: 'd2', dependsOnTaskId: 'd1', depType: 'blocks' }
    ]
  )
  const actionable = listActionableTasksByStatusFromGraph(g1, ['dev'], 'ready', 'dev-1', 20, new Set(['dev-1']))
  assert.deepEqual(actionable.map((t: any) => t.id), ['eligibleLeaf'], 'ineligible high-criticality task is excluded before ranking')

  // 2. Operator priority (P0 vs P1), manual criticalPath override, and deterministic updatedAt / id tie-breaks
  const p0Leaf = task({ id: 'p0Leaf', priority: 0, updatedAt: '2026-03-01T00:00:00.000Z' })
  const p1ManualCritical = task({
    id: 'p1ManualCritical',
    priority: 1,
    updatedAt: '2026-03-01T00:00:00.000Z',
    metadata: { criticalPath: true }
  })
  const p1GraphCritical = task({ id: 'p1GraphCritical', priority: 1, updatedAt: '2026-01-01T00:00:00.000Z' })
  const p1Dependent = task({ id: 'p1Dependent', status: 'blocked', priority: 1, blockedBy: ['p1GraphCritical'] })
  const p1TieB = task({ id: 'p1TieB', priority: 1, updatedAt: '2026-02-01T00:00:00.000Z' })
  const p1TieA = task({ id: 'p1TieA', priority: 1, updatedAt: '2026-02-01T00:00:00.000Z' })

  const g2 = graph(
    [p1TieB, p1TieA, p1GraphCritical, p1Dependent, p1ManualCritical, p0Leaf],
    [{ taskId: 'p1Dependent', dependsOnTaskId: 'p1GraphCritical', depType: 'blocks' }]
  )
  const ordered = sortTasksForPullOrder(g2, [p1TieB, p1TieA, p1GraphCritical, p1ManualCritical, p0Leaf]).map((t: any) => t.id)
  assert.deepEqual(ordered, ['p0Leaf', 'p1ManualCritical', 'p1GraphCritical', 'p1TieA', 'p1TieB'])
})

test('describeTaskCriticalityDiagnostic, buildWorkspaceQueueContext, and buildIdleWakeAssignmentMetadata report bounded criticality explanation', () => {
  const root = task({ id: 'root', title: 'Root blocker', priority: 1 })
  const mid = task({ id: 'mid', status: 'blocked', priority: 1, blockedBy: ['root'] })
  const leaf = task({ id: 'leaf', status: 'blocked', priority: 1, blockedBy: ['mid'] })
  const g = graph(
    [root, mid, leaf],
    [
      { taskId: 'mid', dependsOnTaskId: 'root', depType: 'blocks' },
      { taskId: 'leaf', dependsOnTaskId: 'mid', depType: 'blocks' }
    ]
  )

  const diag = describeTaskCriticalityDiagnostic(g, root)
  assert.equal(diag.soleBlockerCount, 1)
  assert.deepEqual(diag.soleBlockerOf, ['mid'])
  assert.equal(diag.downstreamDepth, 2)
  assert.equal(diag.directDependentCount, 1)
  assert.equal(diag.durationModel, 'unknown')
  assert.equal(diag.starvationPolicy, 'age_tie_break_only')
  assert.match(diag.summary, /sole open blocker for 1 task \(mid\)/)
  assert.match(diag.summary, /remaining open chain depth 2/)
  assert.match(diag.summary, /duration model: unknown/)

  const queueCtx = buildWorkspaceQueueContext(g, root, 0, { claimMode: 'role_pull', role: 'dev' })
  assert.ok(queueCtx.queueReasons.includes('sole blocker for 1 task'))
  assert.ok(queueCtx.queueReasons.includes('remaining chain depth 2'))
  assert.ok(queueCtx.queueReasons.includes('duration model: unknown (edge-depth approximation)'))

  const assignedMeta = buildIdleWakeAssignmentMetadata({
    task: root,
    agent: { id: 'agent-1', displayName: 'ag-1', roles: ['dev'], status: 'active', isLive: true } as any,
    reason: 'ready queue fill selected this idle bound agent for actionable work',
    now: '2026-10-31T15:00:00.000Z',
    criticality: diag
  })
  const decision = assignedMeta.dispatchDecision as Record<string, unknown>
  assert.match(String(decision.notes), /sole open blocker for 1 task/)
  assert.deepEqual(decision.criticality, diag)
})

test('sortTasksForPullOrder: globally consistent comparison key guarantees transitivity across mixed scopes without cycles', () => {
  // Finding 892e7f58:
  // Scope A: complete 100-minute depth-1 chain
  // Scope B: complete 60-minute depth-2 chain
  // Scope C: depth-2 chain with unknown estimate
  const aRoot = task({ id: 'taskA', priority: 1, releaseId: 'rel-A', metadata: { estimatedMinutes: 80 } })
  const aLeaf = task({ id: 'aLeaf', status: 'blocked', priority: 1, releaseId: 'rel-A', metadata: { estimatedMinutes: 20 } })
  const bRoot = task({ id: 'taskB', priority: 1, releaseId: 'rel-B', metadata: { estimatedMinutes: 20 } })
  const bMid = task({ id: 'bMid', status: 'blocked', priority: 1, releaseId: 'rel-B', metadata: { estimatedMinutes: 20 } })
  const bLeaf = task({ id: 'bLeaf', status: 'blocked', priority: 1, releaseId: 'rel-B', metadata: { estimatedMinutes: 20 } })
  const cRoot = task({ id: 'taskC', priority: 1, releaseId: 'rel-C', metadata: {} })
  const cMid = task({ id: 'cMid', status: 'blocked', priority: 1, releaseId: 'rel-C', metadata: {} })
  const cLeaf = task({ id: 'cLeaf', status: 'blocked', priority: 1, releaseId: 'rel-C', metadata: {} })

  const g = graph(
    [aRoot, aLeaf, bRoot, bMid, bLeaf, cRoot, cMid, cLeaf],
    [
      { taskId: 'aLeaf', dependsOnTaskId: 'taskA', depType: 'blocks' },
      { taskId: 'bMid', dependsOnTaskId: 'taskB', depType: 'blocks' },
      { taskId: 'bLeaf', dependsOnTaskId: 'bMid', depType: 'blocks' },
      { taskId: 'cMid', dependsOnTaskId: 'taskC', depType: 'blocks' },
      { taskId: 'cLeaf', dependsOnTaskId: 'cMid', depType: 'blocks' }
    ]
  )

  // In all 6 input permutations, sorting must produce the exact same deterministic total order: [taskA, taskB, taskC]
  const perm1 = sortTasksForPullOrder(g, [aRoot, bRoot, cRoot]).map((t: any) => t.id)
  const perm2 = sortTasksForPullOrder(g, [aRoot, cRoot, bRoot]).map((t: any) => t.id)
  const perm3 = sortTasksForPullOrder(g, [bRoot, aRoot, cRoot]).map((t: any) => t.id)
  const perm4 = sortTasksForPullOrder(g, [bRoot, cRoot, aRoot]).map((t: any) => t.id)
  const perm5 = sortTasksForPullOrder(g, [cRoot, aRoot, bRoot]).map((t: any) => t.id)
  const perm6 = sortTasksForPullOrder(g, [cRoot, bRoot, aRoot]).map((t: any) => t.id)

  assert.deepEqual(perm1, ['taskA', 'taskB', 'taskC'])
  assert.deepEqual(perm2, ['taskA', 'taskB', 'taskC'])
  assert.deepEqual(perm3, ['taskA', 'taskB', 'taskC'])
  assert.deepEqual(perm4, ['taskA', 'taskB', 'taskC'])
  assert.deepEqual(perm5, ['taskA', 'taskB', 'taskC'])
  assert.deepEqual(perm6, ['taskA', 'taskB', 'taskC'])
})

test('buildTaskCriticalityMap: cross-scope boundary dependencies conservatively downgrade durationModel to unknown', () => {
  // Finding 08ce7779:
  // Global-to-release: unscoped A(10m) blocks release:R B with no estimate
  const gA = task({ id: 'taskA', priority: 1, metadata: { estimatedMinutes: 10 } })
  const rB = task({ id: 'taskB', status: 'blocked', priority: 1, releaseId: 'rel-R', metadata: {} })
  const g1 = graph(
    [gA, rB],
    [{ taskId: 'taskB', dependsOnTaskId: 'taskA', depType: 'blocks' }]
  )
  const m1 = buildTaskCriticalityMap(g1)
  const aMetrics1 = m1.get('taskA')!
  assert.equal(aMetrics1.directDependentCount, 1)
  assert.equal(aMetrics1.soleBlockerCount, 1)
  assert.equal(aMetrics1.downstreamDepth, 1)
  assert.equal(aMetrics1.criticalPath, true)
  assert.equal(aMetrics1.durationModel, 'unknown', 'boundary-crossing timing is downgraded to unknown')
  assert.equal(aMetrics1.criticalPathDuration, null)
  assert.equal(aMetrics1.slack, null)

  // Global-to-release where downstream task has estimate: unscoped A(10m) blocks release:R B(100m)
  // A must NOT claim estimated 10m / slack 0 when downstream B has 100m across scope boundary
  const rB2 = task({ id: 'taskB2', status: 'blocked', priority: 1, releaseId: 'rel-R', metadata: { estimatedMinutes: 100 } })
  const g2 = graph(
    [gA, rB2],
    [{ taskId: 'taskB2', dependsOnTaskId: 'taskA', depType: 'blocks' }]
  )
  const m2 = buildTaskCriticalityMap(g2)
  const aMetrics2 = m2.get('taskA')!
  assert.equal(aMetrics2.durationModel, 'unknown', 'does not claim closed same-scope estimate when chain crosses to release')
  assert.equal(aMetrics2.criticalPathDuration, null)
  assert.equal(aMetrics2.slack, null)

  // Global-to-active-summary: unscoped A(10m) blocks active summary child B(50m)
  const summaryTask = task({ id: 'sum-1', status: 'in_progress', metadata: { isSummaryTask: true } })
  const sB = task({ id: 'taskSB', status: 'blocked', priority: 1, metadata: { summaryTaskId: 'sum-1', estimatedMinutes: 50 } })
  const g3 = graph(
    [summaryTask, gA, sB],
    [{ taskId: 'taskSB', dependsOnTaskId: 'taskA', depType: 'blocks' }]
  )
  const m3 = buildTaskCriticalityMap(g3)
  const aMetrics3 = m3.get('taskA')!
  assert.equal(aMetrics3.durationModel, 'unknown', 'does not claim closed same-scope estimate when chain crosses to active summary')
  assert.equal(aMetrics3.criticalPathDuration, null)
  assert.equal(aMetrics3.slack, null)
})

test('buildTaskCriticalityMap: CPM computes valid downstream slack (zero for critical path) and handles fork/join DAGs', () => {
  // Finding d0b2f75f: A(100m) -> B(10m)
  // B is downstream on the only critical path; its slack must be 0, not 100!
  const taskA = task({ id: 'taskA', priority: 1, releaseId: 'rel-1', metadata: { estimatedMinutes: 100 } })
  const taskB = task({ id: 'taskB', status: 'blocked', priority: 1, releaseId: 'rel-1', metadata: { estimatedMinutes: 10 } })
  const taskC = task({ id: 'taskC', priority: 1, releaseId: 'rel-1', metadata: { estimatedMinutes: 20 } })

  const g1 = graph(
    [taskA, taskB, taskC],
    [{ taskId: 'taskB', dependsOnTaskId: 'taskA', depType: 'blocks' }]
  )
  const m1 = buildTaskCriticalityMap(g1)
  assert.equal(m1.get('taskA')?.criticalPathDuration, 110)
  assert.equal(m1.get('taskA')?.slack, 0)
  assert.equal(m1.get('taskB')?.criticalPathDuration, 110)
  assert.equal(m1.get('taskB')?.slack, 0, 'downstream task on critical path has zero slack')
  assert.equal(m1.get('taskC')?.criticalPathDuration, 20)
  assert.equal(m1.get('taskC')?.slack, 90, 'parallel task slack is 110 - 20 = 90')

  // Fork/join: root(100m) -> branchA(10m) -> join(10m)
  //            root(100m) -> branchB(5m)  -> join(10m)
  // Milestone duration = 120m. root, branchA, join are on the critical path (slack 0).
  // branchB has 5m slack (duration 115m).
  const root = task({ id: 'root', priority: 1, releaseId: 'rel-fork', metadata: { estimatedMinutes: 100 } })
  const branchA = task({ id: 'branchA', status: 'blocked', priority: 1, releaseId: 'rel-fork', metadata: { estimatedMinutes: 10 } })
  const branchB = task({ id: 'branchB', status: 'blocked', priority: 1, releaseId: 'rel-fork', metadata: { estimatedMinutes: 5 } })
  const join = task({ id: 'join', status: 'blocked', priority: 1, releaseId: 'rel-fork', metadata: { estimatedMinutes: 10 } })

  const g2 = graph(
    [root, branchA, branchB, join],
    [
      { taskId: 'branchA', dependsOnTaskId: 'root', depType: 'blocks' },
      { taskId: 'branchB', dependsOnTaskId: 'root', depType: 'blocks' },
      { taskId: 'join', dependsOnTaskId: 'branchA', depType: 'blocks' },
      { taskId: 'join', dependsOnTaskId: 'branchB', depType: 'blocks' }
    ]
  )
  const m2 = buildTaskCriticalityMap(g2)
  assert.equal(m2.get('root')?.slack, 0)
  assert.equal(m2.get('root')?.criticalPathDuration, 120)
  assert.equal(m2.get('branchA')?.slack, 0)
  assert.equal(m2.get('branchA')?.criticalPathDuration, 120)
  assert.equal(m2.get('join')?.slack, 0)
  assert.equal(m2.get('join')?.criticalPathDuration, 120)
  assert.equal(m2.get('branchB')?.slack, 5, 'shorter parallel branch has 5m slack')
  assert.equal(m2.get('branchB')?.criticalPathDuration, 115)
})

test('rankAndFenceTasksForAgent: respects manual criticalPath, active milestone, and duration ordering precedence over fit score', () => {
  // Finding 1cb4d4cc:
  const deps: any = {
    getOptions: () => ({ capabilityDownwardFenceDelta: 2 }),
    capabilityTierMapFrom: () => new Map(),
    resolveAgentTierFromMap: () => 3,
    resolveAgentRoutingScoreFromMap: () => 10,
    taskRequiredRolesForCapability: () => ['dev']
  }
  const agent: any = { id: 'agent-1', roles: ['dev'], status: 'active', isLive: true }

  // Case 1: Manual criticalPath leaf vs automatic blocker in the active sprint
  // Manual criticalPath override ranks ahead of computed blocker
  const activeSummary = task({ id: 'sprint-active', status: 'in_progress', metadata: { isSummaryTask: true } })
  const manualCriticalLeaf = task({
    id: 'manualLeaf',
    priority: 1,
    metadata: { summaryTaskId: 'sprint-active', criticalPath: true }
  })
  const autoBlocker = task({
    id: 'autoBlocker',
    priority: 1,
    metadata: { summaryTaskId: 'sprint-active' }
  })
  const dependentTask = task({
    id: 'dep1',
    status: 'blocked',
    priority: 1,
    metadata: { summaryTaskId: 'sprint-active' }
  })
  const g1 = graph(
    [activeSummary, manualCriticalLeaf, autoBlocker, dependentTask],
    [{ taskId: 'dep1', dependsOnTaskId: 'autoBlocker', depType: 'blocks' }]
  )
  const ranked1 = rankAndFenceTasksForAgent(deps, g1, [autoBlocker, manualCriticalLeaf], agent, [agent], [], 2)
  assert.equal(ranked1[0].id, 'manualLeaf', 'manual critical-path leaf ranks ahead of automatic blocker')

  // Case 2: Active-summary leaf vs generic backlog blocker
  // Active milestone membership ranks ahead of generic backlog blocker
  const activeSprintLeaf = task({
    id: 'sprintLeaf',
    priority: 1,
    metadata: { summaryTaskId: 'sprint-active' }
  })
  const backlogBlocker = task({
    id: 'backlogBlocker',
    priority: 1,
    metadata: {}
  })
  const backlogDep = task({ id: 'backlogDep', status: 'blocked', priority: 1, metadata: {} })
  const g2 = graph(
    [activeSummary, activeSprintLeaf, backlogBlocker, backlogDep],
    [{ taskId: 'backlogDep', dependsOnTaskId: 'backlogBlocker', depType: 'blocks' }]
  )
  const ranked2 = rankAndFenceTasksForAgent(deps, g2, [backlogBlocker, activeSprintLeaf], agent, [agent], [], 2)
  assert.equal(ranked2[0].id, 'sprintLeaf', 'active summary leaf ranks ahead of generic backlog blocker')

  // Case 3: Complete-estimate 180-minute depth-1 root vs 30-minute depth-2 root
  const root180m = task({ id: 'root180m', priority: 1, releaseId: 'rel-dur', metadata: { estimatedMinutes: 120 } })
  const leaf180m = task({ id: 'leaf180m', status: 'blocked', priority: 1, releaseId: 'rel-dur', metadata: { estimatedMinutes: 60 } })
  const root30m = task({ id: 'root30m', priority: 1, releaseId: 'rel-dur', metadata: { estimatedMinutes: 10 } })
  const mid30m = task({ id: 'mid30m', status: 'blocked', priority: 1, releaseId: 'rel-dur', metadata: { estimatedMinutes: 10 } })
  const leaf30m = task({ id: 'leaf30m', status: 'blocked', priority: 1, releaseId: 'rel-dur', metadata: { estimatedMinutes: 10 } })
  const g3 = graph(
    [root180m, leaf180m, root30m, mid30m, leaf30m],
    [
      { taskId: 'leaf180m', dependsOnTaskId: 'root180m', depType: 'blocks' },
      { taskId: 'mid30m', dependsOnTaskId: 'root30m', depType: 'blocks' },
      { taskId: 'leaf30m', dependsOnTaskId: 'mid30m', depType: 'blocks' }
    ]
  )
  const ranked3 = rankAndFenceTasksForAgent(deps, g3, [root30m, root180m], agent, [agent], [], 2)
  assert.equal(ranked3[0].id, 'root180m', '180m depth-1 root ranks ahead of 30m depth-2 root in agent queue')
})

test('buildWorkspaceQueueContext: accepts precomputed map to avoid rebuilding graph analysis per row', () => {
  // Finding 700a9738:
  const root = task({ id: 'root', priority: 1 })
  const leaf = task({ id: 'leaf', status: 'blocked', priority: 1 })
  const g = graph([root, leaf], [{ taskId: 'leaf', dependsOnTaskId: 'root', depType: 'blocks' }])

  const precomputed = buildTaskCriticalityMap(g)
  const queueCtx = buildWorkspaceQueueContext(g, root, 0, { claimMode: 'role_pull', role: 'dev' }, precomputed)
  assert.equal(queueCtx.criticality.directDependentCount, 1)
  assert.equal(queueCtx.criticality.downstreamDepth, 1)
  assert.ok(queueCtx.queueReasons.includes('unblocks 1 task'))
})
