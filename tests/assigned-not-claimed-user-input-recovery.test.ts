process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { claudeComposerCapture, createPaneCaptureStub } from './support/pane-capture-stub.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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

async function newService(getCapture: () => string) {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  // The agent runs Claude Code: an operator draft sits in its composer; once cleared, the pane
  // behaves like a live Claude composer that shows the pasted wake and then a started turn.
  const pane = createPaneCaptureStub({ claudeTargets: true })
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    const draft = getCapture().replace(/^>\s?/, '')
    if (args[0] === 'capture-pane' && draft) return { status: 0, stdout: claudeComposerCapture([`❯ ${draft}`]), stderr: '' }
    const emulated = pane(args)
    if (emulated) return emulated
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: 'claude\n', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    wakeAssignedNotClaimedTimeoutMs: 5,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, runner(args))
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function registerBoundAgent(
  service: MemoryService,
  wsId: string,
  session: string,
  tmux: { name: string; win: number; pane: number }
) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: session })
  providers.get(service)?.declare({ id: namespacedPaneId(tmux.pane), session: tmux.name, window: tmux.win, index: tmux.pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    primaryWindowIndex: tmux.win,
    primaryPaneId: namespacedPaneId(tmux.pane)
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    tmuxWindowIndex: tmux.win,
    tmuxPaneIndex: tmux.pane
  })
  return agent
}

// Regression / investigation for finding da853f89: a wake refused with user_input_present was
// reported to record "assignedNotClaimed action=wake_retry" repeatedly over four cycles while
// workspace_idle_report kept showing wakeDelivery.attempted=0/sent=0 -- the agent only received
// its assignment after the operator manually typed c. This proves the assigned-not-claimed
// sweep's own retry/redrive mechanism DOES re-evaluate live pane input and DOES deliver once it
// clears, given the sweep is actually invoked on a later tick past its cooldown.
test('assigned-not-claimed sweep retries past a user_input_present refusal and delivers once the pane clears', async () => {
  let capture = '> draft a reply to the operator'
  const { db, service, calls } = await newService(() => capture)
  try {
    const wsId = 'ws-anc-user-input'
    service.upsertWorkspace({ id: wsId, title: 'Assigned not claimed user input recovery', paths: [`/tmp/${wsId}`] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-anc', { name: 'tns-codorq-anc', win: 0, pane: 3 })
    const past = new Date(Date.now() - 10_000).toISOString()
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Assigned task behind a stuck pane',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        assignedClaim: {
          agentId: dev.id,
          observedAt: past,
          deadlineAt: past,
          retries: 0,
          lastActionAt: null,
          state: 'tracking'
        }
      }
    })
    calls.length = 0

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no delivery while operator input blocks the pane')
    const afterFirstPass = await service.getTaskByIdAsync(task.id)
    const firstNotClaimed = afterFirstPass?.metadata?.assignedNotClaimed as any
    assert.equal(firstNotClaimed?.action, 'wake_retry')
    assert.equal((afterFirstPass?.metadata?.assignedClaim as any)?.retries, 1)

    // Age the claim's lastActionAt past the cooldown floor (30s) so the next sweep pass is
    // eligible to act again, without waiting on a real clock.
    const backdated = new Date(Date.now() - 40_000).toISOString()
    db.raw().prepare(`
      UPDATE tasks SET metadata_json = json_set(metadata_json, '$.assignedClaim.lastActionAt', ?) WHERE id = ?
    `).run(backdated, task.id)

    capture = '> '
    calls.length = 0

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'the sweep must actually deliver once the pane input clears, not just re-record a marker')
  } finally {
    await db.close()
  }
})

// Deterministic reproduction of the live incident's exact shape (finding da853f89): four
// consecutive sweep cycles with the operator's input still blocking the pane, then delivery once
// it finally clears -- proving the mechanism converges across a realistic number of cycles, not
// just a single retry-then-clear happy path, and that durable evidence (workspace_idle_report's
// wakeDelivery counters) accumulates honestly across all of them rather than staying at 0.
test('four consecutive user_input_present cycles all record real attempts, and the fifth delivers once input clears', async () => {
  let capture = '> draft a reply to the operator'
  const { db, service, calls } = await newService(() => capture)
  try {
    const wsId = 'ws-anc-four-cycles'
    service.upsertWorkspace({ id: wsId, title: 'Assigned not claimed four cycles', paths: [`/tmp/${wsId}`] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-anc4', { name: 'tns-codorq-anc4', win: 0, pane: 5 })
    const past = new Date(Date.now() - 10_000).toISOString()
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'OpenCode adapter task behind a stuck pane',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        assignedClaim: {
          agentId: dev.id,
          observedAt: past,
          deadlineAt: past,
          retries: 0,
          lastActionAt: null,
          state: 'tracking'
        }
      }
    })

    const actionsSeen: string[] = []
    for (let cycle = 1; cycle <= 4; cycle++) {
      calls.length = 0
      await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
      assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, `cycle ${cycle} must not deliver while input blocks the pane`)

      const afterCycle = await service.getTaskByIdAsync(task.id)
      const notClaimed = afterCycle?.metadata?.assignedNotClaimed as any
      actionsSeen.push(notClaimed?.action)
      assert.ok(
        notClaimed?.action === 'wake_retry' || notClaimed?.action === 'redrive_wake',
        `cycle ${cycle} must record a real attempt (wake_retry or redrive_wake), got ${notClaimed?.action}`
      )

      // Advance past whichever gate (cooldown or the redrive's own reset deadline) applies, so
      // the next cycle is eligible without waiting on a real clock.
      const backdated = new Date(Date.now() - 40_000).toISOString()
      db.raw().prepare(`
        UPDATE tasks SET metadata_json = json_set(
          json_set(metadata_json, '$.assignedClaim.lastActionAt', ?),
          '$.assignedClaim.deadlineAt', ?
        ) WHERE id = ?
      `).run(backdated, backdated, task.id)
    }

    // Real attempts happened on all 4 cycles above -- durable scheduler-channel evidence must
    // reflect that, not read back as zero the way workspace_idle_report was reported doing live.
    const midReport = await service.workspaceIdleReport(wsId)
    assert.ok(
      (midReport.wakeDelivery?.attempted ?? 0) >= 4,
      `wakeDelivery.attempted must reflect the 4 real attempts, got ${midReport.wakeDelivery?.attempted}`
    )
    assert.ok(
      (midReport.wakeDelivery?.skipped ?? 0) >= 4,
      `wakeDelivery.skipped must reflect the 4 refused attempts, got ${midReport.wakeDelivery?.skipped}`
    )

    capture = '> '
    calls.length = 0
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'the fifth cycle must deliver once the pane input clears')
  } finally {
    await db.close()
  }
})

// Root cause for the live observation in finding da853f89 ("workspace_idle_report still reported
// wakeDelivery.attempted=0/sent=0" despite genuine repeated attempts): the summary is built from
// only the most recent N scheduler-channel rows across the WHOLE workspace. In a busy multi-agent
// fleet, unrelated wake activity for other tasks/agents can evict a specific task's own real
// attempts out of that window entirely, making the aggregate read as zero even though the
// attempts genuinely happened and are durably recorded on the task itself.
test('unrelated scheduler wake activity can evict a task\'s real attempts from the wakeDelivery window, which truncated must flag', async () => {
  let capture = '> draft a reply to the operator'
  const { db, service } = await newService(() => capture)
  try {
    const wsId = 'ws-anc-noisy-fleet'
    service.upsertWorkspace({ id: wsId, title: 'Assigned not claimed noisy fleet', paths: [`/tmp/${wsId}`] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-noisy', { name: 'tns-codorq-noisy', win: 0, pane: 7 })
    const past = new Date(Date.now() - 10_000).toISOString()
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Real task behind a stuck pane',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        assignedClaim: {
          agentId: dev.id,
          observedAt: past,
          deadlineAt: past,
          retries: 0,
          lastActionAt: null,
          state: 'tracking'
        }
      }
    })

    // The real, genuine attempt.
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    const beforeNoise = await service.workspaceIdleReport(wsId)
    assert.ok((beforeNoise.wakeDelivery?.attempted ?? 0) >= 1, 'the real attempt must be visible before any noise')
    assert.equal(beforeNoise.wakeDelivery?.truncated, false, 'a small, quiet workspace must not report truncation')

    // A busy multi-agent fleet: flood the same channel with unrelated wake activity for other
    // tasks/agents, comfortably exceeding the summary's window.
    for (let i = 0; i < 400; i++) {
      await (service as any).recordSchedulerWakeAsync({
        workspaceId: wsId,
        kind: 'sent',
        title: `Unrelated fleet task ${i}`,
        agent: dev,
        reason: 'unrelated_fleet_activity',
        taskId: `noise-${i}`
      })
    }

    const afterNoise = await service.workspaceIdleReport(wsId)
    assert.equal(afterNoise.wakeDelivery?.truncated, true, 'a window at capacity must flag truncation rather than imply exhaustive coverage')
    assert.ok(
      !(afterNoise.wakeDelivery?.recent ?? []).some((entry) => entry.taskId === task.id),
      'the real task\'s own attempt is evicted from the recent sample by unrelated fleet noise -- this is exactly why the aggregate cannot be trusted as "zero attempts happened" for a specific task'
    )

    // The durable per-task evidence must still be intact regardless of channel-window eviction --
    // this is the authoritative source a caller must consult instead of the global aggregate.
    const stillOnTask = await service.getTaskByIdAsync(task.id)
    assert.equal((stillOnTask?.metadata?.assignedNotClaimed as any)?.action, 'wake_retry')
  } finally {
    await db.close()
  }
})
