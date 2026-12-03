import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { routineLeadWakeEnabled, routineWorkerWakeEnabled } from '../src/core/workspaces.js'
import { acknowledgeLeadWake } from '../src/core/lead-wake-cadence.js'
import { noteLeadSupervisionActivity } from '../src/core/lead-wake-supervision.js'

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

async function newService(paneCommand = 'claude', backgroundTimersDisabled = false) {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const capturePane = createPaneCaptureStub({ codexTurnEvidence: paneCommand === 'codex', claudeTargets: paneCommand === 'claude' })
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    dataDir: testFixturePath('scheduler-wake-settings'),
    hostMachineIdReader: () => 'fixture-host-6682b518',
    backgroundTimersDisabled,
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunnerAsync: provider.observationRunner(),
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: `${paneCommand}\n`, stderr: '' }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  return { db, service, calls, provider }
}

// Consume the delivered wake's durable slot for the exact session, as a verified check-in does, but
// without the check-in's lead work activity: since task e6a713df that activity alone returns the
// no-op backoff to the base interval, and these cases pin how the streak grows for an unchanged
// cause. The check-in reset itself is covered in tests/lead-attention-retry.
async function consumeLeadWake(service: MemoryService, workspaceId: string, agentId: string) {
  const agent = await service.getAgentInstanceByIdAsync(agentId)
  assert.ok(agent?.sessionId)
  const scope = { workspaceId, agentId, sessionId: agent.sessionId }
  const internals = service as any
  await internals.acknowledgeTasklessWakeSubmissionAsync(workspaceId, agentId, agent.sessionId)
  await acknowledgeLeadWake(service.getAdapter(), scope)
  const workspace = await service.getWorkspaceByIdAsync(workspaceId)
  assert.ok(workspace)
  const cadence = internals.getLeadWakeCooldownMs(workspace, agentId)
  await noteLeadSupervisionActivity(service.getAdapter(), scope, cadence.cooldownMs / cadence.multiplier / 1000, Date.now())
}

test('workspace setting update and read-back persistence', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-settings-test'
    await service.upsertWorkspaceAsync({
      id: wsId,
      title: 'Settings Test',
      paths: ['/tmp/ws-settings-test']
    })

    // Update settings
    await service.updateWorkspaceSettingsAsync(wsId, {
      leadWakeIntervalSec: 150,
      workerWakeIntervalSec: 300
    })

    // Read back
    const ws = await service.getWorkspaceByIdAsync(wsId)
    assert.ok(ws)
    assert.equal(ws.metadata?.leadWakeIntervalSec, 150)
    assert.equal(ws.metadata?.workerWakeIntervalSec, 300)
  } finally {
    await db.close()
  }
})

test('interval clamping and defaults', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-clamp-test'
    await service.upsertWorkspaceAsync({
      id: wsId,
      title: 'Clamp Test',
      paths: ['/tmp/ws-clamp-test']
    })

    // If unset, defaults should apply or fall back
    const ws1 = await service.getWorkspaceByIdAsync(wsId)
    assert.ok(ws1)
    assert.equal(ws1.metadata?.leadWakeIntervalSec, undefined)
    assert.equal(ws1.metadata?.workerWakeIntervalSec, undefined)

    // Set values below floor
    await service.updateWorkspaceSettingsAsync(wsId, {
      leadWakeIntervalSec: 50,    // below 120s floor
      workerWakeIntervalSec: 100   // below 240s floor
    })

    const ws2 = await service.getWorkspaceByIdAsync(wsId)
    assert.ok(ws2)
    assert.equal(ws2.metadata?.leadWakeIntervalSec, 50)
    assert.equal(ws2.metadata?.workerWakeIntervalSec, 100)

    // Verify clamping happens in the wake logic itself
    // Let's check lead wake cooldown clamp
    // Since lastLeadWakeTimes is private, we can indirectly test that the interval clamped minimum is honored.
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess-lead'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-clamp-lead',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    // Give the lead an assigned ready task so concrete work guard passes.
    // Use a dev-lane task: requiredRoles ['lead'] would make it a lead-lane
    // coordination container, which is held and unpinned instead of counting
    // as concrete automated wake work.
    await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead ready task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: lead.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Back-date heartbeat times to make the lead idle (so it runs the wake check)
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = datetime('now', '-70 seconds'),
          updated_at = datetime('now', '-70 seconds')
      WHERE agent_id = ?
    `).run(lead.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = datetime('now', '-70 seconds'),
          updated_at = datetime('now', '-70 seconds')
      WHERE agent_id = ?
    `).run(lead.id)

    // Set last lead wake time to 60 seconds ago
    const key = `${wsId}::${lead.id}`
    const sixtySecsAgo = Date.now() - 60000
    ;(service as any).lastLeadWakeTimes.set(key, sixtySecsAgo)

    // Run lead wake with NODE_ENV = 'production' (triggering the 120s floor)
    const originalNodeEnv = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'production'
      await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    } finally {
      process.env.NODE_ENV = originalNodeEnv
    }

    // Since 60s < 120s floor, it should be rate-limited/skipped by cooldown
    const history = service.listChannelHistory(`workspace/${wsId}/scheduler`, 10)
    assert.ok(
      history.some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('cooldown active: lead wake rate-limited') &&
        row.message.includes('cooldown: 120000ms')
      ),
      'should clamp lead wake interval to 120s floor and record cooldown active'
    )

    // Set up a worker agent and pane binding
    const worker = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-worker'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: worker.id, sessionId: 'sess-worker' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: worker.id,
      sessionId: 'sess-worker',
      tmuxSessionName: 'tns-codorq-clamp-worker',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })

    // Give it a ready assigned task
    await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Worker task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: worker.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Back-date heartbeat times to make the worker idle
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = datetime('now', '-70 seconds'),
          updated_at = datetime('now', '-70 seconds')
      WHERE agent_id = ?
    `).run(worker.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = datetime('now', '-70 seconds'),
          updated_at = datetime('now', '-70 seconds')
      WHERE agent_id = ?
    `).run(worker.id)

    // Set last worker wake time to 150 seconds ago (150,000 ms). Registration above runs the idle
    // sweep in test mode (no floor), so the injected time is set only after setup is complete.
    const workerLastWake = Date.now() - 150000
    ;(service as any).lastWorkerWakeTimes.set(wsId, workerLastWake)

    // Run worker idle wake check with NODE_ENV = 'production' (triggering the 240s floor)
    try {
      process.env.NODE_ENV = 'production'
      await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    } finally {
      process.env.NODE_ENV = originalNodeEnv
    }

    // Since 150s < 240s floor, it should be rate-limited and NOT have updated lastWorkerWakeTimes
    const finalWorkerLastWake = (service as any).lastWorkerWakeTimes.get(wsId)
    assert.equal(finalWorkerLastWake, workerLastWake, 'should clamp worker wake interval to 240s floor and skip wake')
  } finally {
    await db.close()
  }
})

test('newly live capacity gets one catch-up dispatch inside the 240-second worker floor', async () => {
  const { db, service, calls, provider } = await newService('codex')
  const originalNodeEnv = process.env.NODE_ENV
  try {
    process.env.NODE_ENV = 'production'
    const wsId = 'ws-newly-live-catchup'
    await service.upsertWorkspaceAsync({
      id: wsId,
      title: 'Newly live catch-up',
      paths: ['/tmp/ws-newly-live-catchup']
    })

    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Existing queued work',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    // A production scan with no usable capacity still arms the workspace-wide floor.
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    const noOpScanAt = (service as any).lastWorkerWakeTimes.get(wsId)
    assert.ok(noOpScanAt, 'the no-op scan arms the production worker floor')

    const worker = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-newly-live-worker'
    })
    provider.declare({ id: '%900021', session: 'tns-codorq-newly-live', window: 0, index: 21, family: 'codex' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: worker.id,
      sessionId: 'sess-newly-live-worker',
      tmuxSessionName: 'tns-codorq-newly-live',
      primaryWindowIndex: 0,
      primaryPaneId: '%900021'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: worker.id,
      sessionId: 'sess-newly-live-worker',
      tmuxSessionName: 'tns-codorq-newly-live',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 21
    })
    calls.length = 0

    // The next tick is still inside 240 seconds, but this session is new capacity and gets one
    // bounded catch-up pass instead of waiting for the unrelated prior no-op scan to age out.
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, worker.id)
    assert.equal(
      calls.filter((call) => call[0] === 'paste-buffer').length,
      1,
      'the newly live agent receives exactly one catch-up wake'
    )

    calls.length = 0
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    assert.equal(
      calls.filter((call) => call[0] === 'paste-buffer').length,
      0,
      'the catch-up marker is consumed and cannot bypass the floor repeatedly'
    )
  } finally {
    process.env.NODE_ENV = originalNodeEnv
    await db.close()
  }
})

test('worker wake tick backoff and queue empty termination integration', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-backoff-test'
    await service.upsertWorkspaceAsync({
      id: wsId,
      title: 'Backoff Test',
      paths: ['/tmp/ws-backoff-test']
    })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-backoff-agent'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-backoff-agent' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-backoff-agent',
      tmuxSessionName: 'tns-codorq-backoff-agent',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Backoff Task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    db.raw().prepare("UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = ?").run(agent.id)

    await (service as any).maybeWakeAssignedAgentAsync({
      workspaceId: wsId,
      taskId: task.id,
      title: task.title,
      assignedAgentId: agent.id,
      reason: 'test_retry'
    })

    let updatedTask = await service.getTaskByIdAsync(task.id)
    assert.ok(updatedTask)
    assert.ok(updatedTask.metadata?.directedWakeRedelivery)
    assert.equal((updatedTask?.metadata?.wakeBackoff as any)?.consecutiveNoOpCount, 1)

    await (service as any).maybeWakeAssignedAgentAsync({
      workspaceId: wsId,
      taskId: task.id,
      title: task.title,
      assignedAgentId: agent.id,
      reason: 'test_retry'
    })

    updatedTask = await service.getTaskByIdAsync(task.id)
    assert.equal((updatedTask?.metadata?.wakeBackoff as any)?.consecutiveNoOpCount, 2)

    await service.updateTaskAsync({
      id: task.id,
      status: 'in_progress',
      actorAgentId: agent.id
    })

    updatedTask = await service.getTaskByIdAsync(task.id)
    assert.equal(updatedTask?.metadata?.wakeBackoff, undefined)

  } finally {
    await db.close()
  }
})

test('worker wake tick terminates if agent is SoD blocked', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-sod-term-test'
    await service.upsertWorkspaceAsync({
      id: wsId,
      title: 'SoD Term Test',
      paths: ['/tmp/ws-sod-term-test']
    })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId: 'sess-sod-agent'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-sod-agent' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-sod-agent',
      tmuxSessionName: 'tns-codorq-sod-agent',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'SoD blocked Task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agent.id,
        requiredRoles: ['reviewer'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        routing: {
          lastImplementerAgentId: agent.id
        }
      }
    })

    db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(task.id)

    db.raw().prepare("UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = ?").run(agent.id)

    await (service as any).maybeWakeAssignedAgentAsync({
      workspaceId: wsId,
      taskId: task.id,
      title: task.title,
      assignedAgentId: agent.id,
      reason: 'test_retry'
    })

    const updatedTask = await service.getTaskByIdAsync(task.id)
    assert.ok(updatedTask)
    assert.equal(updatedTask?.metadata?.directedWakeRedelivery, undefined)
    assert.equal(updatedTask?.metadata?.wakeBackoff, undefined)

  } finally {
    await db.close()
  }
})

test('lead wake tick backoff and delta bypass integration', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-backoff-test'
    await service.upsertWorkspaceAsync({
      id: wsId,
      title: 'Lead Backoff Test',
      paths: ['/tmp/ws-lead-backoff-test']
    })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess-lead-backoff'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-backoff', tmuxSessionName: 'tns-codorq-lead-backoff' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-backoff',
      tmuxSessionName: 'tns-codorq-lead-backoff',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    // Created without assignedAgentId, then assigned via a direct row update below: creating it
    // pre-assigned fires the real (unawaited) maybeWakeAssignedAgentForTaskAsync task-created
    // notification at the lead's own binding, which races with this test's manually sequenced
    // wake cycles and can land between them, resetting the wake-acknowledgement bookkeeping this
    // test asserts on. This fixture only needs the row assigned before the cycles run, not the
    // side effect of a fresh assignment notification.
    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead Task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    {
      const row = db.raw().prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(task.id) as { metadata_json: string }
      const metadata = JSON.parse(row.metadata_json)
      metadata.assignedAgentId = lead.id
      db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), task.id)
    }

    // Back-date heartbeat times to make the lead idle
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = datetime('now', '-70 seconds'),
          updated_at = datetime('now', '-70 seconds')
      WHERE agent_id = ?
    `).run(lead.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = datetime('now', '-70 seconds'),
          updated_at = datetime('now', '-70 seconds')
      WHERE agent_id = ?
    `).run(lead.id)

    // First lead wake: should trigger sendWakeToBindingAsync and set consecutiveNoOpCount to 0
    const key = `${wsId}::${lead.id}`
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.equal((service as any).leadConsecutiveNoOpCount.get(key), 0)

    // The streak counts nags the lead read and did nothing about, so every cycle below models a
    // lead that actually consumed the previous prompt. Without that evidence an unconsumed prompt
    // deliberately freezes the streak instead of inflating the cooldown (tests/wake-acknowledgement).
    await consumeLeadWake(service, wsId, lead.id)
    ctx.mock.timers.tick(120_000)

    // Second lead wake (no-op, task state is unchanged): consecutiveNoOpCount should become 1
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.equal((service as any).leadConsecutiveNoOpCount.get(key), 1)
    await consumeLeadWake(service, wsId, lead.id)
    ctx.mock.timers.tick(120_000)

    // Third lead wake: consecutiveNoOpCount should become 2
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.equal((service as any).leadConsecutiveNoOpCount.get(key), 2)
    await consumeLeadWake(service, wsId, lead.id)
    ctx.mock.timers.tick(120_000)

    // Now, change the task status (genuine task delta)
    db.raw().prepare("UPDATE tasks SET status = 'changes_required' WHERE id = ?").run(task.id)

    // Fourth lead wake (delta bypass): should detect the delta, reset consecutiveNoOpCount to 0
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.equal((service as any).leadConsecutiveNoOpCount.get(key), 0)

  } finally {
    await db.close()
  }
})

// Task 9a1104ce: cx-codorq-gamma observed workspace_idle_report reporting the same
// unresolved lead-action stall (ready_for_qa with no available QA) across repeated lead
// wakes while consecutiveNoOpCount stayed at 0 -- because the old fingerprint hashed
// every ready/review/qa/blocked task in the workspace, so unrelated queue churn kept
// looking like a delta even though the actual stall the lead was told about never changed.
test('lead wake no-op backoff ignores unrelated task churn but still resets on a genuine stall-cause change', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { db, service } = await newService('claude', true)
  try {
    const wsId = 'ws-lead-backoff-stall-test'
    await service.upsertWorkspaceAsync({
      id: wsId,
      title: 'Lead Backoff Stall Test',
      paths: ['/tmp/ws-lead-backoff-stall-test']
    })

    // Lead has no dev/qa/reviewer co-agent, so the ready_for_qa task below has no
    // available actor and the workspace is genuinely stalled (branch B), not the
    // concrete-assigned-work branch (branch A).
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: 'sess-lead-backoff-stall'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-backoff-stall', tmuxSessionName: 'tns-codorq-lead-backoff-stall' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-backoff-stall',
      tmuxSessionName: 'tns-codorq-lead-backoff-stall',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    // ISO-8601-Z, bound as a parameter: the previous datetime('now','-70 seconds') is TZ-less, so
    // Date.parse read it as LOCAL time and inflated the backdate by the UTC offset. Under CI's UTC
    // the honest 70s sat INSIDE the 120s activity window, so the lead read as active and this test
    // was exercising the suppressed path rather than the one its name claims (task 73315d0c's
    // artefact, reintroduced here after that fix landed).
    backdateLeadIdle(db, lead.id)

    const stalledQaTask = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stalled QA task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa' WHERE id = ?").run(stalledQaTask.id)

    // Non-executable archive noise stays outside every stall cause. Active and
    // blocked tasks now correctly participate in the occupied/unknown safeguard,
    // so churning those would be a genuine cause change after its grace window.
    const unrelatedTask = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Unrelated dev task',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Hold operator attention constant: otherwise cycle three creates a NEW human notice,
    // changing the delivery fingerprint even though unrelated task churn changed no cause.
    // This uses the same durable already-notified state the work-conservation restart test pins.
    const conservation = await (service as any).workConservationSnapshotAsync(wsId)
    const escalationCause = JSON.stringify([...conservation.reasons].sort())
    await (service as any).ensureControlTopicAsync(`workspace/${wsId}/human`, wsId)
    await service.addMessageAsync({ sessionId: `workspace/${wsId}/human`, role: 'system',
      content: 'OPERATOR ATTENTION: missing QA capacity already reported for this fixture',
      metadata: { type: 'instruction', kind: 'work_conservation_operator_escalation', escalationCause } })
    assert.equal(await (service as any).hasDurableWorkConservationEscalationAsync(wsId, escalationCause), true)

    const key = `${wsId}::${lead.id}`
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.equal((service as any).leadConsecutiveNoOpCount.get(key), 0)

    // Each cycle models a lead that consumed the previous prompt; an unconsumed one freezes the
    // streak on purpose, which is a separate guarantee covered in tests/wake-acknowledgement.
    await consumeLeadWake(service, wsId, lead.id)
    ctx.mock.timers.tick(120_000)
    backdateLeadIdle(db, lead.id)

    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.equal((service as any).leadConsecutiveNoOpCount.get(key), 1)
    await consumeLeadWake(service, wsId, lead.id)
    ctx.mock.timers.tick(120_000)
    backdateLeadIdle(db, lead.id)

    const causeBeforeChurn = (service as any).lastLeadTasksFingerprints.get(key)
    const attentionBeforeChurn = (service as any).lastLeadWakeFingerprints.get(key)

    // Unrelated churn: the OTHER task moves from an unexecutable draft into
    // cancelled archive history. Under the old whole-task-set fingerprint this alone flipped the hash
    // and reset the streak; it must not, because the QA stall is unchanged.
    db.raw().prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(unrelatedTask.id)
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    await consumeLeadWake(service, wsId, lead.id)
    ctx.mock.timers.tick(120_000)
    backdateLeadIdle(db, lead.id)
    assert.equal(
      (service as any).leadConsecutiveNoOpCount.get(key), 2,
      'unrelated task churn outside the stalled statuses must not reset the no-op streak'
    )

    assert.equal((service as any).lastLeadTasksFingerprints.get(key), causeBeforeChurn)
    assert.equal((service as any).lastLeadWakeFingerprints.get(key), attentionBeforeChurn)
    assert.equal(service.listChannelHistory(`workspace/${wsId}/human`, 100)
      .filter(row => row.metadata?.kind === 'work_conservation_operator_escalation').length, 1,
      'unrelated churn must not create another operator-attention change')

    // Genuine stall-cause change: a second ready_for_qa task with no available QA
    // changes the stall's own reason count, so the streak must reset.
    const secondStalledQaTask = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Second stalled QA task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa' WHERE id = ?").run(secondStalledQaTask.id)
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.equal(
      (service as any).leadConsecutiveNoOpCount.get(key), 0,
      'a genuine change in the stalled task count must still reset the streak'
    )

    assert.ok(stalledQaTask.id, 'fixture task created')
  } finally {
    await service.close()
    await db.close()
  }
})

test('lead wake stall fingerprint distinguishes a fresh round of the same task and status', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-backoff-same-stage-round'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Same stage round', paths: ['/tmp/ws-lead-backoff-same-stage-round'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-same-stage-round' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-same-stage-round', tmuxSessionName: 'tns-codorq-same-stage-round' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Repeated QA round',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const enteredAt = new Date(Date.now() - 10_000).toISOString()
    const metadata = {
      ...(task.metadata || {}),
      execution: { lastTransition: { from: 'ready', to: 'ready_for_qa', at: enteredAt } }
    }
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa', metadata_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(metadata), enteredAt, task.id)
    ;(service as any).invalidateCaches(wsId)

    const stall = { stalled: true, reasons: ['1 ready_for_qa task(s) have no available qa agent'] }
    const fingerprint = () => (service as any).computeLeadWakeTasksFingerprint(wsId, lead.id, false, stall)
    const firstRound = await fingerprint()

    // Ordinary evidence changes on the stalled task do not create a new review/QA round.
    const touchedMetadata = { ...metadata, evidence: { note: 'same stage, unrelated evidence touch' } }
    const touchedAt = new Date(Date.now() - 5_000).toISOString()
    db.raw().prepare('UPDATE tasks SET metadata_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(touchedMetadata), touchedAt, task.id)
    ;(service as any).invalidateCaches(wsId)
    assert.equal(await fingerprint(), firstRound, 'non-transition metadata churn keeps a meaningful no-op fingerprint stable')

    // A completed review/QA cycle can return this exact row to ready_for_qa. Its stage-entry
    // transition time is the durable identity of that new round even though id and status repeat.
    const nextRoundAt = new Date(Date.now()).toISOString()
    const nextRound = {
      ...touchedMetadata,
      execution: { lastTransition: { from: 'qa_in_progress', to: 'ready_for_qa', at: nextRoundAt } }
    }
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa', metadata_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextRound), nextRoundAt, task.id)
    ;(service as any).invalidateCaches(wsId)
    assert.notEqual(await fingerprint(), firstRound, 'a new stage-entry round for the same task/status must reset lead backoff')
  } finally {
    await db.close()
  }
})



// Heartbeat backdating must be written the way production writes timestamps: ISO-8601 with Z.
// A TZ-less SQLite datetime() string is read by Date.parse as LOCAL time, so the backdate is
// inflated by the UTC offset — green locally, red in CI's UTC (the artefact fixed in task 73315d0c).
function backdatedIso(ms = 180_000): string {
  return new Date(Date.now() - ms).toISOString()
}

// A wake refreshes the lead's heartbeat, so anything asserting on a LATER wake must re-backdate
// first or it is only observing "the lead looks busy" and proves nothing about suppression.
function backdateLeadIdle(db: any, leadId: string) {
  for (const table of ['terminal_bindings', 'sessions']) {
    db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`)
      .run(backdatedIso(), backdatedIso(), leadId)
  }
  // The agent row matters too, and it is the one that catches people out: isLeadActiveRecently
  // consults the AGENT's heartbeat as well as the binding's, and agent_register refreshes it. So a
  // fixture that re-registers the lead (which is the whole point of the A->A case) leaves it
  // looking active, and the next wake is delivered with terminal injection SKIPPED rather than
  // suppressed — a distinction that is invisible if the test only counts send-keys.
  db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?')
    .run(backdatedIso(), leadId)
}

async function newIdleLeadFixture(wsId: string, tmuxSession: string) {
  const { db, service, calls } = await newService()
  await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  const lead = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['lead'],
    sessionId: `sess-${wsId}`
  })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: `sess-${wsId}`, tmuxSessionName: tmuxSession })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: lead.id,
    sessionId: `sess-${wsId}`,
    tmuxSessionName: tmuxSession,
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })
  for (const table of ['terminal_bindings', 'sessions']) {
    db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`)
      .run(backdatedIso(), backdatedIso(), lead.id)
  }
  return { db, service, calls, lead }
}

const sendKeyCount = (calls: string[][]) => calls.filter((args) => args.includes('send-keys')).length

// Finding 01e2c372: the live feedback loop. Every `c` inside tmux re-registers to refresh the pane
// binding, and registration unconditionally rewrote the workspace lead row — demoting a held
// `locked` lock to `provisional` and recording an A->A transition. That transition posts to the
// lead channel, which counts as fresh attention on the next sweep, which wakes the lead again.
test('re-registering the same lead is idempotent: no A->A transition and no demotion of a held lock', async () => {
  const wsId = 'ws-lead-reregister-idempotent'
  const { db, service, lead } = await newIdleLeadFixture(wsId, 'tns-codorq-lead-reregister')
  try {
    const before = await service.listLeadTransitionsAsync(wsId, 50)
    const workspaceBefore = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(workspaceBefore?.leadState, 'locked', 'fixture must start from a held lock')

    // Exactly what a `c` check-in does inside tmux.
    const reRegistered = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: `sess-${wsId}`,
      priorAgentId: lead.id
    })
    assert.equal(reRegistered.id, lead.id, 'the re-register must reuse the same identity for this to be the A->A case')

    const after = await service.listLeadTransitionsAsync(wsId, 50)
    assert.equal(after.length, before.length, 'a same-id re-registration must not record a lead transition')
    assert.ok(
      !after.some((t) => t.prevLeadAgentId === lead.id && t.newLeadAgentId === lead.id),
      'no A->A transition may exist at all'
    )

    const workspaceAfter = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(workspaceAfter?.leadState, 'locked', 'a held lock must not be demoted to provisional by a refresh')
    assert.equal(workspaceAfter?.leadAgentId, lead.id)
  } finally {
    await db.close()
  }
})

// Finding 7484bfee: the backoff counter was made cause-scoped, but the fingerprint that actually
// gates terminal injection still hashed every actionable task plus fresh rows on the tasks/lead
// topics. Unrelated churn therefore changed the hash, bypassed unchanged-state suppression, and
// injected into the lead's terminal again. This asserts on the injections themselves, not on a
// counter — a counter can be right while the terminal is still being written to.
test('unrelated task churn causes no terminal injection, while a direct operator message still wakes the lead', async () => {
  const wsId = 'ws-lead-wake-churn-injection'
  const { db, service, calls, lead } = await newIdleLeadFixture(wsId, 'tns-codorq-lead-churn')
  try {
    const key = `${wsId}::${lead.id}`
    const stalled = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stalled QA task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa' WHERE id = ?").run(stalled.id)
    const unrelated = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Unrelated dev task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // First wake establishes the baseline fingerprint. Asserting it injects is what stops the
    // churn assertion below from passing vacuously in a fixture that never wakes at all.
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.ok(sendKeyCount(calls) > 0, 'baseline: the stalled lead must actually be woken, or this test proves nothing')

    // Unrelated churn only. A task-event row on the workspace `tasks` topic is exactly the shape
    // the old fingerprint hashed, and it provably cannot change the stall the lead was woken for —
    // unlike flipping a task's status, which feeds stall detection and would confound the result.
    // The previous wake refreshed the lead's heartbeat, so re-backdate too, or this would pass
    // merely because the lead looks busy rather than because the fingerprint held steady.
    calls.length = 0
    backdateLeadIdle(db, lead.id)
    const tasksTopic = `workspace/${wsId}/tasks`
    await (service as any).ensureControlTopicAsync(tasksTopic, wsId)
    await service.addMessageAsync({
      sessionId: tasksTopic,
      role: 'system',
      content: `Task ${unrelated.id} touched by unrelated bookkeeping`,
      metadata: { type: 'event', event: 'task.updated', workspaceId: wsId, taskId: unrelated.id }
    })
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    assert.equal(
      sendKeyCount(calls), 0,
      'unrelated task/channel churn must produce zero terminal injections, not merely a larger interval'
    )

    // The other half of the guarantee: narrowing the fingerprint must remove noise without
    // trading it for deafness. This asserts on the fingerprint rather than on an injection
    // deliberately — whether a given flush reaches the terminal also depends on gates this change
    // does not touch (idle detection, cooldown, target resolution), so an injection assertion here
    // would be testing those instead. What this change is responsible for is that a message
    // addressed to the lead still counts as a delta and therefore is never fingerprint-suppressed.
    const causeFingerprint = await (service as any).computeLeadWakeTasksFingerprint(wsId, lead.id, false, { stalled: true, reasons: ['unchanged'] })
    const beforeOperatorMessage = await (service as any).computeLeadWakeFingerprint(wsId, lead, causeFingerprint)
    const humanTopic = `workspace/${wsId}/human`
    await (service as any).ensureControlTopicAsync(humanTopic, wsId)
    await service.addMessageAsync({
      sessionId: humanTopic,
      role: 'user',
      content: 'Operator: please review the release gate now.',
      metadata: { type: 'instruction', workspaceId: wsId, audience: [{ type: 'role', role: 'lead' }] }
    })
    const afterOperatorMessage = await (service as any).computeLeadWakeFingerprint(wsId, lead, causeFingerprint)
    assert.notEqual(
      afterOperatorMessage,
      beforeOperatorMessage,
      'a direct operator instruction must change the fingerprint, or suppression would silence the operator'
    )

    // And the converse, on the same cause: another row on the churn topic must NOT change it.
    const beforeMoreChurn = afterOperatorMessage
    await service.addMessageAsync({
      sessionId: tasksTopic,
      role: 'system',
      content: `Task ${unrelated.id} touched again`,
      metadata: { type: 'event', event: 'task.updated', workspaceId: wsId, taskId: unrelated.id }
    })
    const afterMoreChurn = await (service as any).computeLeadWakeFingerprint(wsId, lead, causeFingerprint)
    assert.equal(
      afterMoreChurn,
      beforeMoreChurn,
      'task-topic churn must not change the fingerprint that gates terminal injection'
    )
  } finally {
    await db.close()
  }
})

// AC6 + AC7. The two earlier tests cover the halves in isolation; this walks the whole live
// sequence the task was filed on, in order, and asserts on delivered terminal injections and on
// the publicly observable decision reason rather than on private counters.
test('end-to-end: same-id re-register preserves the wake cause and a genuine cause delta wakes again', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const wsId = 'ws-lead-wake-sequence'
  const { db, service, calls, lead } = await newIdleLeadFixture(wsId, 'tns-codorq-lead-sequence')
  try {
    const key = `${wsId}::${lead.id}`
    const readDecision = async () => {
      const report = await service.workspaceIdleReport(wsId)
      return (report as any).leadWakeBackoff?.lastDecision
    }

    const stalled = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stalled QA task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa' WHERE id = ?").run(stalled.id)

    // 1. The lead is genuinely woken for a real stall.
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Stage backlog stalled'])
    assert.ok(sendKeyCount(calls) > 0, 'step 1: a real stall must reach the lead terminal')
    const afterFirstWake = await readDecision()
    assert.equal(afterFirstWake?.outcome, 'injected', 'step 1: the decision must be observable as injected')

    // 2. The lead check-ins, which re-registers to refresh its pane binding. This is the step that
    // used to write an A->A transition onto the lead channel and manufacture its own next wake.
    const transitionsBefore = await service.listLeadTransitionsAsync(wsId, 50)
    const reRegistered = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: `sess-${wsId}`,
      priorAgentId: lead.id
    })
    assert.equal(reRegistered.id, lead.id, 'step 2: the refresh must reuse the same identity')
    // A check-in is a binding refresh plus an authenticated work-queue read. Consume
    // step 1's durable slot and advance through its cooldown before making the lead idle again.
    await consumeLeadWake(service, wsId, lead.id)
    ctx.mock.timers.tick(120_000)
    backdateLeadIdle(db, lead.id)
    const transitionsAfter = await service.listLeadTransitionsAsync(wsId, 50)
    assert.equal(
      transitionsAfter.length,
      transitionsBefore.length,
      'step 2: the binding refresh must not manufacture lead-channel bookkeeping'
    )

    // 3. The check-in consumed the wake without resolving the stall. The unchanged cause is
    // retried at the cooldown boundary, and the decision still reports no cause change.
    calls.length = 0
    backdateLeadIdle(db, lead.id)
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Stage backlog stalled'])
    assert.ok(sendKeyCount(calls) > 0, 'step 3: the unresolved stall reaches the idle lead again')
    const afterUnchanged = await readDecision()
    assert.equal(afterUnchanged?.outcome, 'injected', 'step 3: retry delivery must be observable')
    assert.match(afterUnchanged?.reason ?? '', /after acknowledged wake/)
    assert.equal(afterUnchanged?.causeChanged, false, 'step 3: the reason must state that the cause did not change')
    assert.ok(
      (service as any).leadConsecutiveNoOpCount.get(key) > 0,
      'step 3: the no-op streak must escalate rather than reset'
    )

    await consumeLeadWake(service, wsId, lead.id)
    ctx.mock.timers.tick(120_000)

    // 4. A genuine routing delta — another task with no available actor changes the stall itself —
    // must produce a separate delivery with causeChanged true.
    // Clear pendingAcks so step 1's 30-second dedup entry does not silently block the injection:
    // backdateLeadIdle makes the lead idle, but the ack-dedup gate sits earlier in
    // sendWakeToBindingAsync and would suppress the call before the busy-pane check is reached,
    // producing outcome='injected' in the diagnostic while send-keys is never called.
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()
    calls.length = 0
    backdateLeadIdle(db, lead.id)
    const second = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Second stalled QA task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa' WHERE id = ?").run(second.id)
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Stage backlog stalled'])
    assert.ok(sendKeyCount(calls) > 0, 'step 4: a genuine cause change must reach the lead terminal with a real send-keys injection')
    const afterDelta = await readDecision()
    assert.equal(afterDelta?.outcome, 'injected', 'step 4: a genuine cause change must produce a delivered wake, not a suppression')
    assert.equal(afterDelta?.causeChanged, true, 'step 4: the reason must attribute the wake to a real cause change')
    assert.notEqual(
      afterDelta?.at,
      afterUnchanged?.at,
      'step 4: the decision must be a fresh one, not the suppressed decision left over from step 3'
    )
  } finally {
    await db.close()
  }
})

test('suppressed_no_actionable_work replaces a prior injected lastDecision when the stall clears', async () => {
  const wsId = 'ws-no-work-decision'
  const { db, service, calls, lead } = await newIdleLeadFixture(wsId, 'tns-codorq-lead-no-work')
  try {
    const key = `${wsId}::${lead.id}`
    const readDecision = async () => {
      const report = await service.workspaceIdleReport(wsId)
      return (report as any).leadWakeBackoff?.lastDecision
    }

    // Create a stalled task so the first flush delivers a real wake.
    const stalled = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stalled QA task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa' WHERE id = ?").run(stalled.id)

    // First flush: real stall -> should inject.
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()
    await (service as any).flushLeadWakeAsync(wsId, ['QA stall'])
    const afterInject = await readDecision()
    assert.ok(
      afterInject?.outcome === 'injected' || afterInject?.outcome === 'attention_only',
      `step 1: expected an injection or attention outcome, got ${afterInject?.outcome}`
    )

    // Resolve the stall: cancel the task so no actionable work remains.
    db.raw().prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(stalled.id)
    ;(service as any).invalidateCaches(wsId)

    // Second flush: no stall -> must record suppressed_no_actionable_work, replacing the old decision.
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['follow-up sweep'])
    const afterClear = await readDecision()
    assert.equal(
      afterClear?.outcome,
      'suppressed_no_actionable_work',
      'step 2: lastDecision must reflect the current no-actionable-work sweep, not the prior injection'
    )
    assert.notEqual(afterClear?.at, afterInject?.at, 'step 2: the decision timestamp must be updated')
    assert.equal(calls.filter((c) => c.includes('send-keys')).length, 1, 'step 2: no new terminal injection on the no-work sweep')
  } finally {
    await db.close()
  }
})

test('wake floor resets correctly on a catch-up wake failure for pid-less agents (regression: 6234ff7c)', async () => {
  const wsId = 'ws-pidless-wake-floor'
  
  const calls = []
  const { db, service } = await newService()
  
  const originalTmux = (service as any).options.tmuxRunner
  ;(service as any).options.tmuxRunner = (args: any) => {
    if (Array.isArray(args)) calls.push([...args])
    else calls.push([args])
    
    const cmd = Array.isArray(args) ? args[0] : args
    if (cmd === 'capture-pane') {
      // Simulate user_input_present to intentionally fail the wake!
      return { status: 0, stdout: 'agent ready\n> operator typing...', stderr: '' }
    }
    return originalTmux ? originalTmux(args) : { status: 0, stdout: '', stderr: '' }
  }
  
  const originalNodeEnv = process.env.NODE_ENV
  try {
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Pidless WS', paths: ['/tmp/ws-pidless'] })
    
    // Arm the floor BEFORE registering the agent!
    process.env.NODE_ENV = 'production'
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    const armedAt = (service as any).lastWorkerWakeTimes.get(wsId)
    assert.ok(armedAt, 'armed at should be set')

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'opencode',
      roles: ['dev'],
      sessionId: 'sess-worker'
    })
    
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-worker' }).catch(()=>null)
    
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-worker',
      tmuxSessionName: 'tns-pidless',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    
    await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Now run the catch-up tick
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    
    const finalLastWake = (service as any).lastWorkerWakeTimes.get(wsId)
    assert.equal(finalLastWake, armedAt, 'lastWorkerWakeTimes must not be mutated by a catch-up wake failure')

  } finally {
    process.env.NODE_ENV = originalNodeEnv
    await db.close()
  }
})

test('a busy-pane deferral records the marker but does not advance the no-op backoff (task 598a3e36)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-busy-backoff'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Busy Backoff', paths: ['/tmp/ws-busy-backoff'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-busy-backoff'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-busy-backoff' })

    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Busy Backoff Task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const record = (reason: string) => (service as any).recordDirectedWakeRedeliveryMarkerAsync({
      workspaceId: wsId,
      taskId: task.id,
      agent,
      reason,
      target: 'tns:0.1'
    })

    // Three consecutive busy panes are three non-deliveries. Withholding a wake from a working
    // agent must not build up a penalty that then throttles it the moment it goes idle.
    await record('target_busy_agent_work_visible')
    await record('target_busy_agent_work_visible')
    await record('target_busy_agent_work_visible')

    let updated = await service.getTaskByIdAsync(task.id)
    assert.ok(updated?.metadata?.directedWakeRedelivery, 'the deferral is still recorded durably')
    assert.equal(
      (updated?.metadata?.wakeBackoff as any)?.consecutiveNoOpCount,
      0,
      'a withheld wake is a non-delivery, not a no-op'
    )

    // A delivered-then-ignored wake is what the counter is for, and still advances it.
    await record('assigned_not_claimed_retry')
    updated = await service.getTaskByIdAsync(task.id)
    assert.equal((updated?.metadata?.wakeBackoff as any)?.consecutiveNoOpCount, 1)
  } finally {
    db.close()
  }
})

// The toggles gate delivery only. Everything Codorq knows -- task state, backlog fill, finding
// routing -- is unaffected, and an assigned P0 still reaches its pane, which is the difference
// between quieting routine check-ins and making a workspace unreachable (task 73f9eba4).
test('routine wake toggles persist and default to enabled', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-routine-wake-toggle'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Routine wake toggle', paths: ['/tmp/ws-routine-wake-toggle'] })

    const fresh = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(fresh?.metadata?.routineLeadWakeEnabled, undefined, 'a new workspace stores no toggle')
    assert.equal(routineLeadWakeEnabled(fresh!), true, 'absent means enabled')
    assert.equal(routineWorkerWakeEnabled(fresh!), true)

    await service.updateWorkspaceSettingsAsync(wsId, {
      routineLeadWakeEnabled: false,
      routineWorkerWakeEnabled: false
    })
    const disabled = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(routineLeadWakeEnabled(disabled!), false)
    assert.equal(routineWorkerWakeEnabled(disabled!), false)

    // An update that does not mention the toggles must not silently switch delivery back on.
    await service.updateWorkspaceSettingsAsync(wsId, { leadWakeIntervalSec: 180 })
    const afterUnrelated = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(afterUnrelated?.metadata?.leadWakeIntervalSec, 180)
    assert.equal(routineLeadWakeEnabled(afterUnrelated!), false, 'an unrelated settings write must not re-enable delivery')
    assert.equal(routineWorkerWakeEnabled(afterUnrelated!), false)

    await service.updateWorkspaceSettingsAsync(wsId, { routineLeadWakeEnabled: true, routineWorkerWakeEnabled: true })
    const reenabled = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(routineLeadWakeEnabled(reenabled!), true)
    assert.equal(routineWorkerWakeEnabled(reenabled!), true)
  } finally {
    await db.close()
  }
})

// Two identical fixtures, one cycle each, differing only in the toggle. Asserting a second cycle
// on one fixture proves nothing here: an unconsumed prompt deliberately freezes further lead wakes,
// so the second cycle is suppressed with or without this feature.
async function runOneLeadWakeCycle(routineLeadWake: boolean): Promise<number> {
  const { db, service, calls } = await newService()
  try {
    const wsId = `ws-routine-lead-${routineLeadWake ? 'on' : 'off'}`
    await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: `sess-${wsId}`
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: `sess-${wsId}` })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: `sess-${wsId}`,
      tmuxSessionName: `tns-${wsId}`,
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead Task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    {
      const row = db.raw().prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(task.id) as { metadata_json: string }
      const metadata = JSON.parse(row.metadata_json)
      metadata.assignedAgentId = lead.id
      db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), task.id)
    }
    // Use an absolute UTC instant beyond the 120-second lead activity window. SQLite's
    // timezone-less datetime('now') is parsed as local time by Node on macOS but as UTC in CI.
    const idleSince = new Date(Date.now() - 130_000).toISOString()
    for (const statement of [
      'UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?',
      'UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?'
    ]) {
      db.raw().prepare(statement).run(idleSince, idleSince, lead.id)
    }

    if (!routineLeadWake) {
      await service.updateWorkspaceSettingsAsync(wsId, { routineLeadWakeEnabled: false })
    }

    ;(service as any).lastLeadWakeTimes.set(`${wsId}::${lead.id}`, 0)
    await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    return calls.filter((argv) => argv[0] === 'send-keys').length
  } finally {
    await db.close()
  }
}

test('routine lead wake delivery injects when enabled and injects nothing when disabled', async () => {
  const injectedWhileEnabled = await runOneLeadWakeCycle(true)
  assert.ok(injectedWhileEnabled > 0, 'the fixture must inject while routine lead wake is enabled')
  assert.equal(await runOneLeadWakeCycle(false), 0, 'no routine lead wake may be injected while delivery is disabled')
})

async function runOneWorkerWakeCycle(input: { routineWorkerWake: boolean; urgentAssignedP0: boolean }) {
  const { db, service, calls, provider } = await newService()
  try {
    const variant = input.urgentAssignedP0 ? 'urgent' : 'routine'
    const toggle = input.routineWorkerWake ? 'on' : 'off'
    const wsId = `ws-routine-worker-${variant}-${toggle}`
    await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: `sess-${wsId}-lead`
    })
    provider.declare({ id: namespacedPaneId(1), session: `tns-${wsId}-lead`, window: 0, index: 1, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: `sess-${wsId}-lead`,
      tmuxSessionName: `tns-${wsId}-lead`,
      primaryWindowIndex: 0,
      primaryPaneId: namespacedPaneId(1)
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: lead.id,
      actorAgentId: lead.id,
      trigger: 'manual',
      leadState: 'locked'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: `sess-${wsId}-lead`,
      tmuxSessionName: `tns-${wsId}-lead`,
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const qa = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['qa'],
      sessionId: `sess-${wsId}-qa`
    })
    provider.declare({ id: namespacedPaneId(2), session: `tns-${wsId}-qa`, window: 0, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: qa.id,
      sessionId: `sess-${wsId}-qa`,
      tmuxSessionName: `tns-${wsId}-qa`,
      primaryWindowIndex: 0,
      primaryPaneId: namespacedPaneId(2)
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: qa.id,
      sessionId: `sess-${wsId}-qa`,
      tmuxSessionName: `tns-${wsId}-qa`,
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })

    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: input.urgentAssignedP0 ? 'Urgent assigned QA' : 'Routine QA backlog',
      status: 'draft',
      priority: input.urgentAssignedP0 ? 0 : 1,
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['qa'],
        ...(input.urgentAssignedP0 ? { assignedAgentId: qa.id } : {}),
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        lastImplementerAgentId: 'dev-other',
        lastReviewerAgentId: 'reviewer-other'
      }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_qa', task.id)
    ;(service as any).invalidateCaches(wsId)
    if (!input.routineWorkerWake) {
      await service.updateWorkspaceSettingsAsync(wsId, { routineWorkerWakeEnabled: false })
    }
    calls.length = 0

    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    const stored = await service.getTaskByIdAsync(task.id)
    const pasteTargets = calls
      .filter((argv) => argv[0] === 'paste-buffer')
      .map((argv) => argv[argv.indexOf('-t') + 1])
      .filter(Boolean)
    return { assignedAgentId: stored?.metadata?.assignedAgentId, pasteTargets, qa }
  } finally {
    await db.close()
  }
}

test('routine worker wake delivery injects when enabled and injects nothing when disabled', async () => {
  const enabled = await runOneWorkerWakeCycle({ routineWorkerWake: true, urgentAssignedP0: false })
  assert.deepEqual(enabled.pasteTargets, [`tns-ws-routine-worker-routine-on-qa:0.2`], 'positive control must inject into the idle QA pane')
  assert.equal(enabled.assignedAgentId, enabled.qa.id)

  const disabled = await runOneWorkerWakeCycle({ routineWorkerWake: false, urgentAssignedP0: false })
  assert.deepEqual(disabled.pasteTargets, [], 'disabled routine worker delivery must not inject')
  assert.equal(disabled.assignedAgentId, undefined, 'delivery suppression must not fabricate an assignment')
})

test('routine worker wake toggle does not suppress a direct urgent P0 assignment', async () => {
  const urgent = await runOneWorkerWakeCycle({ routineWorkerWake: false, urgentAssignedP0: true })
  assert.equal(urgent.assignedAgentId, urgent.qa.id, 'the urgent assignment remains pinned')
  assert.deepEqual(urgent.pasteTargets, [`tns-ws-routine-worker-urgent-off-qa:0.2`], 'the assigned P0 still reaches its pane')
})
