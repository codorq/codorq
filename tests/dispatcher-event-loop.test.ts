import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { isLeadLaneCoordinationContainer } from '../src/core/task-visibility.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { metadataView } from './support/task-metadata.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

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

/**
 * A tmux stub that models the one thing delivery now depends on: a paste that actually lands.
 *
 * Delivery verifies insertion before pressing Enter (isInjectedPromptInsertionVerified), so a
 * stub whose capture-pane always returns empty makes every wake abort with
 * prompt_insertion_unverified and never submit. Seven tests in this suite shared an inline
 * empty-output runner and three of them went red for exactly that reason. Echoing the pasted
 * buffer back on capture is what a real pane does, and it is what lets these tests exercise the
 * submit path at all rather than silently asserting against a failed delivery.
 */
function recordingPaneRunner(calls: string[][], family: 'claude' | 'codex' = 'claude'): TmuxRunner {
  const rule = '─'.repeat(78)
  const claudeFrame = (content: string, above = '') => `${above}${rule}\n❯ ${content}\n${rule}\n  ? for shortcuts\n`
  const claude = family === 'claude'
  const pastedByTarget = new Map<string, string>()
  const buffers = new Map<string, string>()
  const submitted = new Set<string>()
  const capturesSinceSubmit = new Map<string, number>()
  return (args: ReadonlyArray<string>) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) {
      return { status: 0, stdout: '0', stderr: '' }
    }
    if (args[0] === 'set-buffer') {
      const name = args[2]
      if (name) buffers.set(name, args[4] ?? '')
    }
    if (args[0] === 'paste-buffer') {
      const name = args[args.indexOf('-b') + 1]
      const target = args[args.indexOf('-t') + 1]
      if (target) {
        pastedByTarget.set(target, buffers.get(name) ?? '')
        submitted.delete(target)
      }
    }
    if (args[0] === 'send-keys') {
      const target = args[args.indexOf('-t') + 1]
      if (target) { submitted.add(target); capturesSinceSubmit.set(target, 0) }
    }
    if (args[0] === 'capture-pane') {
      const target = args[args.indexOf('-t') + 1]
      const pasted = target ? pastedByTarget.get(target) : undefined
      if (!pasted) return { status: 0, stdout: claude ? claudeFrame('') : '', stderr: '' }
      // After the submit the composer has drained and the pane shows a changed, non-empty
      // redraw, which is what the submission acknowledgement looks for.
      if (target && submitted.has(target)) {
        // A real pane passes through two states after the submit, and both matter here.
        // Immediately after the key it shows the SUBMITTED TURN -- a bare drained prompt is what
        // the runtime classifies as prompt_consumed_without_submitted_turn, so a stub that goes
        // straight to idle makes a successful delivery look like a silent drop. Once the turn
        // finishes the pane returns to idle, which is what lets a later redrive be considered at
        // all; leaving it permanently "Working" makes every subsequent wake read as a busy pane.
        const seen = (capturesSinceSubmit.get(target) ?? 0) + 1
        capturesSinceSubmit.set(target, seen)
        if (seen <= 1) return {
          status: 0, stdout: claude ? claudeFrame('', `> ${pasted}\n✻ Working…\n`) : `\u2022 Working\n  \u21b3 ${pasted}\n\u203a \n`,
          stderr: ''
        }
        return { status: 0, stdout: claude ? claudeFrame('') : '$ \n', stderr: '' }
      }
      // Before it, the pasted text is sitting in the composer: that is the insertion evidence.
      return { status: 0, stdout: claude ? claudeFrame(pasted) : `› ${pasted}\n`, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

function assertWakePasteAt(calls: string[][], offset: number, target: string): void {
  const setBufferOffset = calls.slice(offset).findIndex((call) => call[0] === 'set-buffer')
  assert.ok(setBufferOffset >= 0, `expected a wake paste at or after offset ${offset}`)
  const start = offset + setBufferOffset
  const setBuffer = calls[start]
  const bufferName = setBuffer[2]
  assert.ok(calls.slice(offset, start).some((call) => call[0] === 'capture-pane' && call.includes(target)), 'expected pending-input capture before delivery')
  assert.equal(setBuffer[4], AUTOMATED_WAKE_PROMPT)
  assert.deepEqual(calls.slice(start + 1, start + 5), [
    ['display-message', '-p', '-t', target, '#{pane_in_mode}'],
    ['capture-pane', '-t', target, '-p', '-J', '-e'],
    ['paste-buffer', '-p', '-b', bufferName, '-t', target],
    ['delete-buffer', '-b', bufferName]
  ])

  // Claude delivery verifies the pasted composer, then reads pane mode
  // immediately before the submit key.
  const after = calls.slice(start + 5)
  const submitOffset = after.findIndex((call) => call[0] === 'send-keys' && call.includes(target))
  assert.ok(submitOffset >= 0, 'expected the wake to be submitted after the paste')
  assert.deepEqual(after[submitOffset], ['send-keys', '-t', target, 'C-m'])
  assert.deepEqual(after[submitOffset - 1], ['display-message', '-p', '-t', target, '#{pane_in_mode}'])
  assert.ok(
    after.slice(0, submitOffset - 1).every((call) => call[0] === 'capture-pane'),
    'only insertion-verification captures may sit between the paste and the mode check'
  )
  assert.ok(
    after.slice(0, submitOffset).some((call) => call[0] === 'capture-pane' && call.includes(target)),
    'expected an insertion-verification capture of this target before the submit key'
  )
  assert.deepEqual(after[submitOffset + 1], ['capture-pane', '-t', target, '-p', '-J', '-e'])
}

function hasPasteTo(calls: string[][], target: string): boolean {
  return calls.some((c) => c[0] === 'paste-buffer' && c[5] === target)
}

// `panes` declares the provider-process proof each registration must show. It is visible only
// while the agent registers, so the scenarios after it see the tests' own pane model unchanged.
async function newService(opts: {
  tmuxRunner?: TmuxRunner
  schedulerDisabled?: boolean
  wakeAckTimeoutMs?: number
  wakeAssignedNotClaimedTimeoutMs?: number
  panes?: Parameters<typeof providerProcessFixture>[0]
} = {}) {
  const { panes, ...serviceOpts } = opts
  const db = await createTestMemoryDb()
  const provider = panes ? providerProcessFixture(panes) : undefined
  const configuredRunner = serviceOpts.tmuxRunner
  const tmuxRunner = configuredRunner
    ? ((args: ReadonlyArray<string>) => {
      const result = configuredRunner(args)
      const evidence = provider?.starting ? provider.evidence(args) : null
      if (evidence) return evidence
      if (result.status === 0 && !result.stdout.trim() && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { ...result, stdout: 'claude\n' }
      }
      return result
    })
    : undefined
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    ...serviceOpts,
    ...(provider ? { processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader } : {}),
    tmuxRunner,
    tmuxRunnerAsync: provider?.observationRunner()
  })
  provider?.bindStartup(service)
  return { db, service }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('assigned-but-not-claimed task with a live, reachable agent is redriven instead of silenced', async () => {
  const calls: string[][] = []
    const { db, service } = await newService({
    panes: [{ id: '%900000', session: 'tns-codorq-anc', family: 'claude', index: 0 }],
    tmuxRunner: recordingPaneRunner(calls),
    wakeAckTimeoutMs: 5,
    wakeAssignedNotClaimedTimeoutMs: 10
  })
  try {
    const wsId = 'ws-anc'
    service.upsertWorkspace({ id: wsId, title: 'ANC', paths: ['/tmp/ws-anc'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-anc' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-anc',
      tmuxSessionName: 'tns-codorq-anc',
      primaryWindowIndex: 0,
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-anc',
      tmuxSessionName: 'tns-codorq-anc',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })
    await sleep(20)

    const task = service.createTask({
      listId,
      title: 'Assigned not claimed task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await sleep(20)
    assertWakePasteAt(calls, 0, 'tns-codorq-anc:0.0')
    const afterInitial = calls.length

    // First sweep: detection only, no re-wake yet.
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    assert.equal(calls.length, afterInitial, 'first sweep should only start the clock, not re-wake')

    // Second sweep after the timeout: retry the assigned agent.
    await sleep(20)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    assertWakePasteAt(calls, afterInitial, 'tns-codorq-anc:0.0')

    // Third sweep after the anti-storm cooldown: the one bounded retry is exhausted, but the
    // agent is still confirmed reachable, so it must be redriven, not silenced (AC1/AC2).
    const retried = service['getTaskById'](task.id)
    const retriedMetadata = { ...(retried?.metadata || {}) } as Record<string, any>
    retriedMetadata.assignedClaim = {
      ...(retriedMetadata.assignedClaim || {}),
      lastActionAt: new Date(Date.now() - 31_000).toISOString()
    }
    db.raw().prepare(`UPDATE tasks SET metadata_json = ? WHERE id = ?`).run(JSON.stringify(retriedMetadata), task.id)
    await sleep(20)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 30)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake attention: "Assigned not claimed task"') &&
      row.message.includes('assigned_not_claimed redrive #1 (confirmed reachable)')
    ), 'a reachable assigned agent is redriven with an attention-level wake, not escalated/held')

    const afterFirstRedrive = service['getTaskById'](task.id)
    assert.equal(afterFirstRedrive?.metadata?.assignedAgentId, agent.id, 'redrive keeps the assignment pin')
    assert.equal(afterFirstRedrive?.metadata?.backlogDecision, undefined, 'redrive never sets a backlog hold')
    assert.equal(metadataView(afterFirstRedrive).assignedNotClaimed?.classification, 'reachable_redriven')
    assert.equal(metadataView(afterFirstRedrive).assignedNotClaimed?.cycleCount, 1)
    assert.ok(
      !service.listChannelHistory(`workspace/${wsId}/lead`, 30).some((row) =>
        typeof row.message === 'string' && row.message.includes('Assigned-but-not-claimed')
      ),
      'the first redrive cycle does not yet raise lead attention'
    )

    // Fourth sweep: a redrive resets retries to 0, so the next expiry does one more bounded
    // wake_retry before the redrive path is reachable again.
    const afterFirstRedriveMetadata = { ...(afterFirstRedrive?.metadata || {}) } as Record<string, any>
    afterFirstRedriveMetadata.assignedClaim = {
      ...(afterFirstRedriveMetadata.assignedClaim || {}),
      deadlineAt: new Date(Date.now() - 1_000).toISOString(),
      lastActionAt: new Date(Date.now() - 31_000).toISOString()
    }
    db.raw().prepare(`UPDATE tasks SET metadata_json = ? WHERE id = ?`).run(JSON.stringify(afterFirstRedriveMetadata), task.id)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const afterSecondWakeRetry = service['getTaskById'](task.id)
    assert.equal(metadataView(afterSecondWakeRetry).assignedNotClaimed?.action, 'wake_retry', 'redrive alternates with one bounded wake_retry before the next redrive cycle')

    // Fifth sweep, second redrive cycle: still reachable, still unclaimed -> redriven again,
    // and this time the lead is notified that the agent is still pinned (not unpinned).
    const afterSecondWakeRetryMetadata = { ...(afterSecondWakeRetry?.metadata || {}) } as Record<string, any>
    afterSecondWakeRetryMetadata.assignedClaim = {
      ...(afterSecondWakeRetryMetadata.assignedClaim || {}),
      deadlineAt: new Date(Date.now() - 1_000).toISOString(),
      lastActionAt: new Date(Date.now() - 31_000).toISOString()
    }
    db.raw().prepare(`UPDATE tasks SET metadata_json = ? WHERE id = ?`).run(JSON.stringify(afterSecondWakeRetryMetadata), task.id)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const afterSecondRedrive = service['getTaskById'](task.id)
    assert.equal(afterSecondRedrive?.metadata?.assignedAgentId, agent.id, 'second redrive cycle still keeps the pin')
    assert.equal(afterSecondRedrive?.metadata?.backlogDecision, undefined, 'still no backlog hold after two redrive cycles')
    assert.equal(metadataView(afterSecondRedrive).assignedNotClaimed?.classification, 'reachable_redriven')
    assert.equal(metadataView(afterSecondRedrive).assignedNotClaimed?.cycleCount, 2)
    assert.ok(
      service.listChannelHistory(`workspace/${wsId}/lead`, 30).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Assigned-but-not-claimed: "Assigned not claimed task"') &&
        row.message.includes('confirmed reachable but has not claimed it yet; still being re-driven (not unpinned)')
      ),
      'the second redrive cycle notifies the lead without unpinning the live agent'
    )
  } finally {
    await db.close()
  }
})

test('assigned-but-not-claimed task with a genuinely unreachable agent still trips the loop breaker', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    wakeAckTimeoutMs: 5,
    wakeAssignedNotClaimedTimeoutMs: 10
  })
  try {
    const wsId = 'ws-anc-dead'
    service.upsertWorkspace({ id: wsId, title: 'ANC dead', paths: ['/tmp/ws-anc-dead'] })
    const listId = `work::workspace-${wsId}`

    // No terminal binding and no live runtime session: this assigned agent is genuinely
    // unreachable, not merely slow to claim (AC2/AC4).
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-anc-dead' })

    const task = service.createTask({
      listId,
      title: 'Assigned to unreachable agent',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await sleep(20)

    // First sweep: records the claim deadline only.
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    // Second sweep after the deadline: unreachable -> unpinned and escalated, cycle 1 (not held yet).
    await sleep(20)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const cycle1 = service['getTaskById'](task.id)
    assert.equal(cycle1?.metadata?.assignedAgentId, undefined, 'an unreachable target is unpinned for role-pull')
    assert.equal(cycle1?.metadata?.backlogDecision, undefined, 'a single unreachable cycle does not hold the task yet')
    assert.equal(metadataView(cycle1).assignedNotClaimed?.unreachable, true)
    assert.equal(metadataView(cycle1).assignedNotClaimed?.cycleCount, 1)
    const schedulerRows1 = service.listChannelHistory(`workspace/${wsId}/scheduler`, 30)
    assert.ok(schedulerRows1.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake escalated: "Assigned to unreachable agent"')
    ), 'the first unreachable cycle is escalated, not held')

    // Re-pin the same unreachable agent (simulating a repeat assignment attempt) so a second
    // unreachable cycle can trip the loop breaker.
    const rePinned = { ...(cycle1?.metadata || {}) } as Record<string, any>
    rePinned.assignedAgentId = agent.id
    rePinned.assignedClaim = {
      agentId: agent.id,
      observedAt: new Date(Date.now() - 60_000).toISOString(),
      deadlineAt: new Date(Date.now() - 50_000).toISOString(),
      retries: 0,
      lastActionAt: new Date(Date.now() - 31_000).toISOString(),
      state: 'tracking'
    }
    db.raw().prepare(`UPDATE tasks SET metadata_json = ? WHERE id = ?`).run(JSON.stringify(rePinned), task.id)

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const loopBroken = service['getTaskById'](task.id)
    assert.equal(loopBroken?.metadata?.assignedAgentId, undefined, 'loop breaker clears the assignment pin')
    assert.equal(metadataView(loopBroken).backlogDecision?.outcome, 'held')
    assert.equal(metadataView(loopBroken).dispatchDecision?.reasonCode, 'assigned_not_claimed_retry_exhausted')
    assert.equal(metadataView(loopBroken).assignedNotClaimed?.classification, 'retry_exhausted_loop_breaker')
    assert.equal(metadataView(loopBroken).assignedNotClaimed?.cycleCount, 2)
    assert.ok(
      service.listChannelHistory(`workspace/${wsId}/lead`, 50).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Assigned-but-not-claimed loop breaker') &&
        row.message.includes('held for lead decomposition/reassignment')
      ),
      'a genuinely unreachable target still trips the loop breaker after repeated cycles'
    )
  } finally {
    await db.close()
  }
})

test('reassigning a task past the loop-breaker hold clears the stale hold instead of re-unassigning', async () => {
  const { db, service } = await newService({
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  })
  try {
    const wsId = 'ws-anc-reassign'
    service.upsertWorkspace({ id: wsId, title: 'ANC reassign', paths: ['/tmp/ws-anc-reassign'] })
    const listId = `work::workspace-${wsId}`

    const leadAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-lead-reassign' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: leadAgent.id, actorAgentId: leadAgent.id, trigger: 'manual', leadState: 'locked' })
    const freshAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'], sessionId: 'sess-qa-reassign' })

    const task = service.createTask({
      listId,
      title: 'QA task stuck behind a stale loop-breaker hold',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Simulate the state left behind after the loop breaker previously fired: the task is
    // unassigned and held, exactly as evaluateAssignedNotClaimedForWorkspaceAsync leaves it.
    const heldMetadata = { ...(task.metadata || {}) } as Record<string, any>
    heldMetadata.backlogDecision = {
      at: new Date().toISOString(),
      outcome: 'held',
      taskId: task.id,
      taskTitle: task.title,
      reasonCode: 'assigned_not_claimed_retry_exhausted',
      notes: 'Repeated assigned-not-claimed unreachable-target exhaustion; lead must decompose, reassign, or close this work.'
    }
    heldMetadata.dispatchDecision = {
      at: new Date().toISOString(),
      outcome: 'held',
      taskId: task.id,
      taskTitle: task.title,
      reasonCode: 'assigned_not_claimed_retry_exhausted'
    }
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_qa', metadata_json = ? WHERE id = ?").run(JSON.stringify(heldMetadata), task.id)

    const held = service['getTaskById'](task.id)!
    assert.equal(isLeadLaneCoordinationContainer({ status: held.status, metadata: held.metadata, blockedBy: [] }), false, 'a stale hold on a post-execution stage no longer reads as a lead-lane container (ca5c16e1)')

    // The lead reassigns the task to a fresh agent (mirrors a reviewer/lead picking it back up).
    await service.updateTaskAsync({
      id: task.id,
      metadata: { assignedAgentId: freshAgent.id, assignedDisplayName: freshAgent.displayName || freshAgent.id },
      actorAgentId: leadAgent.id
    })

    const reassigned = service['getTaskById'](task.id)
    assert.equal(reassigned?.metadata?.assignedAgentId, freshAgent.id, 'the fresh reassignment pin survives instead of being silently reverted')
    assert.equal(reassigned?.metadata?.backlogDecision, undefined, 'the stale hold is cleared, not re-stamped')
    assert.equal(reassigned?.metadata?.dispatchDecision, undefined, 'the stale dispatch hold is cleared, not re-stamped')
    assert.equal(
      isLeadLaneCoordinationContainer({ status: reassigned!.status, metadata: reassigned!.metadata, blockedBy: [] }),
      false,
      'the task is no longer treated as a lead-lane coordination container once the hold is cleared'
    )
  } finally {
    await db.close()
  }
})

test('lead-lane summary container is held with decomposition action instead of a lead wake loop', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    panes: [{ id: '%900001', session: 'tns-codorq-lead-lane', family: 'codex', index: 1 }],
    tmuxRunner: recordingPaneRunner(calls, 'codex'),
    wakeAckTimeoutMs: 5,
    wakeAssignedNotClaimedTimeoutMs: 10
  })
  try {
    const wsId = 'ws-lead-lane-summary'
    service.upsertWorkspace({ id: wsId, title: 'Lead lane summary', paths: ['/tmp/ws-lead-lane-summary'] })
    const listId = `work::workspace-${wsId}`
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-lead-lane' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-lane',
      tmuxSessionName: 'tns-codorq-lead-lane',
      primaryWindowIndex: 0,
      primaryPaneId: '%900001'
    })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-lane',
      tmuxSessionName: 'tns-codorq-lead-lane',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const summary = service.createTask({
      listId,
      title: 'Summary container should decompose',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        isSummaryTask: true,
        summaryTask: true,
        requiredRoles: ['lead'],
        assignedAgentId: lead.id,
        acceptanceCriteria: ['Coordinate children'],
        testPlan: ['Lead verifies child work']
      }
    })
    await sleep(20)

    assert.equal(hasPasteTo(calls, 'tns-codorq-lead-lane:0.1'), false, 'summary container must not paste a wake into the lead pane')
    const held = service['getTaskById'](summary.id)
    assert.equal(held?.metadata?.assignedAgentId, undefined)
    assert.equal(metadataView(held).dispatchDecision?.outcome, 'held')
    assert.equal(metadataView(held).dispatchDecision?.reasonCode, 'lead_lane_decomposition_required')
    assert.deepEqual(metadataView(held).leadDecompositionAction?.neededRoles, ['dev'])
    assert.ok(
      service.listChannelHistory(`workspace/${wsId}/lead`, 20).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Lead decomposition needed') &&
        row.message.includes('Summary container should decompose') &&
        row.message.includes('roles dev')
      ),
      'lead channel receives a durable decomposition instruction naming needed roles'
    )
  } finally {
    await db.close()
  }
})

test('completing a task ripples to a blocked dependent and wakes a role-matched agent', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    panes: [{ id: '%900000', session: 'tns-codorq-rip', family: 'claude', index: 0 }],
    tmuxRunner: recordingPaneRunner(calls)
  })
  try {
    const wsId = 'ws-ripple'
    service.upsertWorkspace({ id: wsId, title: 'Ripple', paths: ['/tmp/ws-ripple'] })
    const listId = `work::workspace-${wsId}`

    const qaAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['qa'], sessionId: 'sess-qa' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: qaAgent.id, sessionId: 'sess-qa' })
    const devAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: devAgent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-rip',
      primaryWindowIndex: 0,
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: devAgent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-rip',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })
    await sleep(20)

    const taskA = service.createTask({
      listId,
      title: 'Upstream task A',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const taskB = service.createTask({
      listId,
      title: 'Dependent task B',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    service.addTaskDependency({ taskId: taskB.id, dependsOnTaskId: taskA.id })
    assert.equal((await service.getTaskByIdAsync(taskB.id))?.status, 'blocked', 'dependent starts blocked')

    // Stage A at the QA step so it can transition to done.
    const now = new Date().toISOString()
    db.raw().prepare("UPDATE tasks SET status = 'qa_in_progress', updated_at = ?, metadata_json = ? WHERE id = ?").run(
      now,
      JSON.stringify({
        workspaceId: wsId,
        requiredRoles: ['qa'],
        lastImplementerAgentId: devAgent.id,
        routing: {
          implementationAssignedAgentId: devAgent.id,
          implementationRequiredRoles: ['dev'],
          requiredRoles: ['qa']
        },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'non_git'
      }),
      taskA.id
    )

    const qaPass = await service.addQaResultAsync({ workspaceId: wsId, taskId: taskA.id, agentId: qaAgent.id, outcome: 'pass', executedChecks: ['TP'] })
    const baseline = calls.length
    await service.updateTaskAsync({ id: taskA.id, status: 'done', actorAgentId: qaAgent.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })
    await sleep(40)

    assert.equal((await service.getTaskByIdAsync(taskB.id))?.status, 'ready', 'dependent is promoted to ready once its blocker is done')
    assert.ok(hasPasteTo(calls.slice(baseline), 'tns-codorq-rip:0.0'), 'the newly unblocked dependent wakes the bound dev agent')
  } finally {
    await db.close()
  }
})

test('qa_failed immediately re-engages the re-pinned implementer instead of waiting for an idle tick', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    panes: [{ id: '%900000', session: 'tns-codorq-qaf', family: 'claude', index: 0 }],
    tmuxRunner: recordingPaneRunner(calls)
  })
  try {
    const wsId = 'ws-qafail'
    service.upsertWorkspace({ id: wsId, title: 'QA fail', paths: ['/tmp/ws-qafail'] })
    const listId = `work::workspace-${wsId}`

    const qaAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['qa'], sessionId: 'sess-qa' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: qaAgent.id, sessionId: 'sess-qa' })
    const devAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: devAgent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-qaf',
      primaryWindowIndex: 0,
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: devAgent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-qaf',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })
    await sleep(20)

    const task = service.createTask({
      listId,
      title: 'Failing QA task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Stage the task at the QA step, held by the QA agent, with the dev recorded as implementer.
    const now = new Date().toISOString()
    db.raw().prepare("UPDATE tasks SET status = 'qa_in_progress', updated_at = ?, metadata_json = ? WHERE id = ?").run(
      now,
      JSON.stringify({
        workspaceId: wsId,
        requiredRoles: ['qa'],
        assignedAgentId: qaAgent.id,
        lastImplementerAgentId: devAgent.id,
        routing: {
          assignedAgentId: qaAgent.id,
          implementationAssignedAgentId: devAgent.id,
          implementationRequiredRoles: ['dev'],
          requiredRoles: ['qa']
        },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }),
      task.id
    )

    const baseline = calls.length
    await service.updateTaskAsync({ id: task.id, status: 'qa_failed', actorAgentId: qaAgent.id })
    await sleep(40)

    const failed = await service.getTaskByIdAsync(task.id)
    assert.equal(failed?.status, 'qa_failed', 'task is recorded qa_failed')
    assert.equal((failed?.metadata as any)?.assignedAgentId, devAgent.id, 'qa_failed re-pins the original implementer')
    assert.ok(hasPasteTo(calls.slice(baseline), 'tns-codorq-qaf:0.0'), 'the re-pinned dev is woken immediately on qa_failed')
  } finally {
    await db.close()
  }
})

test('changes_required immediately re-engages the re-pinned implementer instead of waiting for an idle tick', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    panes: [{ id: '%900000', session: 'tns-codorq-cr', family: 'claude', index: 0 }],
    tmuxRunner: recordingPaneRunner(calls)
  })
  try {
    const wsId = 'ws-changes-required'
    service.upsertWorkspace({ id: wsId, title: 'Changes required', paths: ['/tmp/ws-changes-required'] })
    const listId = `work::workspace-${wsId}`

    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'], sessionId: 'sess-reviewer' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewer.id, sessionId: 'sess-reviewer' })
    const devAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: devAgent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-cr',
      primaryWindowIndex: 0,
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: devAgent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-cr',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })
    await sleep(20)

    const task = service.createTask({
      listId,
      title: 'Review rework task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const now = new Date().toISOString()
    db.raw().prepare("UPDATE tasks SET status = 'review_in_progress', updated_at = ?, metadata_json = ? WHERE id = ?").run(
      now,
      JSON.stringify({
        workspaceId: wsId,
        requiredRoles: ['reviewer'],
        assignedAgentId: reviewer.id,
        lastImplementerAgentId: devAgent.id,
        routing: {
          assignedAgentId: reviewer.id,
          implementationAssignedAgentId: devAgent.id,
          implementationRequiredRoles: ['dev'],
          requiredRoles: ['reviewer']
        },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }),
      task.id
    )

    const baseline = calls.length
    await service.updateTaskAsync({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    await sleep(40)

    const rework = await service.getTaskByIdAsync(task.id)
    assert.equal(rework?.status, 'changes_required', 'task is recorded changes_required')
    assert.equal((rework?.metadata as any)?.assignedAgentId, devAgent.id, 'changes_required re-pins the original implementer')
    assert.ok(hasPasteTo(calls.slice(baseline), 'tns-codorq-cr:0.0'), 'the re-pinned dev is woken immediately on changes_required')
  } finally {
    await db.close()
  }
})

test('AC10: an agent holding both a fresh ready task and an in-flight handoff is woken for the handoff first', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    panes: [{ id: '%900000', session: 'tns-codorq-ac10', family: 'claude', index: 0 }],
    tmuxRunner: recordingPaneRunner(calls)
  })
  try {
    const wsId = 'ws-ac10'
    service.upsertWorkspace({ id: wsId, title: 'AC10', paths: ['/tmp/ws-ac10'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev', 'reviewer'], sessionId: 'sess-ac10' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-ac10',
      tmuxSessionName: 'tns-codorq-ac10',
      primaryWindowIndex: 0,
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-ac10',
      tmuxSessionName: 'tns-codorq-ac10',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })
    await sleep(20)

    // Both tasks are seeded directly so neither carries a recent assigned-claim suppression;
    // the only thing that decides which one wins selection is the handoff-first ordering.
    const fresh = service.createTask({
      listId,
      title: 'Fresh ready dev task',
      status: 'draft',
      priority: 2,
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const handoff = service.createTask({
      listId,
      title: 'In-flight review handoff',
      status: 'draft',
      priority: 2,
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const now = new Date().toISOString()
    db.raw().prepare("UPDATE tasks SET status = 'ready', updated_at = ?, metadata_json = ? WHERE id = ?").run(
      now,
      JSON.stringify({ workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }),
      fresh.id
    )
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_review', updated_at = ?, metadata_json = ? WHERE id = ?").run(
      now,
      JSON.stringify({ workspaceId: wsId, requiredRoles: ['reviewer'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }),
      handoff.id
    )

    calls.length = 0
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    await sleep(20)

    assert.ok(hasPasteTo(calls, 'tns-codorq-ac10:0.0'), 'the agent is woken')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 30)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' && row.message.includes('Scheduler wake sent: "In-flight review handoff"')
    ), 'the in-flight handoff is the task the agent is woken for')
    assert.ok(!schedulerRows.some((row) =>
      typeof row.message === 'string' && row.message.includes('Scheduler wake sent: "Fresh ready dev task"')
    ), 'the equal-priority fresh backlog task does not win selection over the handoff')
  } finally {
    await db.close()
  }
})

test('schedulerDisabled suppresses wake side effects but workspace_my_work still computes dispatch', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    panes: [{ id: '%900000', session: 'tns-codorq-dis', family: 'claude', index: 0 }],
    tmuxRunner: recordingPaneRunner(calls),
    schedulerDisabled: true,
    wakeAckTimeoutMs: 5,
    wakeAssignedNotClaimedTimeoutMs: 10
  })
  try {
    const wsId = 'ws-disabled'
    service.upsertWorkspace({ id: wsId, title: 'Disabled', paths: ['/tmp/ws-disabled'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dis' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dis',
      tmuxSessionName: 'tns-codorq-dis',
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dis',
      tmuxSessionName: 'tns-codorq-dis',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0,
      tmuxPaneId: '%900000'
    })
    await sleep(20)

    service.createTask({
      listId,
      title: 'Disabled scheduler task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await sleep(20)
    calls.length = 0
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    await (service as any).runIdleWakeTick()

    assert.equal(calls.length, 0, 'no tmux wake side effects when scheduler is disabled')

    const work = await service.workspaceMyWork(wsId, agent.id)
    assert.notEqual((work as any).ok, false, 'workspace_my_work still resolves with scheduler disabled')
    const assignedIds = ((work as any).assignedToMe ?? []).map((t: any) => t.id)
    assert.ok(assignedIds.length >= 1, 'pure dispatch computation still surfaces assigned work')
  } finally {
    await db.close()
  }
})

async function seedExpireToWakeWorkspace(service: MemoryService, db: Awaited<ReturnType<typeof createTestMemoryDb>>, wsId: string) {
  service.upsertWorkspace({ id: wsId, title: 'Expire wake', paths: [`/tmp/${wsId}`] })
  const listId = `work::workspace-${wsId}`

  const liveAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-live' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: liveAgent.id,
    sessionId: 'sess-live',
    tmuxSessionName: 'tns-codorq-exp',
    primaryWindowIndex: 0,
    primaryPaneId: '%900000'
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: liveAgent.id,
    sessionId: 'sess-live',
    tmuxSessionName: 'tns-codorq-exp',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 0,
    tmuxPaneId: '%900000'
  })

  // The stale agent owns the work but has no terminal binding, so task creation only wakes its
  // (missing) pane — the live agent's binding dedupe slot stays clean for the post-expiry idle wake.
  const staleAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-stale' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: staleAgent.id, sessionId: 'sess-stale' })

  service.createTask({
    listId,
    title: 'Recovered ready work',
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: staleAgent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  await sleep(20)

  // Backdate the stale agent's session and mark its pid dead so expireStaleAgents expires exactly that agent.
  const staleSince = new Date(Date.now() - 35 * 60 * 1000).toISOString()
  db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(staleSince, 'sess-stale')

  return { liveAgent, staleAgent }
}

test('expiring a stale agent wakes an eligible idle agent for recovered ready work', async () => {
  const calls: string[][] = []
  let wakePasted = false
  const { db, service } = await newService({
    panes: [{ id: '%900000', session: 'tns-codorq-exp', family: 'codex', index: 0 }],
    // Same pane model as the rest of the suite, with this test's codex pane-command answer
    // layered on top: without the insertion evidence the wake aborts unverified and is recorded
    // as a failure, so the scheduler row this test asserts on never says "sent".
    tmuxRunner: (() => {
      const base = recordingPaneRunner(calls, 'codex')
      return (args: ReadonlyArray<string>) => {
        if (args[0] === 'paste-buffer') wakePasted = true
        if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
          calls.push([...args])
          return { status: 0, stdout: 'codex\n', stderr: '' }
        }
        const result = base(args)
        if (args[0] === 'capture-pane' && !wakePasted && !result.stdout.trim()) {
          return { ...result, stdout: '› \n' }
        }
        return result
      }
    })()
  })
  try {
    const wsId = 'ws-expire-wake'
    await seedExpireToWakeWorkspace(service, db, wsId)

    calls.length = 0
    const expired = await service.expireStaleAgents(wsId)
    await sleep(40)

    assert.ok(expired >= 1, 'the stale agent should be expired')
    assert.ok(hasPasteTo(calls, 'tns-codorq-exp:0.0'), 'expiring a stale agent should wake the eligible idle agent for recovered ready work')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake sent: "Recovered ready work"') &&
      row.message.includes('reason idle_tick')
    ), 'the expire-triggered wake should record idle_tick evidence')
  } finally {
    await db.close()
  }
})

test('schedulerDisabled suppresses the expire-triggered idle wake', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    panes: [{ id: '%900000', session: 'tns-codorq-exp', family: 'codex', index: 0 }],
    tmuxRunner: recordingPaneRunner(calls, 'codex'),
    schedulerDisabled: true
  })
  try {
    const wsId = 'ws-expire-disabled'
    await seedExpireToWakeWorkspace(service, db, wsId)

    calls.length = 0
    const expired = await service.expireStaleAgents(wsId)
    await sleep(40)

    assert.ok(expired >= 1, 'the stale agent is still expired when the scheduler is disabled')
    assert.equal(calls.length, 0, 'no tmux wake side effects from the expire trigger when the scheduler is disabled')
  } finally {
    await db.close()
  }
})
