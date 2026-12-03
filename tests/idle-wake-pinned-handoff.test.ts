process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { agentHasPinnedLifecycleHandoff } from '../src/core/scheduler-wake.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

// Diagnosis 173db999. An unassigned review or QA handoff pinned to an idle agent was refused as
// agent_occupied for hours because the idle-wake pass had already reserved that agent for an older
// tested delivery assignment, and a failed idle wake never released its reservation. A pin only
// routes: the handoff still has to pass the guarded role-ready selection.

const graphOf = (...tasks: Array<Record<string, unknown>>) => ({
  list: null,
  dependencies: [],
  tasks: tasks.map((task, index) => ({
    id: `t${index}`, listId: 'l', title: `Task ${index}`, priority: 1, createdAt: '', updatedAt: '',
    dependsOn: [], blockedBy: [], isReady: false, metadata: {}, ...task
  }))
}) as any

test('a pinned handoff is recognised only while it is unassigned, unblocked and pinned to the agent', () => {
  const pinned = (extra: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) => ({
    status: 'ready_for_review', metadata: { routing: { reviewAssignedAgentId: 'eta' }, ...metadata }, ...extra
  })
  assert.equal(agentHasPinnedLifecycleHandoff(graphOf(pinned()), 'eta'), true)
  assert.equal(agentHasPinnedLifecycleHandoff(graphOf({ status: 'ready_for_qa', metadata: { qaAssignedAgentId: 'eta' } }), 'eta'), true)
  assert.equal(agentHasPinnedLifecycleHandoff(graphOf(pinned()), 'beta'), false, 'pinned to another agent')
  assert.equal(agentHasPinnedLifecycleHandoff(graphOf(pinned({}, { assignedAgentId: 'eta' })), 'eta'), false, 'already assigned work is not a pinned handoff')
  assert.equal(agentHasPinnedLifecycleHandoff(graphOf(pinned({ blockedBy: ['dep'] })), 'eta'), false, 'blocked')
  assert.equal(agentHasPinnedLifecycleHandoff(graphOf(pinned({ status: 'review_in_progress' })), 'eta'), false, 'only waiting stages')
  assert.equal(agentHasPinnedLifecycleHandoff(graphOf(pinned({ status: 'tested' })), 'eta'), false, 'tested delivery is not a handoff')
})

type Sent = { taskId: string; agentId: string; reason: string }

async function newService() {
  const provider = providerProcessFixture()
  const runner: TmuxRunner = (args) => {
    const evidence = provider.evidence(args)
    if (evidence) return evidence
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
    if (args[0] === 'capture-pane') return { status: 0, stdout: '› \n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-idle-pinned-'))
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    // runIdleWakeTick returns at once when the scheduler is disabled; the timers stay off so the
    // test drives the single tick itself.
    backgroundTimersDisabled: true,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => undefined,
    dataDir,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunnerAsync: provider.observationRunner(),
    tmuxRunner: runner
  })
  // Every wake the tick attempts, from any mechanism. Besides the idle sweep under test, the tick
  // also runs assigned-not-claimed redrives, which send their own reasons, so the cases below look
  // only at the sweep's own `idle_tick` wakes.
  const all: Sent[] = []
  const idleOutcome: { taskId?: string; result?: { ok: boolean; reason?: string } } = {}
  // Wake delivery is the live-resource boundary: record who is woken for which task and answer
  // from a script, so no pane is touched. The scripted failure applies once, to the sweep's own
  // wake for one named task.
  ;(service as any).sendWakeToBindingAsync = async (input: { taskId: string; agent: { id: string }; reason: string }) => {
    all.push({ taskId: input.taskId, agentId: input.agent.id, reason: input.reason })
    if (input.reason === 'idle_tick' && idleOutcome.result && idleOutcome.taskId === input.taskId) {
      const result = idleOutcome.result
      idleOutcome.result = undefined
      return result
    }
    return { ok: true }
  }
  const idleSends = () => all.filter((entry) => entry.reason === 'idle_tick').map(({ taskId, agentId }) => ({ taskId, agentId }))
  return { db, service, provider, all, idleOutcome, idleSends, close: async () => { await db.close(); rmSync(dataDir, { recursive: true, force: true }) } }
}

async function bound(
  fixture: Awaited<ReturnType<typeof newService>>,
  wsId: string,
  session: string,
  pane: number,
  roles: Array<'dev' | 'reviewer'>
) {
  const { service, provider } = fixture
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles, sessionId: session })
  const tmux = { tmuxSessionName: `tns-codorq-ph-${wsId}`, primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(pane) }
  provider.declare({ id: tmux.primaryPaneId, session: tmux.tmuxSessionName, window: 0, index: pane, family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: session, ...tmux })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId: session, tmuxSessionName: tmux.tmuxSessionName, tmuxWindowIndex: 0, tmuxPaneIndex: pane, tmuxPaneId: tmux.primaryPaneId })
  return agent
}

async function writeTaskRow(service: MemoryService, wsId: string, taskId: string, metadata: Record<string, unknown>, status: string) {
  const adapter = (service as any).getAdapter()
  const current = (await service.getTaskByIdAsync(taskId))!.metadata ?? {}
  adapter.requireSqlite().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(status, JSON.stringify({ ...current, ...metadata }), taskId)
  ;(service as any).invalidateCaches(wsId)
}

// Created as `draft` so that creation starts no role-ready routing and sends no wake; the target
// status and metadata are then written directly, which is the persisted shape the sweep reads.
async function storedTask(service: MemoryService, wsId: string, title: string, status: string, metadata: Record<string, unknown>) {
  const task = await service.createTaskAsync({ listId: `work::workspace-${wsId}`, title, status: 'draft', actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git' } })
  await writeTaskRow(service, wsId, task.id, metadata, status)
  return task.id
}

const handoff = (reviewerId: string, implementerId: string) => ({
  requiredRoles: ['reviewer'],
  lastImplementerAgentId: implementerId,
  evidence: { branch: 'fixture', commit: 'a'.repeat(40) },
  routing: { reviewAssignedAgentId: reviewerId }
})

// The scenario is only exercised if the stored rows have the intended shape before the tick and
// nothing has been woken yet, so both are asserted instead of assumed.
async function assertPersistedShape(
  h: Awaited<ReturnType<typeof setup>>,
  expected: Array<{ id: string; status: string; assignedAgentId?: string; reviewPin?: string }>
) {
  for (const row of expected) {
    const task = await h.service.getTaskByIdAsync(row.id)
    assert.equal(task?.status, row.status, `stored status of ${row.id}`)
    assert.equal(task?.metadata?.assignedAgentId, row.assignedAgentId, `stored top-level assignee of ${row.id}`)
    if (row.reviewPin) {
      assert.equal((task?.metadata?.routing as Record<string, unknown> | undefined)?.reviewAssignedAgentId, row.reviewPin, `stored lane pin of ${row.id}`)
    }
  }
  assert.deepEqual(h.all, [], 'no wake was sent before the tick')
}

async function setup(label: string) {
  const fixture = await newService()
  const wsId = `ph-${label}-${Date.now().toString(36)}`
  await fixture.service.upsertWorkspaceAsync({ id: wsId, title: 'Pinned handoff', paths: [`/tmp/${wsId}`] })
  const reviewer = await bound(fixture, wsId, 'sess-reviewer', 1, ['dev', 'reviewer'])
  // A real, distinct implementer for the separation-of-duties controls. It has no terminal
  // binding, so the sweep never offers it work or wakes it.
  const author = await fixture.service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-author' })
  return { ...fixture, wsId, reviewer, author }
}

test('an eligible pinned review is woken ahead of an older tested delivery assignment', async () => {
  const h = await setup('eligible')
  try {
    const testedId = await storedTask(h.service, h.wsId, 'Old tested delivery', 'tested', { assignedAgentId: h.reviewer.id })
    const reviewId = await storedTask(h.service, h.wsId, 'Pinned review', 'ready_for_review', handoff(h.reviewer.id, h.author.id))
    await assertPersistedShape(h, [
      { id: testedId, status: 'tested', assignedAgentId: h.reviewer.id },
      { id: reviewId, status: 'ready_for_review', assignedAgentId: undefined, reviewPin: h.reviewer.id }
    ])
    await (h.service as any).runIdleWakeTick()

    assert.deepEqual(h.idleSends(), [{ taskId: reviewId, agentId: h.reviewer.id }], `only the handoff is woken by the sweep; the stale delivery wake yields. all wakes: ${JSON.stringify(h.all)}`)
    assert.equal((await h.service.getTaskByIdAsync(reviewId))?.metadata?.assignedAgentId, h.reviewer.id, 'the handoff is assigned through the guarded path')
    assert.equal((await h.service.getTaskByIdAsync(testedId))?.status, 'tested', 'the tested task is untouched')
  } finally { await h.close() }
})

test('an ineligible pin cannot starve the tested delivery wake', async () => {
  const h = await setup('ineligible')
  try {
    const testedId = await storedTask(h.service, h.wsId, 'Old tested delivery', 'tested', { assignedAgentId: h.reviewer.id })
    // The pinned agent is the implementer, so separation of duties refuses the handoff.
    const reviewId = await storedTask(h.service, h.wsId, 'Self review', 'ready_for_review', handoff(h.reviewer.id, h.reviewer.id))
    await assertPersistedShape(h, [
      { id: testedId, status: 'tested', assignedAgentId: h.reviewer.id },
      { id: reviewId, status: 'ready_for_review', assignedAgentId: undefined, reviewPin: h.reviewer.id }
    ])
    await (h.service as any).runIdleWakeTick()

    assert.deepEqual(h.idleSends(), [{ taskId: testedId, agentId: h.reviewer.id }], `the delivery wake is sent once the guarded selection refused the pin. all wakes: ${JSON.stringify(h.all)}`)
    assert.notEqual((await h.service.getTaskByIdAsync(reviewId))?.metadata?.assignedAgentId, h.reviewer.id, 'a pin alone is not authority')
  } finally { await h.close() }
})

test('a failed idle wake releases its reservation so a pinned handoff can still be dispatched', async () => {
  const h = await setup('failed')
  try {
    const readyId = await storedTask(h.service, h.wsId, 'Assigned ready work', 'ready', { assignedAgentId: h.reviewer.id })
    const reviewId = await storedTask(h.service, h.wsId, 'Pinned review', 'ready_for_review', handoff(h.reviewer.id, h.author.id))
    await assertPersistedShape(h, [
      { id: readyId, status: 'ready', assignedAgentId: h.reviewer.id },
      { id: reviewId, status: 'ready_for_review', assignedAgentId: undefined, reviewPin: h.reviewer.id }
    ])
    h.idleOutcome.taskId = readyId
    h.idleOutcome.result = { ok: false, reason: 'pane_busy' }
    await (h.service as any).runIdleWakeTick()

    assert.deepEqual(h.idleSends(), [{ taskId: readyId, agentId: h.reviewer.id }, { taskId: reviewId, agentId: h.reviewer.id }],
      `the failed wake did not keep the agent occupied for the rest of the sweep. all wakes: ${JSON.stringify(h.all)}`)
    assert.equal((await h.service.getTaskByIdAsync(reviewId))?.metadata?.assignedAgentId, h.reviewer.id)
  } finally { await h.close() }
})

test('a deduplicated idle wake keeps its reservation and active work still blocks dispatch', async () => {
  const h = await setup('deduped')
  try {
    const readyId = await storedTask(h.service, h.wsId, 'Assigned ready work', 'ready', { assignedAgentId: h.reviewer.id })
    const reviewId = await storedTask(h.service, h.wsId, 'Pinned review', 'ready_for_review', handoff(h.reviewer.id, h.author.id))
    await assertPersistedShape(h, [
      { id: readyId, status: 'ready', assignedAgentId: h.reviewer.id },
      { id: reviewId, status: 'ready_for_review', assignedAgentId: undefined, reviewPin: h.reviewer.id }
    ])
    h.idleOutcome.taskId = readyId
    h.idleOutcome.result = { ok: false, reason: 'duplicate_tick_rate_limited' }
    await (h.service as any).runIdleWakeTick()

    assert.deepEqual(h.idleSends(), [{ taskId: readyId, agentId: h.reviewer.id }],
      `a self-clearing duplicate is not a delivery failure and keeps the reservation. all wakes: ${JSON.stringify(h.all)}`)
    assert.notEqual((await h.service.getTaskByIdAsync(reviewId))?.metadata?.assignedAgentId, h.reviewer.id)

    // Genuine active work: an agent mid-review is never offered another task by the idle pass.
    await writeTaskRow(h.service, h.wsId, readyId, { assignedAgentId: h.reviewer.id }, 'in_progress')
    h.all.length = 0
    // The first tick started the worker-wake interval; clear it so this tick runs the sweep itself.
    ;(h.service as any).lastWorkerWakeTimes.clear()
    await (h.service as any).runIdleWakeTick()
    assert.deepEqual(h.idleSends(), [], `an agent with in-progress work receives no idle wake and no handoff. all wakes: ${JSON.stringify(h.all)}`)
  } finally { await h.close() }
})
