import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { metadataView } from './support/task-metadata.js'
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

async function newService(opts: { wakeReadyLowWatermark?: number; wakeLeadDebounceMs?: number; wakeIdleIntervalMs?: number; tmuxRunner?: TmuxRunner } = {}) {
  const db = await createTestMemoryDb()
  const configuredRunner = opts.tmuxRunner
  const capturePane = createPaneCaptureStub({ claudeTargets: (target: string) => target.startsWith('tns-codorq-lead') }) // leads run Claude Code, devs Codex
  const tmuxRunner = configuredRunner
    ? ((args: ReadonlyArray<string>) => {
      const result = configuredRunner(args)
      if (result.status === 0 && args[0] === 'display-message' && args.includes('#{pane_current_command}') && (!result.stdout.trim() || result.stdout.trim() === '0')) {
        return { ...result, stdout: 'claude\n' }
      }
      // Wake delivery is verified against the pane, so an empty capture would refuse every
      // send. Emulate a live pane unless the suite's own runner answered.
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
    ...opts,
    tmuxRunner
  })
  return { db, service }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function assertLeadWakeDelivered(calls: string[][], target: string): void {
  const setBufferIndex = calls.findIndex((call) => call[0] === 'set-buffer')
  assert.ok(setBufferIndex >= 0, 'expected lead wake set-buffer delivery')
  const setBuffer = calls[setBufferIndex]
  const bufferName = setBuffer[2]
  assert.equal(setBuffer[4], 'codorq-wake: lead')
  // Delivery is verified against the pane, so capture-pane probes are interleaved with the
  // delivery calls. Assert the delivery sequence itself rather than its absolute offsets.
  const delivery = calls.slice(setBufferIndex + 1).filter((call) => call[0] !== 'capture-pane' &&
    // A Claude wake also reads the pane mode before paste and before Enter (4965d4c5).
    !(call[0] === 'display-message' && call.includes('#{pane_in_mode}')))
  assert.deepEqual(delivery[0], ['paste-buffer', '-p', '-b', bufferName, '-t', target])
  assert.deepEqual(delivery[1], ['delete-buffer', '-b', bufferName])
  assert.deepEqual(delivery[2], ['send-keys', '-t', target, 'C-m'])
}

async function findCheckpoints(service: MemoryService, listId: string): Promise<any[]> {
  const graph = await (service as any).getTaskGraphAsync(listId)
  return graph.tasks.filter((task: any) => task.metadata?.kind === 'ready_backlog_checkpoint')
}

function leadMessages(service: MemoryService, wsId: string, needle: string): any[] {
  return service.listChannelHistory(`workspace/${wsId}/lead`, 50)
    .filter((row) => typeof row.message === 'string' && row.message.includes(needle))
}

test('low-watermark: below threshold with executable backlog creates a lead checkpoint instead of auto-promoting', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-backlog-checkpoint-ready'
    await service.upsertWorkspace({ id: wsId, title: 'Backlog Checkpoint Ready', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })

    const promotable = service.createTask({
      listId,
      title: 'Executable draft task',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        executionReady: true,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Implement the executable slice'],
        testPlan: ['Run the focused test']
      }
    })
    const placeholder = service.createTask({
      listId,
      title: 'Planning placeholder',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Needs details before release']
      }
    })

    const work = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(work.ok, true)

    const promoted = await service.getTaskByIdAsync(promotable.id)
    const held = await service.getTaskByIdAsync(placeholder.id)

    // The runtime no longer auto-promotes; the lead promotes via the checkpoint.
    assert.equal(promoted?.status, 'draft')
    assert.equal(metadataView(promoted).backlogDecision?.reasonCode, 'awaiting_lead_checkpoint')
    assert.equal(held?.status, 'draft')
    assert.equal(metadataView(held).backlogDecision?.reasonCode, 'held_not_executable')
    assert.equal(metadataView(held).dispatchDecision?.outcome, 'held')

    const checkpoints = await findCheckpoints(service, listId)
    assert.equal(checkpoints.length, 1, 'exactly one lead checkpoint is created')
    assert.equal(checkpoints[0].status, 'ready')
    assert.deepEqual(checkpoints[0].metadata?.requiredRoles, ['lead'])
    assert.equal(checkpoints[0].metadata?.readyLowWatermark, 1)
    assert.ok((checkpoints[0].metadata?.candidateTaskIds || []).includes(promotable.id))
    assert.ok((checkpoints[0].metadata?.preparableTaskIds || []).includes(promotable.id))
    assert.equal(leadMessages(service, wsId, 'Ready-backlog checkpoint created').length, 1)
  } finally {
    await db.close()
  }
})

test('low-watermark: a saturated downstream pipeline suppresses the checkpoint (no lead churn)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-backlog-saturated'
    await service.upsertWorkspace({ id: wsId, title: 'Backlog Saturated', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })

    // ready=0 (nothing promotable yet), but there IS a promotable draft backlog...
    service.createTask({
      listId,
      title: 'Executable draft task',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        executionReady: true,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Implement the executable slice'],
        testPlan: ['Run the focused test']
      }
    })
    // ...and actionable work is already in flight downstream (a saturated pipeline).
    const inFlight = service.createTask({
      listId,
      title: 'Work already in flight',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['Do the in-flight work'],
        testPlan: ['Run the in-flight test']
      }
    })
    service.updateTask({ id: inFlight.id, status: 'in_progress', actorAgentId: dev.id })

    const work = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(work.ok, true)

    const checkpoints = await findCheckpoints(service, listId)
    assert.equal(checkpoints.length, 0, 'no checkpoint is minted while the pipeline is saturated downstream')
    assert.equal(leadMessages(service, wsId, 'Ready-backlog checkpoint created').length, 0)
  } finally {
    await db.close()
  }
})

test('low-watermark: a backlog that only waits on a human mints no checkpoint', async (t) => {
  const waitForms = [
    { name: 'requiredActor operator gate', expectedDecision: 'awaiting_operator', metadata: { requiredActor: 'operator' } },
    { name: 'waiting activity state', expectedDecision: 'awaiting_lead_checkpoint', metadata: { activityState: 'waiting_for_human' } },
    { name: 'pending human approval', expectedDecision: 'awaiting_lead_checkpoint', metadata: { waitingForHumanApprovalId: 'approval-1' } },
    { name: 'operator blocked reason', expectedDecision: 'awaiting_lead_checkpoint', metadata: { blockedReason: 'awaiting_operator' } }
  ]

  for (const [index, form] of waitForms.entries()) {
    await t.test(form.name, async () => {
      const { db, service } = await newService()
      try {
        const wsId = `ws-backlog-human-wait-${index}`
        await service.upsertWorkspace({ id: wsId, title: 'Backlog Human Wait', paths: [`/tmp/${wsId}`] })
        const listId = `work::workspace-${wsId}`
        const dev = await service.registerAgentInstance({
          workspaceId: wsId,
          family: 'codex',
          roles: ['dev'],
          sessionId: 'dev-session'
        })
        await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })

        const waitingTask = service.createTask({
          listId,
          title: 'Human-waiting backlog task',
          status: 'draft',
          metadata: {
            workspaceId: wsId,
            executionReady: true,
            requiredRoles: ['dev'],
            acceptanceCriteria: ['Keep the task held for its human decision'],
            testPlan: ['Confirm no lead checkpoint is created'],
            ...form.metadata
          }
        })

        const work = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
        assert.equal(work.ok, true)

        assert.equal(metadataView(await service.getTaskByIdAsync(waitingTask.id)).backlogDecision?.reasonCode, form.expectedDecision)
        assert.equal((await findCheckpoints(service, listId)).length, 0, 'a human-only wait does not trigger a lead checkpoint')
        assert.equal(leadMessages(service, wsId, 'Ready-backlog checkpoint created').length, 0)
      } finally {
        await service.close()
        await db.close()
      }
    })
  }
})

test('workflow release promotes gate-held child and runs the normal idle dispatch fill', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeIdleIntervalMs: 0,
    tmuxRunner: (args) => {
      calls.push([...args])
      if (args[0] === 'display-message') return { status: 0, stdout: '0', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-workflow-release-fill'
    await service.upsertWorkspace({ id: wsId, title: 'Workflow Release Fill', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session',
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'dev-session',
      tmuxSessionName: 'tns-codorq-dev',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const summary = service.createTask({
      listId,
      title: 'Delivery summary',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        isSummaryTask: true,
        summaryTask: true,
        requiredRoles: ['lead'],
        executionReady: false
      }
    })
    const child = service.createTask({
      listId,
      title: 'Gate-held child',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        parentTaskId: summary.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Implement after workflow release'],
        testPlan: ['Run focused workflow release test']
      }
    })

    const first = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(first.ok, true, first.ok ? undefined : first.message)
    const held = await service.getTaskByIdAsync(child.id)
    assert.equal(held?.status, 'draft')
    assert.equal(metadataView(held).backlogDecision?.reasonCode, 'awaiting_workflow_gate')

    calls.length = 0
    await service.updateTaskAsync({
      id: summary.id,
      metadata: {
        executionReady: true
      }
    })

    const assigned = await service.getTaskByIdAsync(child.id)
    assert.equal(assigned?.status, 'ready')
    assert.equal(metadataView(assigned).backlogDecision?.reasonCode, 'workflow_gate_released')
    assert.equal(assigned?.metadata?.assignedAgentId, dev.id)
    assert.equal(metadataView(assigned).routing?.claimMode, 'scheduler_idle_wake')
  } finally {
    await db.close()
  }
})

test('low-watermark: promotable backlog assigns the checkpoint to a reachable lead and wakes that pane once', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeLeadDebounceMs: 5,
    tmuxRunner: (args) => {
      calls.push([...args])
      if (args[0] === 'display-message') return { status: 0, stdout: '0', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-backlog-lead-wake'
    await service.upsertWorkspace({ id: wsId, title: 'Backlog Lead Wake', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true,
      sessionId: 'lead-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'lead-session' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'lead-session',
      tmuxSessionName: 'tns-codorq-lead',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    const quietAt = new Date(Date.now() - 120_000).toISOString()
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(quietAt, lead.id)
    db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?').run(quietAt, quietAt, lead.id)
    db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?').run(quietAt, quietAt, 'lead-session')

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session',
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })

    const backlog = service.createTask({
      listId,
      title: 'Promotable dev draft',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        executionReady: true,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Implement the next dev slice'],
        testPlan: ['Run focused dev test']
      }
    })

    calls.length = 0
    const work = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(work.ok, true)
    await sleep(30)

    const [checkpoint] = await findCheckpoints(service, listId)
    assert.ok(checkpoint, 'checkpoint created')
    assert.equal(checkpoint.metadata?.assignedAgentId, lead.id, 'checkpoint is concrete lead work')
    assert.ok((checkpoint.metadata?.preparableTaskIds || []).includes(backlog.id))
    assertLeadWakeDelivered(calls, 'tns-codorq-lead:0.1')

    const sentRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
      .filter((row) => typeof row.message === 'string' && row.message.includes('Scheduler wake sent'))
    assert.equal(sentRows.length, 1, 'first check sends one lead wake')
    assert.equal((sentRows[0].metadata as any)?.taskId, checkpoint.id, 'the coalesced lead wake still names the checkpoint task')

    calls.length = 0
    const second = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(second.ok, true)
    await sleep(30)

    assert.equal(calls.some((call) => call[0] === 'set-buffer'), false, 'unchanged checkpoint does not spam another wake')
  } finally {
    await db.close()
  }
})

test('low-watermark: configurable threshold raises a checkpoint even when the ready queue is non-empty but below the watermark', async () => {
  const { db, service } = await newService({ wakeReadyLowWatermark: 2 })
  try {
    const wsId = 'ws-backlog-threshold'
    await service.upsertWorkspace({ id: wsId, title: 'Backlog Threshold', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })

    // One ready task: under the default watermark of 1 this would be "healthy",
    // but the configured watermark of 2 keeps it below threshold.
    service.createTask({
      listId,
      title: 'Single ready task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const backlog = service.createTask({
      listId,
      title: 'Executable backlog draft',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        executionReady: true,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Implement the next slice'],
        testPlan: ['Run the focused test']
      }
    })

    const work = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(work.ok, true)

    const checkpoints = await findCheckpoints(service, listId)
    assert.equal(checkpoints.length, 1, 'a checkpoint is raised because 1 ready < watermark 2')
    assert.equal(checkpoints[0].metadata?.readyLowWatermark, 2)
    assert.equal(checkpoints[0].metadata?.readyExecutableCount, 1)
    assert.ok((checkpoints[0].metadata?.candidateTaskIds || []).includes(backlog.id))
  } finally {
    await db.close()
  }
})

test('low-watermark: held backlog records reasons and a single checkpoint; repeated checks do not re-stamp or duplicate (finding 03453618)', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeLeadDebounceMs: 5,
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-backlog-checkpoint-idempotent'
    await service.upsertWorkspace({ id: wsId, title: 'Backlog Checkpoint Idempotent', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true,
      sessionId: 'lead-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'lead-session' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'lead-session',
      tmuxSessionName: 'tns-codorq-lead',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })

    const operatorGated = service.createTask({
      listId,
      title: 'Operator approval checkpoint',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        executionReady: true,
        requiredActor: 'operator',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Operator approves release'],
        testPlan: ['Confirm operator gate remains held']
      }
    })
    const placeholder = service.createTask({
      listId,
      title: 'Planning placeholder',
      status: 'draft',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Needs details before release']
      }
    })

    const first = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(first.ok, true)
    await sleep(30)
    // Held candidates stay unwoken; the separate ready lead-checkpoint may request planning.
    const writes = calls.filter(call => ['paste-buffer', 'send-keys'].includes(call[0]))
    assert.equal(writes.length, 2, 'one checkpoint paste and one submit, with no held-work writes')
    const buffers = calls.filter(call => call[0] === 'set-buffer')
    assert.equal(buffers.length, 1)
    assert.ok(calls.some(call => call[0] === 'paste-buffer' && call[call.indexOf('-b') + 1] === buffers[0][2]),
      'every set-buffer must belong to the attributed lead paste')
    assert.ok(writes.every(call => call[call.indexOf('-t') + 1] === 'tns-codorq-lead:0.2'))
    const delivered = service.listChannelHistory(`workspace/${wsId}/scheduler`, 100)
      .filter(row => row.metadata?.kind === 'scheduler_wake_sent')
    assert.ok(delivered.length > 0)
    const checkpoint = (await findCheckpoints(service, listId))[0]
    assert.ok(checkpoint)
    assert.ok(delivered.every(row => row.metadata?.taskId === checkpoint.id))
    assert.ok(delivered.every(row => row.metadata?.taskId !== operatorGated.id && row.metadata?.taskId !== placeholder.id))

    const gatedAfterFirst = await service.getTaskByIdAsync(operatorGated.id)
    const placeholderAfterFirst = await service.getTaskByIdAsync(placeholder.id)
    assert.equal(metadataView(gatedAfterFirst).backlogDecision?.reasonCode, 'awaiting_operator')
    assert.equal(metadataView(placeholderAfterFirst).backlogDecision?.reasonCode, 'held_not_executable')
    assert.equal(gatedAfterFirst?.metadata?.wakeSubmission, undefined)
    assert.equal(placeholderAfterFirst?.metadata?.wakeSubmission, undefined)
    const gatedUpdatedAt1 = gatedAfterFirst?.updatedAt
    const placeholderUpdatedAt1 = placeholderAfterFirst?.updatedAt
    const gatedDecisionAt1 = metadataView(gatedAfterFirst).backlogDecision?.at

    const checkpointsAfterFirst = await findCheckpoints(service, listId)
    assert.equal(checkpointsAfterFirst.length, 1, 'one checkpoint after the first check')
    assert.equal(checkpointsAfterFirst[0].metadata?.assignedAgentId, undefined, 'all-held checkpoint remains unassigned')

    await new Promise((resolve) => setTimeout(resolve, 5))

    const second = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(second.ok, true)

    const gatedAfterSecond = await service.getTaskByIdAsync(operatorGated.id)
    const placeholderAfterSecond = await service.getTaskByIdAsync(placeholder.id)

    assert.equal(gatedAfterSecond?.updatedAt, gatedUpdatedAt1, 'held operator-gated task must not be re-stamped on the second idle check')
    assert.equal(placeholderAfterSecond?.updatedAt, placeholderUpdatedAt1, 'held placeholder must not be re-stamped on the second idle check')
    assert.equal(metadataView(gatedAfterSecond).backlogDecision?.at, gatedDecisionAt1, 'held backlogDecision timestamp must stay stable so stale detection is not masked')
    assert.equal(metadataView(gatedAfterSecond).backlogDecision?.reasonCode, 'awaiting_operator')
    assert.equal(metadataView(placeholderAfterSecond).backlogDecision?.reasonCode, 'held_not_executable')

    const checkpointsAfterSecond = await findCheckpoints(service, listId)
    assert.equal(checkpointsAfterSecond.length, 1, 'the checkpoint must not be duplicated on the second check (no spam)')
  } finally {
    await service.close()
    await db.close()
  }
})

test('low-watermark: one exhaustion notice across session services per depletion', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-backlog-exhausted'
    await service.upsertWorkspace({ id: wsId, title: 'Backlog Exhausted', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true,
      sessionId: 'lead-session'
    })
    const leadSession = await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'lead-session' })
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session'
    })
    const devSession = await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })

    async function checkIn(agentId: string, sessionId: string, transportId: string) {
      // The MCP handler constructs a fresh scoped service for each bound call.
      const sessionService = service.withMcpSession(transportId, undefined, sessionId)
      try {
        const work = await sessionService.workspaceMyWork(wsId, agentId, 20, { detail: 'full' })
        assert.equal(work.ok, true)
      } finally {
        await sessionService.close()
      }
    }

    const countNotices = () => leadMessages(service, wsId, 'Ready-backlog exhausted').length

    const first = await service.workspaceMyWork(wsId, lead.id, 20, { detail: 'full' })
    assert.equal(first.ok, true)
    assert.equal(countNotices(), 1, 'fresh workspace records exhaustion once')
    assert.equal((await findCheckpoints(service, listId)).length, 0, 'no checkpoint when there is no backlog to replenish from')

    await checkIn(lead.id, leadSession.sessionId, 'lead-transport')
    await checkIn(dev.id, devSession.sessionId, 'dev-transport')
    await checkIn(lead.id, leadSession.sessionId, 'lead-transport')
    assert.equal(countNotices(), 1, 'new service instances share the existing exhaustion period')

    const task = await service.createTaskAsync({
      listId,
      title: 'Replenished work',
      status: 'ready',
      actorAgentId: lead.id,
      metadata: {
        workspaceId: wsId,
        completionPolicy: 'non_git',
        executionReady: true,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['Use the replenished work'],
        testPlan: ['Check that ready work resets exhaustion']
      }
    })
    await checkIn(dev.id, devSession.sessionId, 'dev-transport')
    assert.equal(countNotices(), 1, 'executable ready work emits no exhaustion notice')

    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['reviewer'] })
    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['qa'] })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    const result = await service.addQaResultAsync({
      workspaceId: wsId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['regression']
    })
    const completed = await service.updateTaskAsync({
      id: task.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: result.id } }
    })
    assert.equal(completed?.status, 'done')
    await Promise.all([
      checkIn(lead.id, leadSession.sessionId, 'lead-transport'),
      checkIn(dev.id, devSession.sessionId, 'dev-transport')
    ])
    assert.equal(countNotices(), 2, 'a new depletion records one notice across concurrent check-ins')
  } finally {
    await service.close()
    await db.close()
  }
})

test('low-watermark: recoverable blocked work and dependency-blocked work both wait for the lead checkpoint, not auto-recovery', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-backlog-checkpoint-blocked'
    await service.upsertWorkspace({ id: wsId, title: 'Backlog Checkpoint Blocked', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'dev-session' })

    const clearBlocked = service.createTask({
      listId,
      title: 'Blocked recovery task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        blockedReason: 'manual stale block',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Recover this task'],
        testPlan: ['Run focused recovery test']
      }
    })
    service.updateTask({ id: clearBlocked.id, status: 'blocked', actorAgentId: dev.id })
    const dependency = service.createTask({
      listId,
      title: 'Dependency still open',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['Finish dependency'],
        testPlan: ['Run dependency test']
      }
    })
    service.updateTask({ id: dependency.id, status: 'in_progress', actorAgentId: dev.id })
    const blockedByDependency = service.createTask({
      listId,
      title: 'Dependency blocked task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Wait for dependency'],
        testPlan: ['Confirm dependency block']
      }
    })
    service.addTaskDependency({
      taskId: blockedByDependency.id,
      dependsOnTaskId: dependency.id
    })

    const work = await service.workspaceMyWork(wsId, dev.id, 20, { detail: 'full' })
    assert.equal(work.ok, true)

    const recovered = await service.getTaskByIdAsync(clearBlocked.id)
    const held = await service.getTaskByIdAsync(blockedByDependency.id)
    // Backlog decisions are still recorded (the recoverable-blocked task is preparable,
    // the dependency-blocked task waits on its dependency)...
    assert.equal(recovered?.status, 'blocked')
    assert.equal(metadataView(recovered).backlogDecision?.reasonCode, 'awaiting_lead_checkpoint')
    assert.equal(held?.status, 'blocked')
    assert.equal(metadataView(held).backlogDecision?.reasonCode, 'awaiting_dependency')

    // ...but the in_progress dependency keeps the pipeline non-empty, so ready=0 is a
    // saturated pipeline rather than starvation: no lead checkpoint is minted (would
    // otherwise churn every tick). A checkpoint is raised only once the pipeline drains.
    const checkpoints = await findCheckpoints(service, listId)
    assert.equal(checkpoints.length, 0)
  } finally {
    await db.close()
  }
})

test('lead-wake debounce: a later reason joins the pending window without sliding it or replacing its task id', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeLeadDebounceMs: 20,
    tmuxRunner: (args) => {
      calls.push([...args])
      if (args[0] === 'display-message') return { status: 0, stdout: '0', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-lead-wake-no-slide'
    await service.upsertWorkspace({ id: wsId, title: 'Lead wake no slide', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'dev'],
      claimLeadIfMissing: true,
      sessionId: 'lead-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'lead-session' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'lead-session',
      tmuxSessionName: 'tns-codorq-lead-slide',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    const quietAt = new Date(Date.now() - 120_000).toISOString()
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(quietAt, lead.id)
    db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?').run(quietAt, quietAt, lead.id)
    db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?').run(quietAt, quietAt, 'lead-session')
    const leadWork = service.createTask({
      listId,
      title: 'Lead-owned slice',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: lead.id, acceptanceCriteria: ['Route backlog'], testPlan: ['n/a'] }
    })
    assert.equal((await service.getTaskByIdAsync(leadWork.id))?.metadata?.assignedAgentId, lead.id, 'fixture: the lead owns concrete ready work')
    calls.length = 0

    const wake = (service as any).maybeWakeLeadForEventAsync.bind(service)
    wake(wsId, 'Ready-backlog checkpoint: prepare backlog.', leadWork.id)
    const pendingTimer = (service as any).leadWakeDebounce.get(wsId)
    assert.ok(pendingTimer, 'the first reason opens the window')
    wake(wsId, 'Capacity runway: dev lane below runway.')
    assert.equal((service as any).leadWakeDebounce.get(wsId), pendingTimer, 'the second reason keeps the pending timer instead of restarting it')

    await sleep(80)
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assertLeadWakeDelivered(calls, 'tns-codorq-lead-slide:0.1')
    const sentRows = schedulerRows
      .filter((row) => typeof row.message === 'string' && row.message.includes('Scheduler wake sent'))
    assert.equal(sentRows.length, 1, 'both reasons collapse into one wake')
    assert.equal((sentRows[0].metadata as any)?.taskId, leadWork.id, 'the wake carries the first task id, not the later undefined one')
    assert.match(String((sentRows[0].metadata as any)?.taskTitle), /Ready-backlog checkpoint.*Capacity runway/)
  } finally {
    await db.close()
  }
})
