process.env.NODE_ENV = 'test'
import test, { after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import * as contextLifecycle from '../src/core/context-lifecycle.js'
import { evaluateAndInjectContextPolicyAsync, type ContextPolicyDeps } from '../src/core/context-policy.js'
import type { StoredContextUsage } from '../src/core/context-measurement.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { claudeComposerCapture, createPaneCaptureStub } from './support/pane-capture-stub.js'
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

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

let fixtureRoot: string | undefined
const services: MemoryService[] = []
after(async () => {
  for (const service of services) await service.close()
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true })
})

async function createLeadFixture(ctx: TestContext, wsId: string, startMs: number) {
  ctx.mock.timers.enable({ apis: ['Date'], now: startMs })
  fixtureRoot ??= mkdtempSync(join(tmpdir(), 'codorq-lead-context-blocker-'))
  const dataDir = mkdtempSync(join(fixtureRoot, `${wsId}-`))
  const calls: string[][] = []
  const pane = { busy: false, input: false }
  const db = await createTestMemoryDb()
  const capturePane = createPaneCaptureStub({ claudeTargets: (t) => t.includes('ctx-lead') || t === '%930001' })
  const provider = providerProcessFixture([
    { id: '%930001', session: 'tns-codorq-ctx-lead', family: 'claude', index: 1 }
  ])
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    dataDir,
    wakeLeadDebounceMs: 0,
    wakeAckTimeoutMs: 1,
    wakeInputRecheckDelayMs: 1,
    wakeLeadFloorMs: 120_000,
    wakeLeadCooldownMs: 120_000,
    workConservationGraceMs: 3_600_000,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      calls.push([...args])
      const target = args[args.indexOf('-t') + 1] || ''
      if (args[0] === 'capture-pane' && pane.busy) {
        return { status: 0, stdout: claudeComposerCapture(['❯ '], ['✳ Thinking…']), stderr: '' }
      }
      if (args[0] === 'capture-pane' && pane.input) {
        return { status: 0, stdout: claudeComposerCapture(['❯ operator draft']), stderr: '' }
      }
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      if (args[0] === 'display-message' && args.includes('#{pane_id}')) {
        return { status: 0, stdout: '%930001\n', stderr: '' }
      }
      if (args[0] === 'display-message' && args.includes('#{pane_width}')) {
        return { status: 0, stdout: '200\n', stderr: '' }
      }
      if (args[0] === 'list-panes') {
        return {
          status: 0,
          stdout: '%930001\ttns-codorq-ctx-lead\t0\t1\tlead pane\t/tmp/ws-ctx\tclaude\n',
          stderr: ''
        }
      }
      const normalizedArgs = args.map((arg) => (arg === 'tns-codorq-ctx-lead:0.1' ? '%930001' : arg))
      return capturePane(normalizedArgs) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  services.push(service)
  provider.bindStartup(service)
  service.upsertWorkspace({
    id: wsId,
    title: wsId,
    paths: [`/tmp/${wsId}`],
    metadata: {
      routineLeadWakeEnabled: true,
      leadWakeIntervalSec: 120,
      contextPolicy: { mode: 'automatic', leadSoftPct: 75, hardPct: 95 }
    }
  })
  const lead = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['lead'],
    sessionId: 'sess-lead',
    model: 'claude-sonnet-4-6'
  })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: lead.id,
    sessionId: 'sess-lead',
    tmuxSessionName: 'tns-codorq-ctx-lead',
    primaryWindowIndex: 0,
    primaryPaneId: '%930001'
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
    sessionId: 'sess-lead',
    tmuxSessionName: 'tns-codorq-ctx-lead',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })
  const binding = (await service.getTerminalBinding(lead.id, wsId))!
  const stalePast = new Date(startMs - 5_000).toISOString()
  db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?').run(stalePast, stalePast, lead.id)
  db.raw().prepare("UPDATE terminal_bindings SET status = 'live', last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?").run(stalePast, stalePast, lead.id)
  ;(service as any).invalidateCaches(wsId)

  const listId = `work::workspace-${wsId}`
  await service.upsertTaskList({ id: listId, title: listId })
  const createdIso = new Date(startMs).toISOString()
  const sib1 = { id: `${wsId}-sib-1`, title: 'Sibling review 1' }
  const sib2 = { id: `${wsId}-sib-2`, title: 'Sibling review 2' }
  for (const sib of [sib1, sib2]) {
    db.raw().prepare(
      "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'ready_for_qa', 0, ?, ?, ?)"
    ).run(
      sib.id,
      listId,
      sib.title,
      JSON.stringify({ workspaceId: wsId, acceptanceCriteria: ['AC'], testPlan: ['Test'], requiredRoles: ['qa'] }),
      createdIso,
      createdIso
    )
  }
  ;(service as any).invalidateCaches(wsId)
  const enters = () => calls.filter((c) => c[0] === 'send-keys' && (c.includes('Enter') || c.includes('C-m'))).length
  const pastes = () => calls.filter((c) => c[0] === 'paste-buffer').length
  const s = service as any
  // Keep detectLeadActionStallAsync focused on these synthetic handoffs cleanly.
  s.getDispatchableAgentsAsync = async () => ({ dispatchable: [], diagnostics: [] })
  const heartbeat = async () => { await service.heartbeatRuntimeSessionAsync({ agentId: lead.id, sessionId: 'sess-lead' }) }
  const period = async () => {
    await s.runLeadSupervisionPeriodAsync(wsId)
    await tick()
    while (s.activeLeadWakeFlushes > 0) await tick(5)
  }
  // Anchor the durable supervision schedule at t=0 so subsequent timer ticks become due periods.
  await period()
  calls.length = 0
  const cleanup = async () => { await service.close(); await db.close() }
  return { db, service, s, wsId, lead, binding, sib1, sib2, pane, calls, enters, pastes, heartbeat, period, cleanup }
}

test('undelivered deliverable directive recovers cleanly via safe injection, preserves checkpoint priority, then delivers coalesced sibling handoffs after ACK', async (ctx) => {
  const start = 1_801_000_000_000
  const f = await createLeadFixture(ctx, 'ws-ctx-deliver-then-ack', start)
  try {
    const diagnostics: Array<{ event: string; data: Record<string, unknown> }> = []
    f.s.logSchedulerDiagnostic = (_lvl: string, event: string, data: Record<string, unknown>) => diagnostics.push({ event, data })

    // 1. Both siblings finish while lead pane is busy -> attention_only / coalesced slot retains BOTH handoff intents.
    f.pane.busy = true
    await f.s.flushLeadWakeAsync(f.wsId, ['Sibling review 1 reached ready_for_qa'], f.sib1.id, `${f.sib1.id}:ready_for_qa`)
    await tick()
    await f.s.flushLeadWakeAsync(f.wsId, ['Sibling review 2 reached ready_for_qa'], f.sib2.id, `${f.sib2.id}:ready_for_qa`)
    await tick()
    const key = `${f.wsId}::${f.lead.id}`
    const refusalAfterBusy = f.s.leadWakeRefusals.get(key)
    assert.equal(refusalAfterBusy?.reason, 'lead_attention_pending', 'coalesced attention preserves lead_attention_pending state')
    assert.equal(refusalAfterBusy?.reasons?.some((r: string) => r.includes('Sibling review 1')), true)
    assert.equal(refusalAfterBusy?.reasons?.some((r: string) => r.includes('Sibling review 2')), true)
    assert.equal(f.enters(), 0, 'busy pane must never receive pasted input')

    // 2. Undelivered context directive exists for the lead (previously deferred while busy).
    const store = { adapter: f.db.getAdapter() }
    const cycle = await contextLifecycle.createCycle(store, {
      workspaceId: f.wsId,
      agentId: f.lead.id,
      sessionId: 'sess-lead',
      bindingId: f.binding.id,
      tmuxPaneId: '%930001',
      family: 'claude',
      action: 'compact',
      mode: 'automatic',
      threshold: 75,
      pct: 84
    })
    await contextLifecycle.recordCycleOutcome(store, cycle.id, 'deferred:target_busy_agent_work_visible')

    // 3. Pane turns idle and keeps live presence; forced supervision period becomes due and fires.
    f.pane.busy = false
    ctx.mock.timers.tick(240_000)
    await f.heartbeat()
    await f.period()

    // Safe recovery delivers the compact directive ONCE; handoff still waits behind legitimate checkpoint priority.
    const afterSafeDeliver = await contextLifecycle.getCycle(store, cycle.id)
    assert.ok(afterSafeDeliver?.deliveredAt, 'undelivered context directive is safely delivered when pane is clean')
    assert.equal(afterSafeDeliver?.status, 'pending')
    const entersAfterDirective = f.enters()
    assert.equal(entersAfterDirective, 1, 'only the context directive was submitted')

    const refusalBehindCheckpoint = f.s.leadWakeRefusals.get(key)
    assert.equal(refusalBehindCheckpoint?.reason, 'pending_context_directive_takes_precedence')
    assert.equal(refusalBehindCheckpoint?.reasons?.some((r: string) => r.includes('Sibling review 1')), true, 'retained handoff survives forced supervision attempt')
    assert.equal(refusalBehindCheckpoint?.reasons?.some((r: string) => r.includes('Sibling review 2')), true)
    assert.equal(f.s.leadWakeLastDecision.get(key)?.outcome, 'delivery_failed', 'refused handoff is never counted as delivered')
    assert.match(f.s.leadWakeLastDecision.get(key)?.reason || '', /awaiting checkpoint acknowledgement/)

    const supervisionDecisions = diagnostics.filter(d => d.event === 'lead-supervision-delivery-decision')
    assert.equal(supervisionDecisions.length, 1)
    assert.equal(supervisionDecisions[0].data.blockingCause, 'awaiting_checkpoint_acknowledgement')
    assert.equal(supervisionDecisions[0].data.disposition, 'blocked_awaiting_checkpoint')

    // 4. Lead captures checkpoint + acknowledges exact cycle -> context gate clears and retained sibling handoff resumes immediately.
    await f.service.captureCheckpoint({
      workspaceId: f.wsId,
      actorAgentId: f.lead.id,
      trigger: 'pre_compact',
      status: 'in_progress',
      nextSteps: ['Process pending sibling reviews'],
      touchedFiles: []
    })
    const latestCp = await f.service.getLatestAgentCheckpoint({ workspaceId: f.wsId, agentId: f.lead.id })
    const ack = await f.service.acknowledgeContextLifecycleCycleAsync({
      workspaceId: f.wsId,
      cycleId: cycle.id,
      agentId: f.lead.id,
      runtimeSessionId: 'sess-lead',
      action: 'compact',
      checkpointRecordId: latestCp?.recordId
    })
    assert.equal(ack.ok, true)
    await tick(60)
    while (f.s.activeLeadWakeFlushes > 0) await tick(5)

    assert.equal(f.enters(), 2, 'retained sibling handoff delivers immediately once checkpoint clears the pending gate')
    assert.equal(f.s.leadWakeLastDecision.get(key)?.outcome, 'injected')
    assert.match(f.s.leadWakeLastDecision.get(key)?.reason || '', /verified delivery after context gate cleared/)
    assert.equal(f.s.leadPendingMilestones.has(f.wsId), false, 'milestone cleared only after verified delivery')
  } finally {
    await f.cleanup()
  }
})

test('undelivered context directive blocked by operator input bounds forced & routine retries, sends zero Enter, records blocking cause, and resumes when cleared', async (ctx) => {
  const start = 1_802_000_000_000
  const f = await createLeadFixture(ctx, 'ws-ctx-bounded-input', start)
  try {
    const diagnostics: Array<{ event: string; data: Record<string, unknown> }> = []
    f.s.logSchedulerDiagnostic = (_lvl: string, event: string, data: Record<string, unknown>) => diagnostics.push({ event, data })

    const store = { adapter: f.db.getAdapter() }
    const cycle = await contextLifecycle.createCycle(store, {
      workspaceId: f.wsId,
      agentId: f.lead.id,
      sessionId: 'sess-lead',
      bindingId: f.binding.id,
      tmuxPaneId: '%930001',
      family: 'claude',
      action: 'compact',
      mode: 'automatic',
      threshold: 75,
      pct: 83
    })

    // Seed sibling handoff + active operator draft in lead composer.
    f.pane.input = true
    await f.s.flushLeadWakeAsync(f.wsId, ['Sibling review 1 ready_for_qa'], f.sib1.id, `${f.sib1.id}:ready_for_qa`)
    await tick()
    assert.equal(f.enters(), 0, 'operator input prevents any paste or Enter')
    assert.equal(f.pastes(), 0)

    // Advance into forced supervision and fire 6 consecutive ticks inside cooldown.
    ctx.mock.timers.tick(240_000)
    await f.heartbeat()
    await f.period()
    for (let i = 0; i < 5; i++) {
      ctx.mock.timers.tick(10_000)
      await f.period()
    }

    assert.equal(f.enters(), 0, 'no Enter ever sent while operator input present')
    assert.equal(f.pastes(), 0)
    const key = `${f.wsId}::${f.lead.id}`
    const blockerState = f.s.leadContextBlockerState.get(key)
    assert.equal(blockerState?.disposed, true, 'blocker enters bounded disposition instead of failing endlessly')
    assert.equal(blockerState?.attempts, 3, 'retries are strictly bounded to 3 attempts instead of 7+')
    assert.equal(blockerState?.cause, 'deferred:before_write:user_input_present')

    const blockedSupervision = diagnostics.filter(d => d.event === 'lead-supervision-delivery-decision')
    assert.equal(blockedSupervision.length, 2, 'subsequent 10s forced ticks do not storm once disposed inside cooldown')
    assert.equal(blockedSupervision[1].data.disposition, 'blocked_actionable_failure')
    assert.equal(blockedSupervision[1].data.blockingCause, 'deferred:before_write:user_input_present')

    const humanAlerts = f.service.listChannelHistory(`workspace/${f.wsId}/human`, 50)
      .filter(m => (m.metadata as any)?.kind === 'lead_wake_blocked_by_context_directive')
    assert.ok(humanAlerts.length >= 1 && humanAlerts.length <= 2, 'actionable operator alert surfaced without per-tick spam')
    assert.equal((humanAlerts.at(-1)?.metadata as any)?.blockingCycleId, cycle.id)
    assert.equal((humanAlerts.at(-1)?.metadata as any)?.blockingCause, 'deferred:before_write:user_input_present')

    const supRow = f.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(f.wsId) as any
    assert.notEqual(supRow.pending_period_at, null, 'forced supervision intent stays durable across blocked disposition')

    // Operator clears draft and retires the cycle -> retained handoff delivers at once and clears supervision intent.
    f.pane.input = false
    await f.service.resolveContextLifecycleCycleAsync({
      workspaceId: f.wsId,
      cycleId: cycle.id,
      resolution: 'retire',
      route: 'operator'
    })
    await tick(60)
    while (f.s.activeLeadWakeFlushes > 0) await tick(5)

    assert.equal(f.enters(), 1, 'retained handoff delivers once the gate clears')
    assert.equal(f.s.leadWakeLastDecision.get(key)?.outcome, 'injected')
    const afterDelivered = f.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(f.wsId) as any
    assert.equal(afterDelivered.pending_period_at, null, 'supervision intent cleared only after verified delivery')
  } finally {
    await f.cleanup()
  }
})

test('uncertain pending directive keeps operator-wait safety (0 re-pastes, immediate disposition) and recovers cleanly on operator resolution', async (ctx) => {
  const start = 1_803_000_000_000
  const f = await createLeadFixture(ctx, 'ws-ctx-uncertain-wait', start)
  try {
    const diagnostics: Array<{ event: string; data: Record<string, unknown> }> = []
    f.s.logSchedulerDiagnostic = (_lvl: string, event: string, data: Record<string, unknown>) => diagnostics.push({ event, data })

    const store = { adapter: f.db.getAdapter() }
    const cycle = await contextLifecycle.createCycle(store, {
      workspaceId: f.wsId,
      agentId: f.lead.id,
      sessionId: 'sess-lead',
      bindingId: f.binding.id,
      tmuxPaneId: '%930001',
      family: 'claude',
      action: 'compact',
      mode: 'automatic',
      threshold: 75,
      pct: 86
    })
    f.db.raw().prepare("UPDATE context_lifecycle_cycles SET instruction_claim = 'claim-1', last_outcome = 'deferred:prompt_insertion_unverified' WHERE id = ?").run(cycle.id)

    await f.s.flushLeadWakeAsync(f.wsId, ['Sibling review 1 ready_for_qa'], f.sib1.id, `${f.sib1.id}:ready_for_qa`)
    await tick()

    // Trigger multiple forced supervision periods.
    ctx.mock.timers.tick(240_000)
    await f.heartbeat()
    await f.period()
    ctx.mock.timers.tick(120_000)
    await f.heartbeat()
    await f.period()

    assert.equal(f.pastes(), 0, 'uncertain cycle must NEVER re-paste automatically')
    assert.equal(f.enters(), 0, 'uncertain cycle must NEVER send Enter')

    const key = `${f.wsId}::${f.lead.id}`
    const blockerState = f.s.leadContextBlockerState.get(key)
    assert.equal(blockerState?.uncertain, true)
    assert.equal(blockerState?.disposed, true)
    assert.equal(blockerState?.attempts, 1, 'uncertain delivery disposes immediately on Attempt 1 without forced storm')

    const humanAlerts = f.service.listChannelHistory(`workspace/${f.wsId}/human`, 50)
      .filter(m => (m.metadata as any)?.kind === 'lead_wake_blocked_by_context_directive')
    assert.equal(humanAlerts.length, 1)
    assert.equal((humanAlerts[0].metadata as any)?.blockingKind, 'uncertain_delivery')
    assert.equal((humanAlerts[0].metadata as any)?.blockingCause, 'deferred:prompt_insertion_unverified')

    // Retire via operator -> immediate resumption and verified delivery.
    await f.service.resolveContextLifecycleCycleAsync({
      workspaceId: f.wsId,
      cycleId: cycle.id,
      resolution: 'retire',
      route: 'operator'
    })
    await tick(60)

    assert.equal(f.enters(), 1)
    assert.equal(f.s.leadWakeLastDecision.get(key)?.outcome, 'injected')
  } finally {
    await f.cleanup()
  }
})

test('lead handoff recovery ignores an uncalibrated high sample and keeps even a calibrated hard request behind idle and input checks', async (ctx) => {
  const start = 1_803_000_000_000
  const f = await createLeadFixture(ctx, 'ws-ctx-safe-hard-recovery', start)
  try {
    const store = { adapter: f.db.getAdapter() }
    const cycle = await contextLifecycle.createCycle(store, {
      workspaceId: f.wsId, agentId: f.lead.id, sessionId: 'sess-lead', bindingId: f.binding.id,
      tmuxPaneId: '%930001', family: 'claude', action: 'compact', mode: 'automatic', threshold: 75, pct: 83
    })
    const workspace = (await f.service.getWorkspaceByIdAsync(f.wsId))!
    const recorded: Array<{ pct: number; action: string }> = []
    const originalDeps: (...args: unknown[]) => ContextPolicyDeps = f.s.contextPolicyDeps.bind(f.s)
    f.s.contextPolicyDeps = (...args: unknown[]) => {
      const deps = originalDeps(...args)
      deps.recordCompactDirectiveEventAsync = async ({ pct, action }) => { recorded.push({ pct, action }) }
      return deps
    }

    ctx.mock.timers.tick(1_000)
    const now = new Date(Date.now()).toISOString()
    const samples = [
      { busy: true, input: false, source: 'status-line', calibrated: false },
      { busy: true, input: false, source: 'claude-transcript', calibrated: true },
      { busy: false, input: true, source: 'claude-transcript', calibrated: true }
    ] as const

    for (const { busy, input, source, calibrated } of samples) {
      f.pane.busy = busy
      f.pane.input = input
      const before = (await contextLifecycle.getCycle(store, cycle.id))!
      const contextUsage = { pct: 98, usedTokens: 196_000, windowTokens: 200_000, source, calibrated,
        measuredAt: now, sourceEventAt: now }
      const result = await f.s.deliverPendingContextDirectiveOnLeadWakeAsync(
        workspace, f.lead, { ...f.binding, tmuxPaneId: '%930001', contextUsage }, '%930001', before
      )
      assert.equal(result.attempted, true)
      assert.equal(result.delivered, false)
      const after = (await contextLifecycle.getCycle(store, cycle.id))!
      assert.match(after.lastOutcome ?? '', /^deferred:before_write:/)
      assert.equal(after.instructionReserved, undefined)
    }
    assert.equal(f.pastes(), 0)
    assert.equal(f.enters(), 0)
    assert.deepEqual(recorded, [
      { pct: 83, action: 'soft' }, { pct: 98, action: 'hard' }, { pct: 98, action: 'hard' }
    ])
  } finally {
    await f.cleanup()
  }
})

test('usage retirement loses to an instruction claim, delivery or intervening outcome', async (ctx) => {
  const f = await createLeadFixture(ctx, 'ws-ctx-retirement-race', 1_803_500_000_000)
  try {
    const store = { adapter: f.db.getAdapter() }
    const create = () => contextLifecycle.createCycle(store, {
      workspaceId: f.wsId, agentId: f.lead.id, sessionId: 'sess-lead', bindingId: f.binding.id,
      tmuxPaneId: '%930001', family: 'claude', action: 'compact', mode: 'automatic', threshold: 75, pct: 83
    })

    const reserved = await create()
    const claim = await contextLifecycle.claimCycleInstruction(store, reserved)
    assert.ok(claim)
    assert.equal(await contextLifecycle.retireUndeliveredCycleForUsage(store, reserved), false)
    assert.equal((await contextLifecycle.getCycle(store, reserved.id))?.instructionReserved, true)
    assert.equal(await contextLifecycle.settleCycleInstruction(store, {
      id: reserved.id, claim, attempted: true, verified: true, reason: 'verified fixture delivery'
    }), true)
    assert.equal(await contextLifecycle.retireUndeliveredCycleForUsage(store, reserved), false)
    assert.equal((await contextLifecycle.getCycle(store, reserved.id))?.status, 'pending')
    assert.ok((await contextLifecycle.getCycle(store, reserved.id))?.deliveredAt)

    const uncertain = await create()
    await contextLifecycle.recordCycleOutcome(store, uncertain.id, 'deferred:prompt_insertion_unverified')
    assert.equal(await contextLifecycle.retireUndeliveredCycleForUsage(store, uncertain), false)
    assert.equal((await contextLifecycle.getCycle(store, uncertain.id))?.lastOutcome, 'deferred:prompt_insertion_unverified')

    const eligible = await create()
    assert.equal(await contextLifecycle.retireUndeliveredCycleForUsage(store, eligible), true)
    assert.equal(await contextLifecycle.claimCycleInstruction(store, eligible), null)
  } finally {
    await f.cleanup()
  }
})

test('only fresh post-issuance low usage retires an undelivered cycle; disabled family still unblocks the wake gate', async (ctx) => {
  const start = 1_804_000_000_000
  const f = await createLeadFixture(ctx, 'ws-ctx-below-soft-cleanup', start)
  try {
    const store = { adapter: f.db.getAdapter() }
    const cycle1 = await contextLifecycle.createCycle(store, {
      workspaceId: f.wsId,
      agentId: f.lead.id,
      sessionId: 'sess-lead',
      bindingId: f.binding.id,
      tmuxPaneId: '%930001',
      family: 'claude',
      action: 'compact',
      mode: 'automatic',
      threshold: 75,
      pct: 81
    })

    const retired: string[] = []
    const evaluate = (contextUsage: StoredContextUsage, pane = '%930001') => evaluateAndInjectContextPolicyAsync({
      now: () => Date.now(),
      getLastDirective: () => undefined,
      setLastDirective: () => {},
      lifecycle: {
        openCycles: [cycle1],
        createCycleAsync: async () => null,
        markDeliveredAsync: async () => {},
        supersedeAsync: async () => { assert.fail('usage relief must use the checked retirement path') },
        retireUndeliveredForUsageAsync: async (cycle) => {
          retired.push(cycle.id)
          return contextLifecycle.retireUndeliveredCycleForUsage(store, cycle)
        },
        recordOutcomeAsync: async () => {}
      },
      injectCompactDirectiveAsync: async () => ({ ok: true }),
      recordCompactDirectiveEventAsync: async () => {}
    }, {
      workspace: { metadata: { contextPolicy: { mode: 'automatic', leadSoftPct: 75, hardPct: 95, families: { claude: { softPct: 75, leadSoftPct: 75 } } } }, leadAgentId: f.lead.id },
      bindings: [{
        ...f.binding,
        tmuxPaneId: pane,
        status: 'live',
        lastHeartbeatAt: new Date(Date.now()).toISOString(),
        contextUsage
      }],
      agents: [f.lead]
    })

    ctx.mock.timers.tick(65_000)
    const now = new Date(Date.now()).toISOString()
    const low: StoredContextUsage = { usedTokens: 120_000, windowTokens: 200_000, pct: 60, calibrated: true,
      source: 'claude-transcript', measuredAt: now, sourceEventAt: now }
    await evaluate({ ...low, sourceEventAt: new Date(start - 10).toISOString() })
    await evaluate({ ...low, sourceEventAt: new Date(start + 1).toISOString() })
    await evaluate({ ...low, source: 'status-line', calibrated: false })
    await evaluate(low, '%930002')
    assert.deepEqual(retired, [])
    assert.equal((await contextLifecycle.getCycle(store, cycle1.id))?.status, 'pending')

    await evaluate(low)
    assert.deepEqual(retired, [cycle1.id])
    assert.equal((await contextLifecycle.getCycle(store, cycle1.id))?.status, 'superseded')
    assert.equal((await contextLifecycle.getCycle(store, cycle1.id))?.lastOutcome, 'superseded:usage_below_cycle_threshold')
    await f.heartbeat()

    // Disabled family guard on sendWakeToBindingUnlockedAsync also retires stale pending cycle cleanly.
    const cycle2 = await contextLifecycle.createCycle(store, {
      workspaceId: f.wsId,
      agentId: f.lead.id,
      sessionId: 'sess-lead',
      bindingId: f.binding.id,
      tmuxPaneId: '%930001',
      family: 'claude',
      action: 'compact',
      mode: 'automatic',
      threshold: 75,
      pct: 82
    })
    await f.service.upsertWorkspaceAsync({
      id: f.wsId,
      title: f.wsId,
      paths: [`/tmp/${f.wsId}`],
      metadata: {
        routineLeadWakeEnabled: true,
        leadWakeIntervalSec: 120,
        contextPolicy: { mode: 'disabled' }
      }
    })
    await f.s.flushLeadWakeAsync(f.wsId, ['Sibling review 1 ready_for_qa'], f.sib1.id, `${f.sib1.id}:ready_for_qa`)
    await tick(60)

    assert.equal((await contextLifecycle.getCycle(store, cycle2.id))?.status, 'superseded')
    assert.equal((await contextLifecycle.getCycle(store, cycle2.id))?.lastOutcome, 'superseded:family_disabled')
    assert.equal(f.enters(), 1, 'disabling the family immediately unblocks the pending handoff')
  } finally {
    await f.cleanup()
  }
})
