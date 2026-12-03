process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateCapacityRunway, selectiveReleaseRunwayReason, summarizeCapacityRunway } from '../src/core/capacity-runway.js'
import type { TaskGraph, TaskGraphNode } from '../src/core/service.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// --- pure model ------------------------------------------------------------------------------

function mkTask(
  id: string,
  status: TaskGraphNode['status'],
  metadata: Record<string, unknown> = {},
  blockedBy: string[] = []
): TaskGraphNode {
  return {
    id, title: `Task ${id}`, status, priority: 2, complexity: 2, listId: 'work::workspace-ws',
    metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['ac'], testPlan: ['tp'], ...metadata },
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    dependsOn: blockedBy, blockedBy, tags: []
  } as unknown as TaskGraphNode
}

function graphOf(tasks: TaskGraphNode[]): TaskGraph {
  return { list: null, tasks, dependencies: [] }
}

const agent = (id: string, roles: string[]) => ({ id, roles: roles as never[] })

test('an actionable selective release shortage remains visible alongside unrelated ready work', () => {
  const releaseId = 'release-1'
  const release = { id: releaseId, name: '1.0', state: 'active', executionMode: 'selective' } as NonNullable<TaskGraph['releases']>[number]
  const summary = { ...mkTask('plan', 'in_progress', { isSummaryTask: true, executionReady: true }), releaseId }
  const next = {
    ...mkTask('next', 'draft', { parentTaskId: summary.id, executionReady: true }),
    releaseId,
    releaseExecution: 'allow_early' as const
  }
  const held = { ...mkTask('held', 'qa_in_progress'), releaseId, releaseExecution: 'hold' as const }
  const input = {
    graph: { ...graphOf([summary, next, held, mkTask('elsewhere', 'ready')]), releases: [release] },
    dispatchableAgents: [agent('lead', ['lead']), agent('worker', ['dev'])],
    occupiedAgentIds: new Set<string>(),
    leadAgentId: 'lead',
    now: Date.parse('2026-09-02T00:00:00.000Z')
  }
  const reason = selectiveReleaseRunwayReason(input)
  assert.match(reason ?? '', /Lead lead: review and promote Task next/)
  assert.equal(selectiveReleaseRunwayReason({ ...input, now: input.now + 1000 }), reason)

  for (const task of [
    { ...next, releaseExecution: 'hold' as const },
    { ...next, metadata: { ...next.metadata, requiredActor: 'operator' } },
    { ...next, metadata: { ...next.metadata, executionReady: false } },
    { ...next, metadata: { ...next.metadata, acceptanceCriteria: [] } },
    { ...next, status: 'done' as const },
    { ...next, status: 'ready' as const, releaseExecutionMode: 'selective' as const }
  ]) {
    assert.equal(selectiveReleaseRunwayReason({ ...input, graph: { ...input.graph, tasks: [summary, task, held] } }), undefined)
  }
  const heldWithRun = {
    ...held,
    metadata: { ...held.metadata, execution: {
      inProgressSince: '2026-09-01T00:00:00.000Z',
      lastTransition: { to: 'qa_in_progress' }
    } }
  }
  assert.equal(selectiveReleaseRunwayReason({
    ...input, graph: { ...input.graph, tasks: [summary, next, heldWithRun] }
  }), undefined)
  const activeClaim = { ...mkTask('unknown-progress', 'in_progress'), releaseId }
  assert.equal(selectiveReleaseRunwayReason({
    ...input, graph: { ...input.graph, tasks: [...input.graph.tasks, activeClaim] }
  }), undefined)
  assert.equal(selectiveReleaseRunwayReason({ ...input, occupiedAgentIds: new Set(['worker']) }), undefined)
  assert.equal(selectiveReleaseRunwayReason({ ...input, graph: { ...input.graph, releases: [] } }), undefined)
  const recent = { ...mkTask('recent', 'done'), releaseId, createdAt: new Date(input.now - 1000).toISOString() }
  assert.equal(selectiveReleaseRunwayReason({
    ...input, graph: { ...input.graph, tasks: [...input.graph.tasks, recent] }
  }), undefined)
})

test('an idle dev with no ready work is a short dev lane; promotable drafts and near-ready tasks become the promote-spec recommendation', () => {
  const graph = graphOf([
    mkTask('draft-ok', 'draft'),
    mkTask('draft-bare', 'draft', { acceptanceCriteria: [], testPlan: [], requiredRoles: [] }),
    mkTask('blocked-one', 'ready', {}, ['ip']),
    mkTask('ip', 'in_progress', { assignedAgentId: 'dev-busy' })
  ])
  const report = evaluateCapacityRunway({
    graph,
    dispatchableAgents: [agent('lead', ['lead']), agent('dev-idle', ['dev']), agent('dev-busy', ['dev'])],
    occupiedAgentIds: new Set(['dev-busy']),
    leadAgentId: 'lead',
    minReadyPerLane: 1
  })
  const dev = report.lanes.find((lane) => lane.lane === 'dev')!
  assert.equal(dev.readyCount, 0)
  assert.deepEqual(dev.idleAgentIds, ['dev-idle'])
  assert.deepEqual(dev.busyAgentIds, ['dev-busy'])
  assert.equal(dev.belowRunway, true)
  assert.equal(dev.uncoveredRole, false)
  assert.deepEqual(report.promotableDrafts.map((task) => task.id), ['draft-ok'])
  assert.deepEqual(report.draftExceptions.map((task) => task.id), ['draft-bare'])
  assert.deepEqual(report.nearReadyTasks.map((task) => task.id), ['blocked-one'])
  const promote = report.recommendations.find((entry) => entry.kind === 'promote-spec')!
  assert.deepEqual(promote.taskIds, ['draft-ok', 'blocked-one'])
  assert.equal(report.attention, true)
  // Review and QA lanes have no agents and no work: quiet, not short.
  for (const lane of report.lanes.filter((entry) => entry.lane !== 'dev')) {
    assert.equal(lane.belowRunway, false)
    assert.equal(lane.uncoveredRole, false)
  }
  assert.match(summarizeCapacityRunway(report), /dev: 0 ready for 1 idle \+ 1 busy \(runway 2\)/)
})

test('ready QA work with nobody carrying the qa role is an uncovered role: expand-role when someone is idle, add-agent when nobody is', () => {
  const graph = graphOf([mkTask('q1', 'ready_for_qa'), mkTask('q2', 'ready_for_qa')])
  const withIdle = evaluateCapacityRunway({
    graph,
    dispatchableAgents: [agent('lead', ['lead']), agent('dev-idle', ['dev'])],
    occupiedAgentIds: new Set(),
    leadAgentId: 'lead',
    minReadyPerLane: 1
  })
  const qa = withIdle.lanes.find((lane) => lane.lane === 'qa')!
  assert.equal(qa.uncoveredRole, true)
  const expand = withIdle.recommendations.find((entry) => entry.lane === 'qa')!
  assert.equal(expand.kind, 'expand-role')
  assert.equal(expand.role, 'qa')
  assert.deepEqual(expand.agentIds, ['dev-idle'])

  const nobodyIdle = evaluateCapacityRunway({
    graph,
    dispatchableAgents: [agent('lead', ['lead']), agent('dev-busy', ['dev'])],
    occupiedAgentIds: new Set(['dev-busy']),
    leadAgentId: 'lead',
    minReadyPerLane: 1
  })
  assert.equal(nobodyIdle.recommendations.find((entry) => entry.lane === 'qa')!.kind, 'add-agent')
})

test('changes_required tasks retaining only the prior QA role are repair-routing, not capacity', () => {
  const graph = graphOf([
    mkTask('fe', 'changes_required', { requiredRoles: ['qa'] }),
    mkTask('plain', 'ready')
  ])
  const report = evaluateCapacityRunway({
    graph,
    dispatchableAgents: [agent('lead', ['lead']), agent('dev-idle', ['dev'])],
    occupiedAgentIds: new Set(),
    leadAgentId: 'lead',
    minReadyPerLane: 1
  })
  const dev = report.lanes.find((lane) => lane.lane === 'dev')!
  assert.deepEqual(dev.noCandidateTasks.map((task) => task.id), ['fe'])
  assert.equal(dev.readyCount, 1, 'the plain task counts as runway, the unroutable one does not')
  assert.equal(dev.belowRunway, false)
  const repair = report.recommendations.find((entry) => entry.kind === 'repair-routing')!
  assert.deepEqual(repair.taskIds, ['fe'])
  assert.equal(report.attention, true)
})

test('an active release scopes the runway to its members and only consults the backlog when the release cannot restore itself', () => {
  const release = mkTask('rel', 'in_progress', {
    isSummaryTask: true,
    delivery: { phases: [{ id: 'p1', title: 'Phase 1', status: 'active', childTaskIds: ['child-blocked'] }] }
  })
  const scoped = evaluateCapacityRunway({
    graph: graphOf([
      release,
      mkTask('child-blocked', 'ready', { summaryTaskId: 'rel' }, ['child-ip']),
      mkTask('child-ip', 'in_progress', { summaryTaskId: 'rel', assignedAgentId: 'dev-busy' }),
      mkTask('backlog-draft', 'draft')
    ]),
    dispatchableAgents: [agent('lead', ['lead']), agent('dev-idle', ['dev']), agent('dev-busy', ['dev'])],
    occupiedAgentIds: new Set(['dev-busy']),
    leadAgentId: 'lead',
    minReadyPerLane: 1
  })
  assert.equal(scoped.scope.kind, 'release')
  assert.equal(scoped.scope.summaryTaskId, 'rel')
  assert.equal(scoped.scope.phaseTitle, 'Phase 1')
  assert.deepEqual(scoped.nearReadyTasks.map((task) => task.id), ['child-blocked'], 'the release child one blocker from ready is the recommendation')
  assert.deepEqual(scoped.promotableDrafts, [], 'the unrelated backlog draft stays out of a release that can restore itself')

  const exhausted = evaluateCapacityRunway({
    graph: graphOf([
      release,
      mkTask('child-done', 'done', { summaryTaskId: 'rel' }),
      mkTask('backlog-draft', 'draft')
    ]),
    dispatchableAgents: [agent('lead', ['lead']), agent('dev-idle', ['dev'])],
    occupiedAgentIds: new Set(),
    leadAgentId: 'lead',
    minReadyPerLane: 1
  })
  assert.equal(exhausted.scope.kind, 'backlog')
  assert.equal(exhausted.scope.releaseRunwayNotRestorable, true)
  assert.deepEqual(exhausted.promotableDrafts.map((task) => task.id), ['backlog-draft'])
})

test('the fingerprint is stable for an unchanged picture and names newly idle and newly unavailable agents as deltas', () => {
  const graph = graphOf([mkTask('r1', 'ready')])
  const base = {
    graph,
    dispatchableAgents: [agent('lead', ['lead']), agent('a', ['dev']), agent('b', ['dev'])],
    occupiedAgentIds: new Set(['b']),
    leadAgentId: 'lead',
    minReadyPerLane: 1
  }
  const first = evaluateCapacityRunway(base)
  const second = evaluateCapacityRunway({ ...base, previousIdleAgentIds: new Set(['a']), previousDispatchableAgentIds: new Set(['a', 'b', 'lead']) })
  assert.equal(first.fingerprint, second.fingerprint)
  assert.deepEqual(first.newlyIdleAgentIds, [], 'the first evaluation is a baseline, so nobody is newly idle')
  assert.deepEqual(second.newlyIdleAgentIds, [])

  const bFinished = evaluateCapacityRunway({
    ...base,
    occupiedAgentIds: new Set(),
    previousIdleAgentIds: new Set(['a']),
    previousDispatchableAgentIds: new Set(['a', 'b', 'lead'])
  })
  assert.deepEqual(bFinished.newlyIdleAgentIds, ['b'])
  assert.notEqual(bFinished.fingerprint, first.fingerprint, 'a second idle dev against one ready task is a new picture')
  assert.equal(bFinished.lanes.find((lane) => lane.lane === 'dev')!.belowRunway, true)

  const bGone = evaluateCapacityRunway({
    ...base,
    dispatchableAgents: [agent('lead', ['lead']), agent('a', ['dev'])],
    previousIdleAgentIds: new Set(['a']),
    previousDispatchableAgentIds: new Set(['a', 'b', 'lead'])
  })
  assert.deepEqual(bGone.newlyUnavailableAgentIds, ['b'])
})

test('a healthy fleet asks for no attention and recommends nothing', () => {
  const report = evaluateCapacityRunway({
    graph: graphOf([mkTask('r1', 'ready'), mkTask('r2', 'ready'), mkTask('rv', 'ready_for_review')]),
    dispatchableAgents: [agent('lead', ['lead']), agent('dev', ['dev']), agent('rev', ['reviewer'])],
    occupiedAgentIds: new Set(),
    leadAgentId: 'lead',
    minReadyPerLane: 1
  })
  assert.equal(report.attention, false)
  assert.deepEqual(report.recommendations, [])
  assert.equal(summarizeCapacityRunway(report), 'Capacity runway [backlog]: healthy')
})

// --- runtime integration ---------------------------------------------------------------------

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    semantic: semanticDisabled, wakeIdleIntervalMs: 0,
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  })
  return { db, service }
}

test('the final wake eligibility check includes the same release reason on repeated evaluations', async () => {
  const { db, service } = await newService()
  const internals = service as any
  try {
    const releaseId = 'release-1'
    const summary = { ...mkTask('plan', 'in_progress', { isSummaryTask: true, executionReady: true }), releaseId }
    const next = {
      ...mkTask('next', 'draft', { parentTaskId: summary.id, executionReady: true }),
      releaseId,
      releaseExecution: 'allow_early' as const
    }
    const graph = {
      ...graphOf([summary, next, mkTask('elsewhere', 'ready')]),
      releases: [{ id: releaseId, name: '1.0', state: 'active', executionMode: 'selective' }]
    }
    internals.getWorkspaceByIdAsync = async () => ({ id: 'ws', status: 'active', leadAgentId: 'lead' })
    internals.getAgentInstanceByIdAsync = async () => null
    internals.listReviewFindingsAsync = async () => []
    internals.getLeadWakeTaskGraphAsync = async () => graph
    internals.getDispatchableAgentsAsync = async () => ({ dispatchable: [agent('worker', ['dev'])], diagnostics: [] })
    internals.detectWorkConservationStallForAsync = async () => ({ stalled: false, reasons: [] })

    const first = await internals.detectLeadActionStallAsync('ws')
    assert.equal(first.stalled, true)
    assert.match(first.reasons.join('; '), /Selective release .*promote Task next/)
    assert.deepEqual(await internals.detectLeadActionStallAsync('ws'), first)
    internals.getWorkspaceByIdAsync = async () => ({ id: 'ws', status: 'paused', leadAgentId: 'lead' })
    assert.deepEqual(await internals.detectLeadActionStallAsync('ws'), { stalled: false, reasons: [] })
    internals.getWorkspaceByIdAsync = async () => ({ id: 'ws', status: 'active', leadAgentId: 'lead' })
    graph.tasks = [summary, mkTask('elsewhere', 'ready')]
    assert.deepEqual(await internals.detectLeadActionStallAsync('ws'), { stalled: false, reasons: [] })
  } finally {
    await db.close()
  }
})

const runwayRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/lead`, 50).filter((row: any) => row.metadata?.kind === 'capacity_runway')

test('the runtime posts one deduplicated capacity_runway delta per distinct picture and a queue-empty check-in re-evaluates immediately', async () => {
  const { db, service } = await newService()
  const wsId = 'ws-runway-runtime'
  try {
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Runway', paths: ['/tmp/ws-runway-runtime'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-runway-lead', metadata: { nonTerminal: true } })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-runway-dev', metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-runway-dev' })
    await service.createTaskAsync({
      listId: `work::workspace-${wsId}`, title: 'Unfinished spec', status: 'draft', priority: 2, complexity: 1,
      metadata: { workspaceId: wsId, requiredRoles: ['dev'] }
    })

    const first = await service.evaluateCapacityRunwayAsync(wsId, { trigger: 'manual' })
    assert.ok(first)
    assert.equal(first!.attention, true, 'an idle dev with only an incomplete draft is a short lane')
    assert.equal(first!.recommendations[0]?.kind, 'promote-spec')
    assert.equal(runwayRows(service, wsId).length, 1, 'one durable delta on the lead channel')

    const again = await service.evaluateCapacityRunwayAsync(wsId, { trigger: 'idle_tick' })
    assert.equal(again!.fingerprint, first!.fingerprint)
    assert.equal(runwayRows(service, wsId).length, 1, 'an unchanged picture is not re-posted')

    const report = await service.workspaceIdleReport(wsId)
    assert.equal(report.capacityRunway?.fingerprint, first!.fingerprint, 'the idle report carries the same classification')

    // The dev's own check-in reads an empty queue: that is evidence, and it re-evaluates now.
    const work = await service.workspaceMyWork(wsId, dev.id, 5)
    assert.ok(work.ok)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(runwayRows(service, wsId).length, 1, 'the same picture is still one delta even when re-triggered by a queue-empty report')

    // The lead promotes the draft: the runway recovers and the memory clears.
    // The scheduler may have raised its own lead checkpoint task by now; pick the draft by title.
    const draft = (await service.getTaskGraphAsync(`work::workspace-${wsId}`)).tasks.find((task) => task.title === 'Unfinished spec')!
    // The scheduler stamped the draft 'held' for the checkpoint; a promotion clears that verdict
    // the way the backlog promoter does, otherwise the task stays a lead-lane container.
    await service.updateTaskAsync({
      id: draft.id, status: 'ready', actorAgentId: lead.id,
      metadata: { acceptanceCriteria: ['done'], testPlan: ['n/a'], backlogDecision: { outcome: 'promoted', reasonCode: 'lead_promoted' } }
    })
    const healthy = await service.evaluateCapacityRunwayAsync(wsId, { trigger: 'manual' })
    assert.equal(healthy!.attention, false)
    assert.equal(runwayRows(service, wsId).length, 1)
  } finally {
    await db.close()
  }
})

test('a busy lane with no next ready task warns before its active worker finishes, once per unchanged picture', async () => {
  const { db, service } = await newService()
  const wsId = 'ws-runway-busy-empty-next'
  try {
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Runway busy next queue', paths: [`/tmp/${wsId}`] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-runway-busy-lead', metadata: { nonTerminal: true } })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-runway-busy-dev', metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-runway-busy-dev' })
    const activeTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`, title: 'Active worker slice', status: 'ready', priority: 2, complexity: 1,
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id,
        acceptanceCriteria: ['A next task is ready.'], testPlan: ['Inspect the ready lane.']
      }
    })
    await service.updateTaskAsync({ id: activeTask.id, status: 'in_progress', actorAgentId: dev.id })

    const report = await service.evaluateCapacityRunwayAsync(wsId, { trigger: 'manual' })
    const lane = report!.lanes.find((entry) => entry.lane === 'dev')!
    assert.equal(lane.readyCount, 0)
    assert.deepEqual(lane.busyAgentIds, [dev.id])
    assert.equal(lane.runwayThreshold, 1)
    assert.equal(lane.belowRunway, true)
    assert.match(summarizeCapacityRunway(report!), /dev: 0 ready .*1 busy/)
    assert.match(summarizeCapacityRunway(report!), /prepare the next executable slice/i)
    assert.equal(runwayRows(service, wsId).length, 1, 'the lead gets an early warning while the worker is still active')

    const unchanged = await service.evaluateCapacityRunwayAsync(wsId, { trigger: 'idle_tick' })
    assert.equal(unchanged!.fingerprint, report!.fingerprint)
    assert.equal(runwayRows(service, wsId).length, 1, 'an unchanged depleted next queue does not emit repeated warnings')
  } finally {
    await db.close()
  }
})

test('queue-empty evidence from an idle fleet is one evaluation per workspace window, not one graph build per agent', async () => {
  const { db, service } = await newService()
  const wsId = 'ws-runway-floor'
  try {
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Runway floor', paths: ['/tmp/ws-runway-floor'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-floor-lead', metadata: { nonTerminal: true } })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    let evaluations = 0
    const originalEvaluate = service.evaluateCapacityRunwayAsync.bind(service)
    ;(service as any).evaluateCapacityRunwayAsync = async (workspaceId: string, input: any) => { evaluations += 1; return originalEvaluate(workspaceId, input) }

    const agents = []
    for (let index = 0; index < 5; index += 1) {
      const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: `sess-floor-dev-${index}`, metadata: { nonTerminal: true } })
      await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: `sess-floor-dev-${index}` })
      agents.push(dev)
    }
    evaluations = 0
    for (let round = 0; round < 2; round += 1) {
      for (const dev of agents) service.noteAgentQueueEmpty(wsId, dev.id)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(evaluations, 1, 'ten queue-empty reports from five agents inside one window evaluate once')
    assert.ok(service.getCapacityRunwayReport(wsId), 'the single evaluation still produced the report')
  } finally {
    await db.close()
  }
})
