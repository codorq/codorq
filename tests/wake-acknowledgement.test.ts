import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// A 0.4.0 field report showed 71 automated wakes counted as delivered and retried through the night
// while the target pane stayed mid-turn: the presence heartbeat cleared the pending wake every time,
// so "the process is alive" was recorded as "the prompt was consumed". These tests pin the replacement
// contract - action-based acknowledgement, a bounded retry cap, and a backoff that cannot be inflated
// by a prompt nobody read.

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

type TmuxRunner = (args: ReadonlyArray<string>) => { status: number | null; stdout: string; stderr: string }

async function newService(opts: {
  tmuxRunner?: TmuxRunner
  wakeAckTimeoutMs?: number
  wakeAckMaxRetries?: number
  wakeRetryCapQuietMs?: number
} = {}) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%910000', session: 'ack-fixture', family: 'claude', index: 0 }])
  const configuredRunner = opts.tmuxRunner
  const capturePane = createPaneCaptureStub({ claudeTargets: target => provider.familyOf(target) === 'claude' })
  const tmuxRunner = configuredRunner
    ? ((args: ReadonlyArray<string>) => {
        const evidence = provider.evidence(args)
        if (evidence) return evidence
        const result = configuredRunner(args)
        if (result.status === 0 && !result.stdout.trim() && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
          return { ...result, stdout: 'claude\n' }
        }
        // Wake delivery is verified against the pane, so an empty capture refuses every send.
        if (result.status === 0 && !result.stdout) return capturePane(args) ?? result
        return result
      })
    : undefined
  const service = new MemoryService(db, {
    hostMachineIdReader: () => 'fixture-host-6682b518',
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    schedulerDisabled: true,
    mcpRuntimeSessionId: 'sess-ack-fixture',
    ...opts,
    dataDir: testFixturePath('wake-acknowledgement'),
    tmuxRunner,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader
  })
  providers.set(service, provider)
  return { db, service }
}

async function boundAgent(service: MemoryService, wsId: string, sessionName: string) {
  providers.get(service)!.configure('%910000', { session: sessionName })
  service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-ack-fixture'
  })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-ack-fixture',
    tmuxSessionName: sessionName,
    primaryWindowIndex: 0,
    primaryPaneId: '%910000'
  })
  const binding = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-ack-fixture',
    tmuxPaneId: '%910000',
    tmuxSessionName: sessionName,
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 0
  })
  // Ordinary wake probes need durable executable work before testing acknowledgement.
  service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Executable wake acknowledgement probe',
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'],
      executionReady: true, acceptanceCriteria: ['Probe wake acknowledgement'], testPlan: ['Observe delivery and action evidence'] }
  })
  return { agent, binding }
}

async function wake(service: MemoryService, wsId: string, agent: any, binding: any, target: string, title = 'Wake ack probe') {
  return (service as any).sendWakeToBindingAsync({
    workspaceId: wsId,
    agent,
    binding,
    target,
    taskId: 'wake-ack-probe',
    title,
    reason: 'test_wake'
  })
}

function releaseDedupe(service: MemoryService): void {
  const internals = service as any
  internals.pendingAcks?.clear?.()
  internals.pendingWakeTargets?.clear?.()
  internals.pendingWakeContexts?.clear?.()
}

test('a heartbeat without action evidence leaves the wake unacknowledged', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    wakeAckTimeoutMs: 5
  })
  try {
    const wsId = 'ws-ack-no-action'
    const { agent, binding } = await boundAgent(service, wsId, 'tns-ack-no-action')
    const sent = await wake(service, wsId, agent, binding, 'tns-ack-no-action:0.0')
    assert.equal(sent.ok, true, 'the probe wake should be delivered')

    // Only the presence heartbeat advances: the pane is alive and still mid-turn.
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), new Date().toISOString(), binding.id)

    await new Promise((resolve) => setTimeout(resolve, 15))
    await (service as any).checkPendingAcksAsync()

    const [state] = service.listWakeAcknowledgementStates(wsId)
    assert.equal(state.state, 'pending')
    assert.equal(state.processAlive, true)
    assert.equal(state.unacknowledgedCount, 1)
  } finally {
    await db.close()
  }
})

test('a post-wake check-in read acknowledges the wake', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    wakeAckTimeoutMs: 5
  })
  try {
    const wsId = 'ws-ack-action'
    const { agent, binding } = await boundAgent(service, wsId, 'tns-ack-action')
    await wake(service, wsId, agent, binding, 'tns-ack-action:0.0')

    const myWork = await service.workspaceMyWork(wsId, agent.id, 10, { callerVerified: true })
    assert.equal(myWork.ok, true, 'the check-in read must succeed to count as evidence')

    await new Promise((resolve) => setTimeout(resolve, 15))
    await (service as any).checkPendingAcksAsync()

    const [state] = service.listWakeAcknowledgementStates(wsId)
    assert.equal(state.state, 'acknowledged')
    assert.equal(state.unacknowledgedCount, 0)
    assert.ok(state.acknowledgedAt, 'acknowledgement records when the action arrived')

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(!schedulerRows.some((row) =>
      typeof row.message === 'string' && row.message.includes('wake_pending_no_action_evidence')
    ), 'an acknowledged wake must not be reported as pending')
  } finally {
    await db.close()
  }
})

test('a durable task write acknowledges the wake', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    wakeAckTimeoutMs: 5
  })
  try {
    const wsId = 'ws-ack-task-write'
    const { agent, binding } = await boundAgent(service, wsId, 'tns-ack-task-write')
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Acknowledging write',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    await wake(service, wsId, agent, binding, 'tns-ack-task-write:0.0')

    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: agent.id })

    await new Promise((resolve) => setTimeout(resolve, 15))
    await (service as any).checkPendingAcksAsync()

    const [state] = service.listWakeAcknowledgementStates(wsId)
    assert.equal(state.state, 'acknowledged')
  } finally {
    await db.close()
  }
})

test('unacknowledged redelivery stops at the retry cap and escalates once', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    wakeAckTimeoutMs: 5,
    wakeAckMaxRetries: 3
  })
  try {
    const wsId = 'ws-ack-cap'
    const { agent, binding } = await boundAgent(service, wsId, 'tns-ack-cap')
    const target = 'tns-ack-cap:0.0'

    for (let attempt = 0; attempt < 3; attempt += 1) {
      releaseDedupe(service)
      const sent = await wake(service, wsId, agent, binding, target)
      assert.equal(sent.ok, true, `attempt ${attempt + 1} should still be delivered`)
      db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), new Date().toISOString(), binding.id)
      await new Promise((resolve) => setTimeout(resolve, 15))
      await (service as any).checkPendingAcksAsync()
    }

    const [capped] = service.listWakeAcknowledgementStates(wsId)
    assert.equal(capped.state, 'retry_cap_reached')
    assert.equal(capped.unacknowledgedCount, 3)
    assert.equal(capped.retryCap, 3)
    assert.ok(capped.capReachedAt, 'the cap records when it was reached')

    releaseDedupe(service)
    const refused = await wake(service, wsId, agent, binding, target)
    assert.equal(refused.ok, false, 'the cap must stop further automated delivery')
    assert.equal(refused.reason, 'wake_retry_cap_reached')

    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 20)
    const escalations = leadRows.filter((row) =>
      typeof row.message === 'string' && row.message.includes('reached the automated wake retry cap')
    )
    assert.equal(escalations.length, 1, 'the cap escalates to the lead exactly once')

    // An agent action releases the cap: the pane is answering again, so redelivery resumes.
    await service.workspaceMyWork(wsId, agent.id, 10, { callerVerified: true })
    releaseDedupe(service)
    const resumed = await wake(service, wsId, agent, binding, target)
    assert.equal(resumed.ok, true, 'action evidence must clear the cap')
  } finally {
    await db.close()
  }
})

test('a retry cap expires after its configured quiet interval for the same live binding', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    wakeAckTimeoutMs: 5,
    wakeAckMaxRetries: 1,
    wakeRetryCapQuietMs: 5
  })
  try {
    const wsId = 'ws-ack-cap-quiet-expiry'
    const { agent, binding } = await boundAgent(service, wsId, 'tns-ack-cap-quiet-expiry')
    const target = 'tns-ack-cap-quiet-expiry:0.0'
    await wake(service, wsId, agent, binding, target)
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), new Date().toISOString(), binding.id)
    await new Promise((resolve) => setTimeout(resolve, 15))
    await (service as any).checkPendingAcksAsync()
    assert.equal(service.listWakeAcknowledgementStates(wsId)[0]?.state, 'retry_cap_reached')
    await new Promise((resolve) => setTimeout(resolve, 15))

    releaseDedupe(service)
    const resumed = await wake(service, wsId, agent, binding, target)
    assert.equal(resumed.ok, true, 'quiet expiry permits one ordinary redelivery without a new identity')
  } finally {
    await db.close()
  }
})

test('quiet cap expiry still refuses a busy pane', async () => {
  let paneBusy = false
  const busyCalls: string[][] = []
  const { db, service } = await newService({
    wakeAckTimeoutMs: 5,
    wakeAckMaxRetries: 1,
    wakeRetryCapQuietMs: 5,
    tmuxRunner: (args) => {
      if (paneBusy) busyCalls.push([...args])
      return paneBusy && args[0] === 'capture-pane'
      ? { status: 0, stdout: '✢ Working…\n\n❯ \n', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-ack-cap-quiet-busy'
    const { agent, binding } = await boundAgent(service, wsId, 'tns-ack-cap-quiet-busy')
    const target = 'tns-ack-cap-quiet-busy:0.0'
    await wake(service, wsId, agent, binding, target)
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), new Date().toISOString(), binding.id)
    await new Promise((resolve) => setTimeout(resolve, 15))
    await (service as any).checkPendingAcksAsync()
    await new Promise((resolve) => setTimeout(resolve, 15))

    paneBusy = true
    releaseDedupe(service)
    const refused = await wake(service, wsId, agent, binding, target)
    assert.equal(refused.ok, false)
    // The first Claude wake was verified at delivery (4965d4c5), so no inserted attempt is redriven:
    // the ordinary visible-work check refuses the busy pane, still before any paste or submit.
    assert.equal(refused.reason, 'target_busy_agent_work_visible')
    assert.equal(busyCalls.some(call => ['set-buffer', 'paste-buffer', 'send-keys'].includes(call[0])), false,
      'the busy refusal must happen before any paste or submit')
  } finally {
    await service.close()
    await db.close()
  }
})

test('workspace resume clears retry caps only for live same-binding owners', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    wakeAckTimeoutMs: 5,
    wakeAckMaxRetries: 1,
    wakeRetryCapQuietMs: 60_000
  })
  try {
    const wsId = 'ws-ack-cap-resume'
    const { agent, binding } = await boundAgent(service, wsId, 'tns-ack-cap-resume')
    const target = 'tns-ack-cap-resume:0.0'
    await wake(service, wsId, agent, binding, target)
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), new Date().toISOString(), binding.id)
    await new Promise((resolve) => setTimeout(resolve, 15))
    await (service as any).checkPendingAcksAsync()
    assert.equal(service.listWakeAcknowledgementStates(wsId)[0]?.state, 'retry_cap_reached')

    await service.setWorkspaceStatusAsync(wsId, 'paused')
    await service.setWorkspaceStatusAsync(wsId, 'active')
    assert.equal(service.listWakeAcknowledgementStates(wsId).length, 0, 'resume rotates the live binding into a fresh delivery epoch')

    releaseDedupe(service)
    assert.equal((await wake(service, wsId, agent, binding, target)).ok, true)

    // A replaced binding is not a live owner and must not be released by an unrelated resume.
    await wake(service, wsId, agent, binding, target)
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), new Date().toISOString(), binding.id)
    await new Promise((resolve) => setTimeout(resolve, 15))
    await (service as any).checkPendingAcksAsync()
    db.raw().prepare(`UPDATE terminal_bindings SET status = 'replaced' WHERE id = ?`).run(binding.id)
    await service.setWorkspaceStatusAsync(wsId, 'paused')
    await service.setWorkspaceStatusAsync(wsId, 'active')
    assert.equal(service.listWakeAcknowledgementStates(wsId)[0]?.state, 'retry_cap_reached')
  } finally {
    await db.close()
  }
})

test('an unconsumed wake does not advance the lead no-op streak', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    wakeAckTimeoutMs: 5
  })
  try {
    const wsId = 'ws-ack-streak'
    const { agent, binding } = await boundAgent(service, wsId, 'tns-ack-streak')
    const internals = service as any
    const key = `${wsId}::${agent.id}`
    internals.leadConsecutiveNoOpCount.set(key, 2)

    await wake(service, wsId, agent, binding, 'tns-ack-streak:0.0')
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), new Date().toISOString(), binding.id)
    await new Promise((resolve) => setTimeout(resolve, 15))
    await (service as any).checkPendingAcksAsync()

    assert.equal(internals.hasUnacknowledgedWakeForAgent(agent.id), true, 'the delivered prompt is still unconsumed')
    assert.equal(
      internals.leadConsecutiveNoOpCount.get(key),
      2,
      'a prompt the lead never read cannot count as a nag it ignored'
    )

    await service.workspaceMyWork(wsId, agent.id, 10, { callerVerified: true })
    assert.equal(internals.hasUnacknowledgedWakeForAgent(agent.id), false, 'action evidence releases the streak freeze')
  } finally {
    await db.close()
  }
})
