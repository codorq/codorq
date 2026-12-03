process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { MemoryService } from '../src/core/service.js'
import { taskMirrorPath } from '../src/core/task-file-mirror.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { claudeComposerCapture, createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// Task 410b01a5 (diagnosis 0c801c26). A lead wake refused before delivery, most often by context
// protection, still stamped the lead cooldown and the cause fingerprint as though the lead had been
// woken. The next cycle was then cooldown-suppressed, and once the hold lifted an unchanged cause was
// fingerprint-suppressed, so the lead stayed silent until its stall reasons happened to change.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const NAG = 'executable backlog depleted: 1 idle non-lead agent(s)'
const HOLD = { action: 'compact', pct: 84, threshold: 75, reason: 'soft_threshold', hard: false }

async function newService(options: { livePane?: boolean } = {}) {
  const calls: string[][] = []
  const pane = { busy: false, input: false }
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const isClaudePane = (target: string) => provider.familyOf(target) === 'claude'
  const capturePane = createPaneCaptureStub({ claudeTargets: isClaudePane })
  const service = new MemoryService(db, {
    dataDir: testFixturePath('lead-attention-retry'),
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled,
    wakeLeadDebounceMs: 0, wakeAckTimeoutMs: 1, workConservationGraceMs: 3_600_000,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, ((args) => {
      calls.push([...args])
      const target = args[args.indexOf('-t') + 1] || ''
      if (args[0] === 'capture-pane' && pane.busy) return { status: 0, stdout: isClaudePane(target) ? claudeComposerCapture(['❯ '], ['✳ Thinking…']) : '✳ Thinking…\n❯ \n', stderr: '' }
      if (args[0] === 'capture-pane' && pane.input) return { status: 0, stdout: isClaudePane(target) ? claudeComposerCapture(['❯ operator draft']) : '❯ operator draft\n', stderr: '' }
      if (options.livePane && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        const target = args[args.indexOf('-t') + 1] || ''
        return { status: 0, stdout: target.includes('rfd-dev') ? 'codex\n' : 'claude\n', stderr: '' }
      }
      if (options.livePane && args[0] === 'list-panes') {
        return {
          status: 0,
          stdout: '%920001\ttns-codorq-rfd-lead\t0\t1\tlead pane\t/tmp/ws-rfd\tclaude\n%920002\ttns-codorq-rfd-dev\t0\t2\tdev pane\t/tmp/ws-rfd\tcodex\n',
          stderr: ''
        }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    })(args))
  })
  return { db, service, calls, pane, provider }
}

async function setup(wsId: string, options: { livePane?: boolean } = {}) {
  const { db, service, calls, pane, provider } = await newService(options)
  service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  provider.declare({ id: '%920001', session: 'tns-codorq-rfd-lead', window: 0, index: 1, family: 'claude' })
  provider.declare({ id: '%920002', session: 'tns-codorq-rfd-dev', window: 0, index: 2, family: 'codex' })
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-rfd-lead', primaryWindowIndex: 0, primaryPaneId: '%920001' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-rfd-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-dev' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev', tmuxSessionName: 'tns-codorq-rfd-dev', primaryWindowIndex: 0, primaryPaneId: '%920002' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev', tmuxSessionName: 'tns-codorq-rfd-dev', tmuxWindowIndex: 0, tmuxPaneIndex: 2 })
  // Idle but live, so an accepted wake injects instead of only recording attention.
  const old = new Date(Date.now() - 180_000).toISOString()
  for (const table of ['terminal_bindings', 'sessions']) {
    db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(old, old, lead.id)
  }
  db.raw().prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(lead.id)
  const key = `${wsId}::${lead.id}`
  const s = service as any
  const flush = async () => { await s.flushLeadWakeAsync(wsId, [NAG]); await tick() }
  const outcome = () => s.leadWakeLastDecision.get(key)?.outcome as string | undefined
  const rows = (needle: string) => service.listChannelHistory(`workspace/${wsId}/scheduler`, 200)
    .filter((row) => typeof row.message === 'string' && row.message.includes(needle)).length
  const hold = () => s.contextProtectionHolds.set(lead.id, { ...HOLD, refreshedAtMs: Date.now() })
  const release = () => s.contextProtectionHolds.delete(lead.id)
  return { db, service, s, lead, key, flush, outcome, rows, hold, release, calls, pane }
}


function workAt(t: Awaited<ReturnType<typeof setup>>, at: number) {
  t.db.raw().prepare("UPDATE agent_instances SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.lastWorkActivityAt', ?) WHERE id = ?").run(new Date(at).toISOString(), t.lead.id)
  t.s.invalidateCaches(t.lead.workspaceId)
}

async function heartbeat(t: Awaited<ReturnType<typeof setup>>) {
  await t.service.heartbeatRuntimeSessionAsync({ agentId: t.lead.id, sessionId: 'sess-lead' })
}

test('undelivered no-eligible-role attention retries once after real work ends without a task change', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-attention-unchanged', { livePane: true })
  try {
    const task = t.service.createTask({ listId: 'work::workspace-ws-attention-unchanged', title: 'No eligible reviewer', status: 'draft', actorAgent: 'human', metadata: { workspaceId: 'ws-attention-unchanged', requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'ready_for_review', metadata_json = json_set(metadata_json, '$.dispatchDecision.outcome', 'no_eligible_agent') WHERE id = ?").run(task.id)
    const before = await t.service.getTaskByIdAsync(task.id)
    workAt(t, Date.now())
    await heartbeat(t)
    await t.flush() // No taskId argument, as in the live periodic stall path.
    assert.equal(t.outcome(), 'attention_only')
    assert.equal(t.rows('Scheduler wake sent'), 0)
    const attention = t.rows('Scheduler wake attention')
    await t.flush()
    assert.equal(t.rows('Scheduler wake attention'), attention, 'busy retries are bounded, not a per-flush attention flood')
    ctx.mock.timers.tick(180_000)
    await heartbeat(t) // Transport remains alive; this is not a new work turn.
    await t.flush()
    assert.equal(t.outcome(), 'injected', 'unchanged pending cause must wake after actual work ends')
    assert.equal(t.rows('Scheduler wake sent'), 1)
    assert.deepEqual(await t.service.getTaskByIdAsync(task.id), before, 'retry needs no task mutation')
    ctx.mock.timers.tick(60_000)
    await heartbeat(t)
    await t.flush()
    assert.equal(t.rows('Scheduler wake sent'), 1, 'verified delivery consumes the unchanged cause and its own escalation')
  } finally { await t.db.close() }
})

test('binding and session heartbeats alone leave an idle lead wakeable', async () => {
  const t = await setup('ws-attention-heartbeat', { livePane: true })
  try {
    await heartbeat(t)
    await t.flush()
    assert.equal(t.outcome(), 'injected')
    assert.equal(t.rows('Scheduler wake sent'), 1)
  } finally { await t.db.close() }
})

test('actual tool work still defers attention even with no task row', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-attention-tool', { livePane: true })
  try {
    t.pane.busy = true
    await t.flush()
    assert.equal(t.rows('Scheduler wake sent'), 0)
    ctx.mock.timers.tick(180_000)
    await heartbeat(t)
    await t.flush()
    assert.equal(t.rows('Scheduler wake sent'), 0)
    assert.equal(t.calls.some(c => c[0] === 'paste-buffer'), false)
    t.pane.busy = false
    ctx.mock.timers.tick(60_000)
    await t.flush()
    assert.equal(t.rows('Scheduler wake sent'), 1)
  } finally { await t.db.close() }
})

for (const mode of ['input', 'paused'] as const) test(`pending lead attention honors ${mode}`, async () => {
  const t = await setup(`ws-attention-${mode}`, { livePane: true })
  try {
    if (mode === 'input') t.pane.input = true
    else await t.service.setWorkspaceStatusAsync(t.lead.workspaceId, 'paused')
    await heartbeat(t)
    await t.flush()
    assert.equal(t.rows('Scheduler wake sent'), 0)
    assert.equal(t.calls.some(c => c[0] === 'paste-buffer'), false)
  } finally { await t.db.close() }
})

test('bound work touch records work time but background touches and heartbeat do not advance it', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-attention-work-origin', { livePane: true })
  try {
    await t.service.touchLivenessAsync('sess-lead', undefined, true)
    const at = (await t.service.getAgentInstanceByIdAsync(t.lead.id))?.metadata?.lastWorkActivityAt
    assert.equal(at, new Date(Date.now()).toISOString())
    ctx.mock.timers.tick(180_000)
    await t.service.touchLivenessAsync('sess-lead')
    await heartbeat(t)
    assert.equal((await t.service.getAgentInstanceByIdAsync(t.lead.id))?.metadata?.lastWorkActivityAt, at)
    await t.flush()
    assert.equal(t.rows('Scheduler wake sent'), 1)
  } finally { await t.db.close() }
})

test('an acknowledged lead check-in consumes pending attention without terminal injection', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-attention-ack', { livePane: true })
  try {
    workAt(t, Date.now())
    await heartbeat(t)
    await t.flush()
    assert.equal(t.outcome(), 'attention_only')
    t.service.noteAgentActionEvidence(t.lead.id)
    ctx.mock.timers.tick(180_000)
    await heartbeat(t)
    await t.flush()
    assert.equal(t.rows('Scheduler wake sent'), 0, 'check-in consumed the pending cause')
    assert.equal(t.s.leadWakeRefusals.get(t.key), undefined)
  } finally { await t.db.close() }
})


async function settleIdleRetry(t: Awaited<ReturnType<typeof setup>>) {
  const deadline = performance.now() + 5_000
  while (t.s.leadWakeDebounce.has(t.lead.workspaceId) || t.s.leadWakeFlushInFlight.has(t.lead.workspaceId)) {
    assert.ok(performance.now() < deadline, 'queued idle retry must complete within the bounded wait')
    await tick(10)
  }
}

async function idleRetry(t: Awaited<ReturnType<typeof setup>>, status = 'active') {
  const workspace = await t.s.getWorkspaceByIdAsync(t.lead.workspaceId)
  await t.s.retryDeferredLeadWakeIfReadyAsync(
    { ...workspace, status },
    await t.s.listAgentInstancesAsync(t.lead.workspaceId),
    await t.service.listTerminalBindings(t.lead.workspaceId)
  )
}

test('idle retry retains real-work attention through pause/drain and coalesces overlapping ticks', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-idle-retry-overlap', { livePane: true })
  try {
    workAt(t, Date.now())
    await t.flush()
    const pending = t.s.leadWakeRefusals.get(t.key)
    assert.equal(pending?.reason, 'lead_attention_pending')
    await Promise.all(Array.from({ length: 12 }, () => idleRetry(t)))
    await settleIdleRetry(t)
    assert.equal(t.rows('Scheduler wake sent'), 0)
    assert.equal(t.rows('Scheduler wake attention'), 1, 'busy ticks do not repeat attention')
    ctx.mock.timers.tick(180_000)
    await heartbeat(t)
    for (const status of ['paused', 'draining']) {
      await idleRetry(t, status)
      await settleIdleRetry(t)
      assert.equal(t.rows('Scheduler wake sent'), 0)
      assert.equal(t.s.leadWakeRefusals.get(t.key), pending, 'suspension retains original cause')
    }
    await Promise.all(Array.from({ length: 12 }, () => idleRetry(t)))
    await settleIdleRetry(t)
    assert.equal(t.rows('Scheduler wake sent'), 1, 'overlapping idle retries deliver exactly once')
    assert.equal(t.s.leadWakeRefusals.get(t.key), undefined)
    await Promise.all(Array.from({ length: 12 }, () => idleRetry(t)))
    await settleIdleRetry(t)
    assert.equal(t.rows('Scheduler wake sent'), 1, 'successful delivery consumes pending retry')
  } finally { await t.db.close() }
})

for (const mode of ['busy', 'input'] as const) test(`idle retry preserves actual terminal ${mode} protection`, async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup(`ws-idle-retry-${mode}`, { livePane: true })
  try {
    t.pane[mode] = true
    await t.flush()
    assert.ok(t.s.leadWakeRefusals.get(t.key))
    ctx.mock.timers.tick(180_000)
    await heartbeat(t)
    await idleRetry(t)
    await settleIdleRetry(t)
    assert.equal(t.rows('Scheduler wake sent'), 0)
    assert.equal(t.calls.some(c => c[0] === 'paste-buffer'), false)
    assert.ok(t.s.leadWakeRefusals.get(t.key), 'refusal is retained rather than counted as delivery')
    t.pane[mode] = false
    ctx.mock.timers.tick(180_000)
    await Promise.all(Array.from({ length: 8 }, () => idleRetry(t)))
    await settleIdleRetry(t)
    assert.equal(t.rows('Scheduler wake sent'), 1)
    assert.equal(t.s.leadWakeRefusals.get(t.key), undefined)
  } finally { await t.db.close() }
})

// Task e6a713df (observed 31 Oct: 5400000ms cooldown, 30x backoff, no-op streak 104). A lead that
// owns concrete work is fingerprinted by its own tasks only, so a newly stalled worker task changed
// nothing: the stall wake was suppressed as unchanged and the streak kept later wakes behind backoff.
test('a newly stalled task reaches a lead that owns concrete work despite a long no-op backoff', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const wsId = 'ws-stall-backoff'
  const t = await setup(wsId, { livePane: true })
  try {
    // The lead's verified check-in repairs stage-invalid pins, so the lead-held task must require
    // the lead role or the check-in unassigns it and the stall never reaches the new-stall path.
    const owned = t.service.createTask({ listId: `work::workspace-${wsId}`, title: 'Integrate tested work', status: 'draft', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['lead'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    assert.equal(existsSync(taskMirrorPath(testFixturePath('lead-attention-retry'), wsId, owned.id)), true,
      'task mirrors stay inside the owned fixture dataDir, not the real ~/.codorq')
    t.db.raw().prepare("UPDATE tasks SET status = 'tested', metadata_json = json_set(metadata_json, '$.assignedAgentId', ?) WHERE id = ?").run(t.lead.id, owned.id)
    t.s.invalidateCaches(wsId)
    assert.equal(await t.s.agentHasConcreteAutomatedWakeWorkAsync(wsId, t.lead.id), true, 'the lead owns concrete wake work')
    const stalled = [{ taskId: 'stalled-qa', status: 'ready_for_qa', role: 'qa', cause: 'dispatch_not_converted', stageEntryAt: new Date(Date.now()).toISOString() }]
    // The idle tick queues a surfaced stall as prompt delivery.
    const stallWake = async () => {
      await t.s.flushLeadWakeAsync(wsId, ['Workspace stall needs lead action: stalled-qa dispatch not converted'], undefined, undefined, undefined, true)
      await tick()
    }
    const checkIn = async () => {
      const ack = await t.service.withMcpSession('recipient', undefined, 'sess-lead').workspaceMyWork(wsId, t.lead.id, 10, { callerVerified: true })
      assert.equal(ack.ok, true, JSON.stringify(ack))
      ctx.mock.timers.tick(180_000)
      await heartbeat(t)
      assert.equal(await t.s.agentHasConcreteAutomatedWakeWorkAsync(wsId, t.lead.id), true, 'the check-in keeps the lead\'s concrete wake work')
    }

    const multiplier = async () => t.s.getLeadWakeCooldownMs(await t.service.getWorkspaceByIdAsync(wsId), t.lead.id).multiplier

    await t.flush()
    assert.equal(t.outcome(), 'injected')
    await checkIn()
    // Consume the check-in's activity watermark before installing the old streak, so the new-stall
    // decision below sees the inflated backoff rather than a fresh activity reset.
    await stallWake()
    assert.equal(t.outcome(), 'suppressed_unchanged')
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 0, 'the cycle that consumed lead activity is not a no-op')
    await stallWake()
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 1, 'a later inactive unchanged cycle counts again')
    t.s.leadConsecutiveNoOpCount.set(t.key, 104)

    await stallWake()
    assert.equal(t.outcome(), 'suppressed_unchanged', 'without a new stall the unchanged concrete cause stays suppressed')
    assert.equal(t.rows('Scheduler wake sent'), 1)
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 105, 'no lead activity reset the old streak')
    assert.equal(await multiplier(), 30, 'the old 30x backoff is in force at the new-stall decision')

    t.s.noteLeadStallIdentity(wsId, t.lead.id, stalled)
    await stallWake()
    assert.equal(t.outcome(), 'injected', 'a stall the lead was not told about is a new cause')
    assert.equal(t.rows('Scheduler wake sent'), 2)
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 0, 'the new cause clears the old no-op backoff')

    await checkIn()
    await stallWake()
    assert.equal(t.outcome(), 'suppressed_unchanged', 'the same stall is not repeated')
    assert.equal(t.rows('Scheduler wake sent'), 2)

    // The workspace recovers, then the same task stalls again while the lead is working.
    t.s.noteLeadStallIdentity(wsId, t.lead.id, null)
    t.s.noteLeadStallIdentity(wsId, t.lead.id, stalled)
    workAt(t, Date.now())
    await stallWake()
    assert.equal(t.outcome(), 'attention_only', 'a working lead is not interrupted')
    assert.equal(t.rows('Scheduler wake sent'), 2)
    ctx.mock.timers.tick(180_000)
    await heartbeat(t)
    await stallWake()
    assert.equal(t.outcome(), 'injected', 'the re-armed stall is delivered once the lead is idle')
    assert.equal(t.rows('Scheduler wake sent'), 3)
  } finally { await t.db.close() }
})

// Task e6a713df, operator requirement (OPERATOR-ACTIVITY-RESET.md): verified activity by the bound
// lead returns the no-op backoff to the base interval even while the cause is unchanged.
test('verified lead activity resets an inflated no-op backoff once; heartbeats, other agents and old activity do not', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const wsId = 'ws-activity-reset'
  const t = await setup(wsId, { livePane: true })
  try {
    const multiplier = async () => t.s.getLeadWakeCooldownMs(await t.service.getWorkspaceByIdAsync(wsId), t.lead.id).multiplier
    const setLeadActivity = (at: number) => t.db.raw().prepare("UPDATE agent_instances SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.lastWorkActivityAt', ?) WHERE id = ?").run(new Date(at).toISOString(), t.lead.id)
    await t.flush()
    assert.equal(t.outcome(), 'injected')
    t.s.leadConsecutiveNoOpCount.set(t.key, 104)
    ctx.mock.timers.tick(60_000)

    // A transport heartbeat and another agent's work are not the lead's activity.
    await heartbeat(t)
    t.db.raw().prepare("UPDATE agent_instances SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.lastWorkActivityAt', ?) WHERE id != ?").run(new Date().toISOString(), t.lead.id)
    await t.flush()
    assert.equal(t.outcome(), 'suppressed_cooldown')
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 104)
    assert.equal(await multiplier(), 30)

    // A verified check-in handled by a separate request service is durable lead activity.
    const checkIn = await t.service.withMcpSession('recipient', undefined, 'sess-lead').workspaceMyWork(wsId, t.lead.id, 10, { callerVerified: true })
    assert.equal(checkIn.ok, true, JSON.stringify(checkIn))
    const checkedInAt = Date.now()
    await t.flush()
    assert.notEqual(t.outcome(), 'suppressed_cooldown', 'the reset backoff no longer holds the cycle')
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 0, 'the activity cycle is not re-counted as a no-op')
    assert.equal(await multiplier(), 1, 'the backoff is back at the base interval')

    // The same activity cannot reset a streak that accumulated after it, nor can older evidence
    // such as a replaced session's last write.
    t.s.leadConsecutiveNoOpCount.set(t.key, 104)
    ctx.mock.timers.tick(60_000)
    await heartbeat(t)
    await t.flush()
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 104)
    setLeadActivity(checkedInAt - 30_000)
    await t.flush()
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 104)

    // Any later bound work call by the lead resets it again.
    ctx.mock.timers.tick(60_000)
    await t.service.touchLivenessAsync('sess-lead', undefined, true)
    await t.flush()
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 0)
    assert.equal(await multiplier(), 1)

    // With no deliverable lead target the refusal path must not re-count the activity cycle either.
    t.s.leadConsecutiveNoOpCount.set(t.key, 104)
    t.db.raw().prepare("UPDATE terminal_bindings SET status = 'replaced' WHERE agent_id = ?").run(t.lead.id)
    ctx.mock.timers.tick(60_000)
    workAt(t, Date.now())
    t.s.leadWakeLastDecision.delete(t.key)
    await t.flush()
    assert.equal(t.outcome(), undefined, 'the cycle ended on the invalid-target refusal, not cooldown or fingerprint')
    assert.equal(t.s.leadConsecutiveNoOpCount.get(t.key), 0, 'the invalid-target refusal does not count the activity cycle')
  } finally { await t.db.close() }
})
