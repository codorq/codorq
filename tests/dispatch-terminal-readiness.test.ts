import { WakeTargetObservationPass } from '../src/core/wake-target-observation.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { selectRoleReadyWakeCandidate, roleReadyWakeObservationCandidates, type RoleReadyWakeInput } from '../src/core/scheduler-wake.js'
import { occupiedAgentIdsFromGraph, occupiedAgentIdsForDispatchFromGraph } from '../src/core/task-visibility.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import type { TerminalBindingRecord } from '../src/core/terminal-binding-types.js'
import type { AsyncTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { testFixturePath } from './support/fixture-paths.js'

const at = '2026-11-04T04:00:00.000Z'
const idle = '› \n'
const modal = 'Allow command?\n❯ 1. Yes\n  2. No\n'
const busy = '✢ Working…\n❯ \n'
const draft = '❯ keep my operator draft\n'

function fixture() {
  const agents = ['a', 'b'].map<AgentInstanceRecord>((id, index) => ({
    id, workspaceId: 'ws', family: 'codex', roles: ['dev'], status: 'idle',
    displayName: id, agentInstanceId: id, logicalName: id, operatorLabel: id,
    isLead: false, isLive: true, sessionId: `session-${id}`, metadata: {},
    registeredAt: index === 0 ? at : '2026-11-04T04:00:01.000Z'
  }))
  const bindings = agents.map((agent, index) => ({
    id: `binding-${agent.id}`, agentId: agent.id, workspaceId: 'ws', sessionId: agent.sessionId,
    status: 'live', tmuxPaneId: `%${index + 900}`, tmuxSessionName: 'tns-dispatch-fixture',
    tmuxWindowIndex: 0, tmuxPaneIndex: index, createdAt: at, updatedAt: at
  } as TerminalBindingRecord))
  const captures = new Map(bindings.map(binding => [binding.tmuxPaneId!, idle]))
  const calls: string[][] = []
  const runner: AsyncTmuxRunner = async args => {
    calls.push([...args])
    // No real tmux, process table, provider input, file setup or DB in this fixture.
    assert.equal(args[0], 'capture-pane', 'preselection must never write or signal a pane')
    const target = args[args.indexOf('-t') + 1]
    const text = captures.get(target)
    return { status: text === undefined ? 1 : 0, stdout: text ?? '', stderr: '' }
  }
  // Exercise the real preselection reader without starting a service, DB or timers.
  const service = Object.create(MemoryService.prototype) as any
  service.roleReadyWakeObservationPasses = new Map()
  service.options = { tmuxRunner: () => assert.fail('synchronous preselection is forbidden'), tmuxRunnerAsync: runner }
  const task = {
    id: 'ready', listId: 'work::workspace-ws', title: 'Work', status: 'ready', priority: 1, complexity: 3,
    ownerAgent: null, tags: [], createdAt: at, updatedAt: at, lastMcpSessionId: 'fixture',
    metadata: { workspaceId: 'ws', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] },
    dependsOn: [], blockedBy: [], isReady: true
  } as any
  const input: RoleReadyWakeInput = {
    task, graph: { list: null, tasks: [task], dependencies: [] }, workspace: null,
    agents, bindings, agentRoutingScores: new Map(agents.map(agent => [agent.id, 3])),
    occupiedAgentIds: new Set(), refusals: new Map()
  }
  return { agents, bindings, captures, calls, service, task, input }
}

async function prepared(f: ReturnType<typeof fixture>, input = f.input, pass = f.service.newRoleReadyObservationPass()) {
  return f.service.prepareRoleReadyWakeInputAsync(input, pass)
}

for (const [capture, reason] of [
  [modal, 'target_permission_modal'],
  [busy, 'target_busy_agent_work_visible'],
  [draft, 'user_input_present']
] as const) {
  test(`role-ready selection skips current ${reason} and offers another eligible actor`, async () => {
    const f = fixture()
    f.captures.set('%900', capture)
    assert.equal(selectRoleReadyWakeCandidate(await prepared(f))?.agent.id, 'b')
    assert.equal(f.input.refusals?.get('a'), reason)
    // A different ready task must not select the same undeliverable target again.
    const next = { ...f.input, task: { ...f.task, id: 'second' } }
    assert.equal(selectRoleReadyWakeCandidate(await prepared(f, next))?.agent.id, 'b')
    assert.ok(f.calls.length > 0)
    assert.ok(f.calls.every(call => call[0] === 'capture-pane'), 'no pane write or signal')
  })
}

test('no alternative waits with exact refusal, then the cleared native dialog is eligible next selection', async () => {
  const f = fixture()
  f.input.agents = [f.agents[0]]
  f.captures.set('%900', modal)
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f)), null)
  assert.equal(f.input.refusals?.get('a'), 'target_permission_modal')
  assert.equal(f.task.metadata.assignedAgentId, undefined, 'selection acquires no stranded assignment')
  f.captures.set('%900', idle)
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f))?.agent.id, 'a', 'no historical blacklist or retry timer')
})

test('read failures and current session mismatch cannot qualify a candidate; a new binding uses only its current pane', async () => {
  const f = fixture()
  f.captures.delete('%900')
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f))?.agent.id, 'b')
  assert.equal(f.input.refusals?.get('a'), 'wake_target_state_unreadable')
  f.agents[0].sessionId = 'session-a-new'
  f.calls.length = 0
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f))?.agent.id, 'b')
  assert.equal(f.input.refusals?.get('a'), 'wake_target_session_unverified')
  assert.ok(f.calls.every(call => !call.includes('%900')), 'stale session must not trigger a pane read')
  f.bindings[0] = { ...f.bindings[0], id: 'binding-a-new', sessionId: 'session-a-new', tmuxPaneId: '%990' }
  f.captures.set('%900', modal)
  f.captures.set('%990', idle)
  f.calls.length = 0
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f))?.agent.id, 'a')
  assert.ok(f.calls.every(call => !call.includes('%900')), 'old pane/failure state cannot poison the new binding')
})

test('a held old claim retains generic ownership but does not block independent dispatch', async () => {
  const f = fixture()
  f.captures.set('%900', modal)
  const held = { ...f.task, id: 'old-qa', status: 'qa_in_progress', releaseExecution: 'hold',
    metadata: { assignedAgentId: 'b', blockedReason: 'Await independent admission' } }
  f.input.graph.tasks.push(held)
  assert.equal(occupiedAgentIdsFromGraph(f.input.graph).has('b'), true)
  f.input.occupiedAgentIds = occupiedAgentIdsForDispatchFromGraph(f.input.graph)
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f))?.agent.id, 'b')
  assert.equal(f.input.refusals?.get('a'), 'target_permission_modal')
  assert.equal(f.input.refusals?.get('b'), undefined)
  assert.equal(held.status, 'qa_in_progress')
  assert.equal(held.metadata.assignedAgentId, 'b')
})

test('held-only dispatch availability never bypasses visible busy work or a mixed live claim', async () => {
  for (const mixed of [false, true]) {
    const f = fixture()
    f.captures.set('%900', modal)
    f.captures.set('%901', busy)
    f.input.graph.tasks.push({ ...f.task, id: 'held', status: 'qa_in_progress', releaseExecution: 'hold', metadata: { assignedAgentId: 'b' } })
    if (mixed) f.input.graph.tasks.push({ ...f.task, id: 'running', status: 'in_progress', metadata: { assignedAgentId: 'b' } })
    f.input.occupiedAgentIds = occupiedAgentIdsForDispatchFromGraph(f.input.graph)
    assert.equal(selectRoleReadyWakeCandidate(await prepared(f)), null)
    assert.equal(f.input.refusals?.get('b'), mixed ? 'agent_occupied' : 'target_busy_agent_work_visible')
  }
})

test('role, SoD, capacity, family and pin refusals remain stronger than terminal availability', async () => {
  for (const [kind, reason] of [
    ['role', 'role_mismatch'], ['sod', 'separation_of_duties'],
    ['paused', 'agent_paused'], ['family', 'agent_family_paused:codex'],
    ['capacity', 'not_dispatchable_provider_capacity_blocked']
  ] as const) {
    const f = fixture()
    f.captures.set('%900', modal)
    f.input.graph.tasks.push({ ...f.task, id: 'held-qa', status: 'qa_in_progress', releaseExecution: 'hold', metadata: { assignedAgentId: 'b' } })
    f.input.occupiedAgentIds = occupiedAgentIdsForDispatchFromGraph(f.input.graph)
    if (kind === 'role') f.agents[1].roles = ['qa']
    if (kind === 'sod') {
      f.task.status = 'ready_for_review'
      f.task.metadata = { ...f.task.metadata, requiredRoles: ['reviewer'], lastImplementerAgentId: 'b' }
      f.agents.forEach(agent => { agent.roles = ['reviewer'] })
    }
    if (kind === 'paused') f.agents[1].metadata = { paused: true }
    if (kind === 'family') f.input.pausedFamilies = new Set(['codex'])
    if (kind === 'capacity') f.input.dispatchDiagnostics = new Map([
      ['b', { reason: 'provider_capacity_blocked', details: 'Quota hold' }]
    ])
    assert.equal(selectRoleReadyWakeCandidate(await prepared(f)), null, kind)
    assert.equal(f.input.refusals?.get('b'), reason, kind)
    assert.ok(f.calls.every(call => !call.includes('%901')), 'ineligible alternatives need no pane read')
  }
  const f = fixture()
  f.task.metadata.routing = { implementationAssignedAgentId: 'a' }
  f.captures.set('%900', modal)
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f)), null, 'a lead lane pin must not be replaced')
})

test('a release-held task refuses before any terminal observation', async () => {
  const f = fixture()
  f.task.releaseExecution = 'hold'
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f)), null)
  assert.equal(f.calls.length, 0)
})

function schedulerHarness(f: ReturnType<typeof fixture>) {
  const assigned: string[] = []
  const refused: Array<{ reason: string; notes: string }> = []
  const attention: string[] = []
  const service = f.service
  service.options.runtimeLogger = { warn: (...args: unknown[]) => assert.fail(`unexpected scheduler error: ${JSON.stringify(args)}`) }
  service.getWorkspaceByIdAsync = async () => ({ id: 'ws', status: 'active', metadata: {} })
  service.getTaskGraphAsync = async () => f.input.graph
  service.getTaskByIdAsync = async () => f.task
  service.listTerminalBindings = async () => f.bindings
  service.getDispatchableAgentsAsync = async () => ({ dispatchable: f.input.agents, diagnostics: [] })
  service.listCapabilityMatrixAsync = async () => []
  service.readWorkspaceFamilyPauses = () => []
  service.assignTaskForIdleWakeAsync = async (_workspace: string, task: any, agent: AgentInstanceRecord) => {
    assigned.push(agent.id)
    task.metadata = { ...task.metadata, assignedAgentId: agent.id }
    return task
  }
  service.maybeWakeAssignedAgentAsync = async () => ({ ok: true })
  service.recordSchedulerWakeAsync = async () => undefined
  service.recordDispatchRefusalAsync = async (_workspace: string, _task: unknown, reason: string, notes: string) => {
    refused.push({ reason, notes })
  }
  service.maybeEmitNoSuitableWakeAttention = async (input: { reason: string }) => { attention.push(input.reason) }
  service.writeSchedulerTaskStateAsync = async (_workspace: string, task: any, input: { metadata: object }) => {
    task.metadata = input.metadata
    return true
  }
  return { assigned, refused, attention }
}

test('event-triggered assignment uses the terminal veto and records exact no-alternative attention', async () => {
  for (const alternative of [true, false]) {
    const f = fixture()
    const h = schedulerHarness(f)
    f.captures.set('%900', modal)
    if (!alternative) f.captures.set('%901', modal)
    await f.service.maybeWakeRoleReadyAgentForTaskAsync(f.task, 'task_created')
    assert.ok(f.calls.every(call => call[0] === 'capture-pane'), 'no pane write or signal')
    assert.deepEqual(h.assigned, alternative ? ['b'] : [])
    if (!alternative) {
      assert.equal(h.refused[0]?.reason, 'target_permission_modal')
      assert.match(h.refused[0]?.notes, /a: target_permission_modal/)
      assert.match(h.attention[0], /b: target_permission_modal/)
      assert.equal(f.task.metadata.assignedAgentId, undefined)
    }
  }
})

test('event-triggered assignment routes new work past a held-only claim without releasing it', async () => {
  const f = fixture()
  const h = schedulerHarness(f)
  f.captures.set('%900', modal)
  const held = { ...f.task, id: 'old-qa', status: 'qa_in_progress', releaseExecution: 'hold', metadata: { assignedAgentId: 'b' } }
  f.input.graph.tasks.push(held)
  const before = JSON.stringify(held)
  await f.service.maybeWakeRoleReadyAgentForTaskAsync(f.task, 'task_created')
  assert.deepEqual(h.assigned, ['b'], 'the actual service assignment path uses dispatch-only occupancy')
  assert.equal(JSON.stringify(held), before)
})

test('event-triggered assignment still refuses normal, mixed and visibly busy held owners', async () => {
  for (const kind of ['normal', 'mixed', 'busy'] as const) {
    const f = fixture()
    const h = schedulerHarness(f)
    f.captures.set('%900', modal)
    if (kind !== 'normal') f.input.graph.tasks.push({ ...f.task, id: 'held', status: 'qa_in_progress', releaseExecution: 'hold', metadata: { assignedAgentId: 'b' } })
    if (kind !== 'busy') f.input.graph.tasks.push({ ...f.task, id: 'running', status: 'in_progress', metadata: { assignedAgentId: 'b' } })
    else f.captures.set('%901', busy)
    await f.service.maybeWakeRoleReadyAgentForTaskAsync(f.task, 'task_created')
    assert.deepEqual(h.assigned, [], kind)
    assert.equal(f.task.metadata.assignedAgentId, undefined, kind)
  }
})

test('delivery-race fallback also checks current terminal state and retains exact alternate refusal', async () => {
  for (const alternative of [true, false]) {
    const f = fixture()
    const h = schedulerHarness(f)
    f.task.metadata.assignedAgentId = 'a'
    if (!alternative) f.captures.set('%901', modal)
    await f.service.recoverFailedRoleReadyWakeAsync({
      workspaceId: 'ws', taskId: f.task.id, listId: f.task.listId, title: f.task.title,
      status: 'ready', failedAgent: f.agents[0], failedReason: 'target_busy_agent_work_visible',
      failedTarget: 'tns-dispatch-fixture:0.0', triggerReason: 'role_ready'
    })
    assert.ok(f.calls.every(call => call[0] === 'capture-pane'), 'no pane write or signal')
    assert.deepEqual(h.assigned, alternative ? ['b'] : [])
    assert.equal(f.task.metadata.lastWakeDeliveryFailure.failedReason, 'target_busy_agent_work_visible')
    if (!alternative) {
      assert.equal(f.task.metadata.lastWakeDeliveryFailure.candidateRefusals.b, 'target_permission_modal')
      assert.match(h.attention[0], /target_busy_agent_work_visible;.*b: target_permission_modal/)
      assert.equal(f.task.metadata.assignedAgentId, undefined)
    }
  }
})

test('one pass caches current binding/session captures across tasks and source fallback ranking', async () => {
  const f = fixture()
  f.captures.set('%900', modal)
  const pass = f.service.newRoleReadyObservationPass()
  const first = await prepared(f, f.input, pass)
  assert.equal(selectRoleReadyWakeCandidate(first)?.agent.id, 'b')
  const second = await prepared(f, { ...f.input, task: { ...f.task, id: 'another' } }, pass)
  assert.equal(selectRoleReadyWakeCandidate(second)?.agent.id, 'b')
  assert.equal(f.calls.length, 2, 'one styled capture per current scope across both tasks')
  f.task.status = 'ready_for_review'
  f.agents.forEach(agent => { agent.roles = ['reviewer'] })
  f.task.metadata = { workspaceId: 'ws', requiredRoles: ['reviewer'], lastImplementerAgentId: 'integrator',
    sourceSodActors: { implementers: [], reviewers: ['a', 'b'] },
    routing: { sodSourceFallback: { authorization: {
      authorizedBy: 'lead', authorizedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(), reason: 'Explicit source-only fixture authorization',
      allowSourceImplementers: false
    } } }
  }
  const fallback = await prepared(f, f.input, pass)
  assert.equal(selectRoleReadyWakeCandidate(fallback)?.sodSourceFallbackSelection?.selectedAgentId, 'b')
  assert.equal(f.calls.length, 2, 'source fallback reuses the pass, not a second round of native captures')
  // Ranking repeatedly from a snapshot is synchronous data work and cannot call the adapters.
  selectRoleReadyWakeCandidate(fallback)
  selectRoleReadyWakeCandidate(fallback)
  assert.equal(f.calls.length, 2)
})

test('pending asynchronous capture yields to unrelated work and times out without allowing assignment', async () => {
  const f = fixture()
  let calls = 0
  let late: ((value: { status: number; stdout: string; stderr: string }) => void) | undefined
  const pass = new WakeTargetObservationPass(async () => {
    calls++
    return new Promise(resolve => { late = resolve })
  }, { budgetMs: 1000, captureMs: 30, maxTargets: 8, concurrency: 1 })
  const candidates = roleReadyWakeObservationCandidates({ ...f.input, agents: [f.agents[0]] })
  let completed = false
  const pending = pass.prepare(candidates).then(value => { completed = true; return value })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls, 1)
  assert.equal(completed, false, 'a pending capture does not block the event loop')
  const observations = await pending
  assert.equal(selectRoleReadyWakeCandidate({ ...f.input, agents: [f.agents[0]], wakeTargetObservations: observations }), null)
  assert.equal(f.input.refusals?.get('a'), 'wake_target_state_timeout')
  late?.({ status: 0, stdout: idle, stderr: '' })
  await new Promise<void>(resolve => setImmediate(resolve))
  const afterLateResult = await pass.prepare(candidates)
  assert.equal(selectRoleReadyWakeCandidate({ ...f.input, agents: [f.agents[0]], wakeTargetObservations: afterLateResult }), null,
    'late success cannot turn a timed-out observation into permission')
  assert.equal(calls, 1)
})

test('aggregate deadline and target cap bound captures across many ready tasks and candidates', async () => {
  const f = fixture()
  let calls = 0
  const pass = new WakeTargetObservationPass(async (_args, options) => {
    calls++
    assert.ok(options.timeoutMs <= 20)
    return new Promise(() => {}) // deliberately ignores AbortSignal; the pass still settles
  }, { budgetMs: 20, captureMs: 100, maxTargets: 8, concurrency: 1 })
  const snapshot = await pass.prepare(roleReadyWakeObservationCandidates(f.input))
  assert.equal(calls, 1, 'the queue starts no second child after the aggregate deadline')
  for (let index = 0; index < 10; index++) {
    const input = { ...f.input, task: { ...f.task, id: `queued-${index}` } }
    assert.equal(selectRoleReadyWakeCandidate(await prepared(f, input, pass)), null)
  }
  assert.equal(calls, 1, 'later tasks cannot renew the pass deadline or retry a capture')
  assert.ok(Date.now() >= snapshot.expiresAt)

  let boundedCalls = 0
  const capped = new WakeTargetObservationPass(async () => {
    boundedCalls++
    return { status: 0, stdout: idle, stderr: '' }
  }, { budgetMs: 1000, captureMs: 100, maxTargets: 1, concurrency: 1 })
  const cappedInput = await prepared(f, f.input, capped)
  assert.equal(boundedCalls, 1)
  assert.equal(selectRoleReadyWakeCandidate(cappedInput)?.agent.id, 'a')
  f.agents[0].sessionId = 'new-session'
  f.bindings[0].sessionId = 'new-session'
  f.bindings[0].id = 'new-binding'
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f, f.input, capped)), null,
    'a new scope cannot adopt old bytes or silently exceed the target cap')
  assert.equal(boundedCalls, 1)
})

test('a custom synchronous delivery adapter without an async capture adapter refuses without calling it', async () => {
  const f = fixture()
  delete f.service.options.tmuxRunnerAsync
  assert.equal(selectRoleReadyWakeCandidate(await prepared(f)), null)
  assert.equal(f.calls.length, 0)
  assert.equal(f.input.refusals?.get('a'), 'wake_target_state_unreadable')
})

test('socket and binding changes cannot adopt another terminal server observation', async () => {
  const f = fixture()
  f.input.agents = [f.agents[0]]
  const calls: string[][] = []
  const pass = new WakeTargetObservationPass(async args => {
    calls.push([...args])
    return { status: 0, stdout: idle, stderr: '' }
  })
  const first = await prepared(f, f.input, pass)
  f.bindings[0].tmuxSocketPath = '/fixture/another-server'
  assert.equal(selectRoleReadyWakeCandidate({ ...f.input, wakeTargetObservations: first.wakeTargetObservations }), null)
  const renewed = await prepared(f, f.input, pass)
  assert.equal(selectRoleReadyWakeCandidate(renewed)?.agent.id, 'a')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].slice(0, 3), ['-S', '/fixture/another-server', 'capture-pane'])
})

test('concurrent event preparations share one current workspace pass instead of multiplying captures', async () => {
  const f = fixture()
  const first = f.service.newRoleReadyObservationPass('ws')
  const second = f.service.newRoleReadyObservationPass('ws')
  assert.equal(first, second)
  await Promise.all([
    prepared(f, f.input, first),
    prepared(f, { ...f.input, task: { ...f.task, id: 'concurrent' } }, second)
  ])
  assert.equal(f.calls.length, 2)
})

test('an event-triggered stale reviewer retry observes and delivers once', async () => {
  const f = fixture()
  const h = schedulerHarness(f)
  f.task.status = 'ready_for_review'
  f.agents[0].roles = ['reviewer']
  f.bindings[0].status = 'stale'
  f.service.reviewerBindingRefreshes = new WeakMap()
  let refreshes = 0
  let deliveries = 0
  f.service.refreshReviewerBindingAsync = async (_agent: AgentInstanceRecord, binding: TerminalBindingRecord) => {
    refreshes++
    return { ...binding, status: 'live' }
  }
  f.service.maybeWakeAssignedAgentAsync = async () => {
    deliveries++
    return { ok: true }
  }
  f.captures.set('%900', busy)
  await f.service.maybeWakeRoleReadyAgentForTaskAsync(f.task, 'task_updated')
  assert.equal(deliveries, 0)
  assert.match(h.refused[0]?.notes, /a: target_busy_agent_work_visible/)

  f.service.roleReadyWakeObservationPasses.clear()
  f.captures.set('%900', idle)
  await f.service.maybeWakeRoleReadyAgentForTaskAsync(f.task, 'task_updated')
  await f.service.maybeWakeRoleReadyAgentForTaskAsync(f.task, 'task_updated')
  assert.deepEqual(h.assigned, ['a'])
  assert.equal(deliveries, 1)
  assert.equal(refreshes, 2, 'one refresh in each independent pass')
  assert.equal(f.calls.length, 2, 'one terminal observation in each independent pass')
})

test('review dispatch proves an age-stale binding before observation without bypassing terminal guards', async () => {
  const db = await createTestMemoryDb()
  const paneId = '%900482'
  const provider = providerProcessFixture([{ id: paneId, session: 'tns-review-freshness', family: 'codex', index: 1 }])
  const machine = 'reviewer-ownership-fixture'
  const f = fixture()
  let processBirth = provider.processStartTimeReader()
  const service = new MemoryService(db, {
    dataDir: testFixturePath('review-dispatch-freshness'),
    namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false,
    backgroundTimersDisabled: true, hostMachineIdReader: () => machine,
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    processLister: provider.processLister,
    processStartTimeReader: () => processBirth,
    tmuxRunner: args => provider.evidence(args) ?? { status: 1, stdout: '', stderr: 'unmodeled fixture call' },
    tmuxRunnerAsync: f.service.options.tmuxRunnerAsync
  })
  try {
    service.upsertWorkspace({ id: 'ws', title: 'Review freshness', paths: [testFixturePath('review-workspace')] })
    const reviewer = await service.registerAgentInstance({ workspaceId: 'ws', family: 'codex', roles: ['reviewer'], sessionId: 'reviewer-session' })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws', agentId: reviewer.id, sessionId: 'reviewer-session', primaryPaneId: paneId })
    const internals = service as any
    const task = { ...f.task, status: 'ready_for_review', metadata: { workspaceId: 'ws', requiredRoles: ['reviewer'] } }
    const input = {
      ...f.input, task, graph: { ...f.input.graph, tasks: [task] }, agents: [reviewer],
      agentRoutingScores: new Map([[reviewer.id, 3]])
    }
    const clock = Date.now()
    // Keep the durable session setup in real time. Only the binding age and selection clock are synthetic.
    const RealDate = Date
    globalThis.Date = class extends RealDate {
      constructor(value: string | number = clock) { super(value) }
      static override now() { return clock }
    } as DateConstructor
    try {
      for (const [name, age, status, capture, expected] of [
        ['idle at 10.001 s', 10_001, 'live', idle, 'selected'],
        ['idle at 13.5 s', 13_500, 'live', idle, 'selected'],
        ['busy at 13.5 s', 13_500, 'live', busy, 'target_busy_agent_work_visible'],
        ['operator draft', 13_500, 'live', draft, 'user_input_present'],
        ['closed binding', 13_500, 'transport_dead', idle, 'no_live_terminal_binding'],
        ['replaced binding', 13_500, 'replaced', idle, 'no_live_terminal_binding'],
        ['explicit stale marker', 13_500, 'stale', idle, 'no_live_terminal_binding'],
        ['wrong session', 13_500, 'live', idle, 'no_live_terminal_binding'],
        ['expired agent', 13_500, 'live', idle, 'no_live_terminal_binding'],
        ['reused process', 13_500, 'live', idle, 'no_live_terminal_binding'],
        ['closed pane', 13_500, 'live', idle, 'no_live_terminal_binding']
      ] as const) {
        const previous = new Date(clock - age).toISOString()
        db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ?, status = ? WHERE agent_id = ?')
          .run(previous, status, reviewer.id)
        if (name === 'reused process') processBirth = '2020-01-02T00:00:00.000Z'
        if (name === 'closed pane') provider.retire(paneId)
        f.captures.set(paneId, capture)
        f.calls.length = 0
        input.bindings = await service.listTerminalBindings('ws')
        if (name === 'wrong session') input.agents = [{ ...reviewer, sessionId: 'different-session' }]
        if (name === 'expired agent') db.raw().prepare('UPDATE agent_instances SET expires_at = ? WHERE id = ?').run(previous, reviewer.id)
        input.refusals = new Map()
        const pass = internals.newRoleReadyObservationPass()
        const [prepared, repeated] = await Promise.all([
          internals.prepareRoleReadyWakeInputAsync(input, pass),
          internals.prepareRoleReadyWakeInputAsync(input, pass)
        ])
        for (const result of [prepared, repeated]) {
          const selected = selectRoleReadyWakeCandidate(result)
          assert.equal(selected?.agent.id === reviewer.id ? 'selected' : input.refusals.get(reviewer.id), expected, name)
        }
        const observed = expected !== 'no_live_terminal_binding'
        assert.equal(f.calls.length, observed ? 1 : 0, name)
        const [binding] = await service.listTerminalBindings('ws')
        assert.equal(binding.lastHeartbeatAt, observed ? new Date(clock).toISOString() : previous, name)
        processBirth = provider.processStartTimeReader()
        input.agents = [reviewer]
        if (name === 'expired agent') db.raw().prepare('UPDATE agent_instances SET expires_at = NULL WHERE id = ?').run(reviewer.id)
      }
    } finally {
      globalThis.Date = RealDate
    }
  } finally {
    await db.close()
  }
})
