import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

type TmuxRunner = (args: ReadonlyArray<string>) => { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function assertSingleWakePaste(calls: string[][], target: string): void {
  const setBufferIndex = calls.findIndex((call) => call[0] === 'set-buffer')
  assert.ok(setBufferIndex >= 0, 'expected a set-buffer wake delivery')
  assert.ok(calls.slice(0, setBufferIndex).some((call) => call[0] === 'capture-pane' && call.includes(target)), 'expected pending-input capture before delivery')
  const setBuffer = calls[setBufferIndex]
  assert.equal(setBuffer[4], AUTOMATED_WAKE_PROMPT)
  assert.notEqual(setBuffer[4], 'c')
  const bufferName = setBuffer[2]
  // Delivery is verified against the pane, so capture-pane probes sit between the delivery
  // calls. Assert the delivery sequence itself rather than its absolute offsets.
  const delivery = calls.slice(setBufferIndex + 1).filter((call) => call[0] !== 'capture-pane' &&
    // A Claude wake also reads the pane mode before paste and before Enter (4965d4c5).
    !(call[0] === 'display-message' && call.includes('#{pane_in_mode}')))
  assert.deepEqual(delivery[0], ['paste-buffer', '-p', '-b', bufferName, '-t', target])
  assert.deepEqual(delivery[1], ['delete-buffer', '-b', bufferName])
  assert.deepEqual(delivery[2], ['send-keys', '-t', target, 'C-m'])
  const enterIndex = calls.findIndex((call, index) => index > setBufferIndex && call[0] === 'send-keys')
  assert.ok(calls.slice(setBufferIndex + 1, enterIndex).some((call) => call[0] === 'capture-pane' && call.includes(target)), 'expected insertion capture before Enter')
  assert.deepEqual(calls[enterIndex + 1], ['capture-pane', '-t', target, '-p', '-J', '-e'])
}

async function newService(opts: {
  tmuxRunner?: TmuxRunner
  schedulerDisabled?: boolean
  autoContinueDisabled?: boolean
  wakeLeadDebounceMs?: number
} = {}) {
  const db = await createTestMemoryDb()
  const configuredRunner = opts.tmuxRunner
  const capturePane = createPaneCaptureStub({ claudeTargets: true }) // every agent in this suite runs Claude Code
  const tmuxRunner = configuredRunner
    ? ((args: ReadonlyArray<string>) => {
      const result = configuredRunner(args)
      if (result.status === 0 && !result.stdout.trim() && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { ...result, stdout: 'claude\n' }
      }
      // Wake delivery is verified against the pane, so an empty capture would refuse every
      // send. Emulate a live pane unless the suite's own runner answered.
      if (result.status === 0 && !result.stdout) return capturePane(args) ?? result
      return result
    })
    : undefined
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    hostMachineIdReader: () => 'fixture-host-588f69f4',
    ...opts,
    tmuxRunner
  })
  return { db, service }
}

// Register an agent + runtime session WITHOUT a terminal binding. Binding is
// added later (via bindAgent) so the task-creation wake no-ops against a null
// binding and never pollutes the auto-continue assertions.
async function registerAgent(service: MemoryService, wsId: string, roles: string[], session: string) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: roles as any, sessionId: session })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: session })
  return agent
}

async function bindAgent(service: MemoryService, wsId: string, agentId: string, session: string, tmux: { name: string; win: number; pane: number }) {
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId,
    sessionId: session,
    tmuxSessionName: tmux.name,
    tmuxWindowIndex: tmux.win,
    tmuxPaneIndex: tmux.pane
  })
}

function queueNextWork(service: MemoryService, db: Awaited<ReturnType<typeof createTestMemoryDb>>, wsId: string, agentId: string, role = 'dev', status = 'ready') {
  const task = service.createTask({ listId: `work::workspace-${wsId}`, title: 'Next executable task', status: 'draft', metadata: { workspaceId: wsId, assignedAgentId: agentId, requiredRoles: [role], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
  db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id)
}

test('completing a task wakes the actor for its next check-in', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-ac-complete'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue complete', paths: ['/tmp/ws-ac-complete'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    const task = service.createTask({
      listId,
      title: 'Auto-continue dev task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    await bindAgent(service, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-ac', win: 1, pane: 2 })
    calls.length = 0

    queueNextWork(service, db, wsId, dev.id)
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()

    assertSingleWakePaste(calls, 'tns-codorq-ac:1.2')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake sent: "Auto-continue dev task"') &&
      row.message.includes(dev.displayName || dev.id) &&
      row.message.includes('reason auto_continue')
    ), 'auto-continue wake should record operator-visible evidence with reason auto_continue')
  } finally {
    await db.close()
  }
})

test('auto-continue fires for reviewer and qa handoff transitions', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-ac-roles'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue roles', paths: ['/tmp/ws-ac-roles'] })
    const listId = `work::workspace-${wsId}`
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    const reviewer = await registerAgent(service, wsId, ['reviewer'], 'sess-rev')
    const qa = await registerAgent(service, wsId, ['qa'], 'sess-qa')

    const task = service.createTask({
      listId,
      title: 'Auto-continue handoff task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'feat/completion' } }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await tick()

    await bindAgent(service, wsId, reviewer.id, 'sess-rev', { name: 'tns-codorq-rev', win: 0, pane: 1 })
    calls.length = 0
    queueNextWork(service, db, wsId, reviewer.id, 'reviewer', 'ready_for_review')
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await tick()
    assertSingleWakePaste(calls, 'tns-codorq-rev:0.1')

    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    service.addQaResult({ workspaceId: wsId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })
    await tick()
    await bindAgent(service, wsId, qa.id, 'sess-qa', { name: 'tns-codorq-qa', win: 0, pane: 2 })
    calls.length = 0
    queueNextWork(service, db, wsId, qa.id, 'qa', 'ready_for_qa')
    service.updateTask({ id: task.id, status: 'tested', actorAgentId: qa.id })
    await tick()
    assertSingleWakePaste(calls, 'tns-codorq-qa:0.2')
  } finally {
    await db.close()
  }
})

test('no auto-continue when actor has no bound terminal session', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-ac-nobinding'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue no binding', paths: ['/tmp/ws-ac-nobinding'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    const task = service.createTask({
      listId,
      title: 'No binding auto-continue task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    calls.length = 0
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()

    assert.equal(calls.length, 0, 'no tmux injection without a bound session')
  } finally {
    await db.close()
  }
})

test('auto-continue is suppressed when the scheduler is disabled', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    schedulerDisabled: true,
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-ac-sched-off'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue scheduler off', paths: ['/tmp/ws-ac-sched-off'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    const task = service.createTask({
      listId,
      title: 'Scheduler off task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    await bindAgent(service, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-off', win: 0, pane: 0 })
    calls.length = 0
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()

    assert.equal(calls.length, 0, 'scheduler disabled suppresses auto-continue')
  } finally {
    await db.close()
  }
})

test('auto-continue can be disabled independently of the scheduler', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    autoContinueDisabled: true,
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-ac-disabled'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue disabled', paths: ['/tmp/ws-ac-disabled'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    const task = service.createTask({
      listId,
      title: 'Auto-continue disabled task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    await bindAgent(service, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-dis', win: 0, pane: 0 })
    calls.length = 0
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()

    assert.equal(calls.length, 0, 'autoContinueDisabled suppresses the trigger while other wakes remain available')
  } finally {
    await db.close()
  }
})

test('escalating a task to blocked does not auto-continue the actor', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-ac-blocked'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue blocked', paths: ['/tmp/ws-ac-blocked'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    const task = service.createTask({
      listId,
      title: 'Blocked escalation task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    await bindAgent(service, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-blk', win: 0, pane: 0 })
    calls.length = 0
    service.updateTask({ id: task.id, status: 'blocked', actorAgentId: dev.id })
    await tick()

    assert.equal(calls.filter((c) => c.includes('tns-codorq-blk:0.0')).length, 0, 'blocked escalation must not self-poke the actor')
  } finally {
    await db.close()
  }
})

test('actor waiting for human approval is not auto-continued', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-ac-human'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue human gate', paths: ['/tmp/ws-ac-human'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    const task = service.createTask({
      listId,
      title: 'Human gate task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    await bindAgent(service, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-hum', win: 0, pane: 0 })
    service.updateAgentInstance({ agentId: dev.id, metadata: { activityState: 'waiting_for_human', waitingForHumanReason: 'Pending approval' } })
    calls.length = 0
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()

    assert.equal(calls.length, 0, 'an actor awaiting human approval must not be auto-continued')
  } finally {
    await db.close()
  }
})

test('paused workspace suppresses auto-continue', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-ac-paused'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue paused', paths: ['/tmp/ws-ac-paused'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    const task = service.createTask({
      listId,
      title: 'Paused workspace task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    await bindAgent(service, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-pause', win: 0, pane: 0 })
    await service.setWorkspaceStatusAsync(wsId, 'paused')
    calls.length = 0
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()

    assert.equal(calls.length, 0, 'paused workspace must not auto-continue agents')
  } finally {
    await db.close()
  }
})

for (const overlap of [true, false]) test(`completion wakes retain ${overlap ? 'concurrent entry' : 'sequential cadence'} audit`, async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    // Observe the actual delivery producer and its completed result, not only paste count.
    const runtime = service as any
    const send = runtime.sendWakeToBindingAsync.bind(service)
    const attempts: Array<{ taskId: string; title: string; reason: string; result?: unknown }> = []
    const completed: Promise<unknown>[] = []
    runtime.sendWakeToBindingAsync = (input: { taskId: string; title: string; reason: string }) => {
      const row = { taskId: input.taskId, title: input.title, reason: input.reason, result: undefined as unknown }
      attempts.push(row)
      const result = send(input).then((value: unknown) => { row.result = value; return value })
      completed.push(result)
      return result
    }
    const continueActor = runtime.maybeAutoContinueActorAsync.bind(service)
    const completions: Array<Record<string, unknown>> = []
    runtime.maybeAutoContinueActorAsync = async (input: Record<string, unknown>) => {
      if (input.fromStatus === 'in_progress' && input.toStatus === 'ready_for_review') completions.push(input)
      else await continueActor(input)
    }
    const wsId = 'ws-ac-rate'
    service.upsertWorkspace({ id: wsId, title: 'Auto-continue rate limit', paths: ['/tmp/ws-ac-rate'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    const t1 = service.createTask({
      listId, title: 'Rate task 1', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const t2 = service.createTask({
      listId, title: 'Rate task 2', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateTask({ id: t1.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: t2.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    await bindAgent(service, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-rate', win: 0, pane: 0 })
    calls.length = 0

    queueNextWork(service, db, wsId, dev.id)
    await service.updateTaskAsync({ id: t1.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: t2.id, status: 'ready_for_review', actorAgentId: dev.id })
    assert.deepEqual(completions.map(input => input.taskId), [t1.id, t2.id], 'both actual completion callbacks are captured')
    for (const input of completions) {
      assert.equal(input.fromStatus, 'in_progress')
      assert.equal(input.toStatus, 'ready_for_review')
      assert.equal(input.actorAgentId, dev.id)
    }
    if (overlap) {
      let entered!: () => void
      let release!: () => void
      const firstEntered = new Promise<void>(resolve => { entered = resolve })
      const released = new Promise<void>(resolve => { release = resolve })
      const cadence = runtime.sendWakeToBindingWithCadenceAsync.bind(service)
      runtime.sendWakeToBindingWithCadenceAsync = async (input: unknown) => {
        entered()
        await released
        return cadence(input)
      }
      const first = continueActor(completions[0])
      try {
        await firstEntered
        await continueActor(completions[1])
      } finally { release() }
      await first
    } else {
      await continueActor(completions[0])
      await continueActor(completions[1])
    }

    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'only the first completion injects c; the rapid follow-up is deduped')
    await Promise.all(completed)
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.deepEqual(attempts.map(row => row.reason), ['auto_continue', 'auto_continue'])
    assert.deepEqual(attempts[1].result, { ok: false,
      reason: overlap ? 'wake_delivery_in_progress' : 'coalesced_equivalent_wake' })
    assert.ok(schedulerRows.some(row => row.metadata?.kind === 'scheduler_wake_sent' &&
      row.metadata?.taskTitle === 'Rate task 1' && row.metadata?.reason === 'auto_continue'))
    assert.ok(schedulerRows.some(row => row.metadata?.kind === 'scheduler_wake_deduped' &&
      row.metadata?.taskTitle === 'Rate task 2' && (overlap
        ? row.metadata?.reason === 'wake_delivery_in_progress'
        : String(row.metadata?.reason).includes('auto_continue'))),
    `actual producers and audits: ${JSON.stringify({ attempts, schedulerRows })}`)
  } finally {
    await db.close()
  }
})
