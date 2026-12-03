process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Regression for task b2ba5fd8: a completed delivery milestone must not be suppressed by the
// exponential no-op backoff earned by an unrelated, unchanging stall summary. The live incident
// (research f527d9e3) had the lead wake sitting at "backoff: 8x" when QA passed, so the completion
// was rate-limited for 16 minutes and then, as the streak kept growing, for the full 60-minute cap.
//
// The clock is never waited on: the last-wake timestamp is placed at a known age so the base
// cooldown has elapsed and the inflated one has not. That is exactly the discrimination under test.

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

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

// NODE_ENV=test puts the lead cooldown base at 30s, so 8x is 240s. 60s ago is past the base and
// well inside the inflated window.
const BASE_COOLDOWN_MS = 30_000
const LAST_WAKE_AGE_MS = 60_000

// `livePane` makes tmux report the lead pane as a live agent CLI so terminal injection can
// actually resolve and reach it; without it a send resolves no pane and reports delivery_failed.
async function newService(options: { livePane?: boolean } = {}) {
  const calls: string[][] = []
  const capturePane = createPaneCaptureStub({ claudeTargets: (target: string) => provider.familyOf(target) === 'claude' })
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%910001', session: 'tns-codorq-mbo-lead', family: 'claude', index: 1 }, { id: '%910002', session: 'tns-codorq-mbo-dev', family: 'codex', index: 2 }])
  const service = new MemoryService(db, {
    dataDir: testFixturePath('lead-wake-milestone-backoff'),
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeLeadDebounceMs: 0,
    // Cycles run back to back in real time here, so the 30s ack dedupe window would swallow the
    // retry as a duplicate tick. This suite is about milestone retention, not ack dedupe.
    wakeAckTimeoutMs: 1,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      calls.push([...args])
      if (options.livePane || provider.starting) {
        const evidence = provider.evidence(args)
        if (evidence) return evidence
      }
      if (options.livePane && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        const target = args[args.indexOf('-t') + 1] || ''
        return { status: 0, stdout: target.includes('mbo-dev') ? 'codex\n' : 'claude\n', stderr: '' }
      }
      if (options.livePane && args[0] === 'list-panes') {
        return {
          status: 0,
          stdout:
            '%910001\ttns-codorq-mbo-lead\t0\t1\tlead pane\t/tmp/ws-mbo\tclaude\n' +
            '%910002\ttns-codorq-mbo-dev\t0\t2\tdev pane\t/tmp/ws-mbo\tcodex\n',
          stderr: ''
        }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  provider.bindStartup(service)
  return { db, service, calls }
}

async function registerActiveLead(service: MemoryService, wsId: string) {
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-mbo-lead', primaryWindowIndex: 0, primaryPaneId: '%910001' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-mbo-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  await service.touchLivenessAsync('sess-lead', undefined, true)
  return lead
}

async function registerIdleDev(service: MemoryService, wsId: string) {
  const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev', 'reviewer', 'qa'], sessionId: 'sess-idle-dev' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-idle-dev', tmuxSessionName: 'tns-codorq-mbo-dev', primaryWindowIndex: 0, primaryPaneId: '%910002' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-idle-dev', tmuxSessionName: 'tns-codorq-mbo-dev', tmuxWindowIndex: 0, tmuxPaneIndex: 2 })
  return dev
}

const schedulerRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/scheduler`, 100)

const leadWakeRows = (service: MemoryService, wsId: string) =>
  schedulerRows(service, wsId).filter((row) =>
    typeof row.message === 'string' &&
    (row.message.includes('Scheduler wake attention') || row.message.includes('Scheduler wake sent'))
  )

const cooldownSkipRows = (service: MemoryService, wsId: string) =>
  schedulerRows(service, wsId).filter((row) =>
    typeof row.message === 'string' && row.message.includes('cooldown active: lead wake rate-limited')
  )

// A real delivery, as opposed to a decision: the row sendWakeToBindingAsync writes when the wake
// actually reached the lead's pane or was posted as attention.
const deliveryRows = (service: MemoryService, wsId: string) =>
  schedulerRows(service, wsId).filter((row) =>
    typeof row.message === 'string' &&
    (row.message.includes('Scheduler wake sent') || row.message.includes('Scheduler wake attention'))
  )

// Every cycle that reached the transport, including one it refused: a refusal (a prompt already
// pending in the pane, a stale binding) is a delivery attempt, not a suppression, and is exactly
// the case where the milestone has to stay pending for the cycle after it.
const attemptRows = (service: MemoryService, wsId: string) =>
  schedulerRows(service, wsId).filter((row) =>
    typeof row.message === 'string' &&
    (row.message.includes('Scheduler wake sent') ||
      row.message.includes('Scheduler wake attention') ||
      row.message.includes('Scheduler wake deduped'))
  )

// A terminal injection specifically, as opposed to an attention post.
const sentRows = (service: MemoryService, wsId: string) =>
  schedulerRows(service, wsId).filter((row) =>
    typeof row.message === 'string' && row.message.includes('Scheduler wake sent')
  )

const leadTopicRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/lead`, 100)

// What this suite is about is the suppression decision, not the transport that follows it: once a
// wake reaches the delivery step it can still be deduped against a prompt already pending on the
// lead's pane, which is correct behavior and unrelated to the backoff.
const leadWakeOutcome = (service: MemoryService, wsId: string, leadId: string): string | undefined =>
  (service as any).leadWakeLastDecision.get(`${wsId}::${leadId}`)?.outcome

function createDoneTask(service: MemoryService, db: any, wsId: string, title: string) {
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title,
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('done', task.id)
  return (service as any).getTaskById(task.id)
}

function expireDeferredAttention(service: MemoryService, key: string) {
  const deferred = (service as any).leadWakeRefusals.get(key)
  if (deferred?.reason === 'lead_attention_pending') {
    ;(service as any).leadWakeRefusals.set(key, { ...deferred, at: Date.now() - LAST_WAKE_AGE_MS })
  }
}

const UNCHANGED_NAG = 'executable backlog depleted: 1 idle non-lead agent(s)'

// Puts the lead wake state where the incident found it. The first flush is what records the stall
// fingerprint — without it every later cycle looks like a brand-new cause and resets the streak on
// its own — and the state is only then wound forward to a no-op streak of 4 (8x multiplier) with a
// real wake 60s in the past.
async function primeStaleBackoff(service: MemoryService, wsId: string, leadId: string, streak = 4) {
  const key = `${wsId}::${leadId}`
  await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
  await tick()
  ;(service as any).leadConsecutiveNoOpCount.set(key, streak)
  ;(service as any).lastLeadWakeTimes.set(key, Date.now() - LAST_WAKE_AGE_MS)
    expireDeferredAttention(service, key)
  return key
}

// The lead counts as busy after a bound work call, so the wake is attention-only.
// Ageing the work marker says the lead has gone quiet; transport heartbeats remain
// liveness evidence only.
// Idle, but not dead. Work evidence ages past the activity window so the wake injects instead of
// only recording attention; the binding is explicitly kept `live` because a binding the reaper has
// retired to `transport_dead` is refused with stale_binding_live_pane, which would test the
// transport's staleness handling rather than the milestone retry.
function makeLeadIdle(db: any, leadId: string) {
  const old = new Date(Date.now() - 180_000).toISOString()
  for (const table of ['terminal_bindings', 'sessions']) {
    db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(old, old, leadId)
  }
  db.raw().prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(leadId)
  db.raw().prepare("UPDATE agent_instances SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.lastWorkActivityAt', ?) WHERE id = ?").run(old, leadId)
}

test('a stale no-op backoff suppresses an ordinary unchanged lead nag (precondition, not the defect)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-mbo-precondition'
    service.upsertWorkspace({ id: wsId, title: 'Milestone backoff precondition', paths: ['/tmp/ws-mbo-precondition'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    createDoneTask(service, db, wsId, 'Completed slice')
    ;(service as any).invalidateCaches(wsId)

    await primeStaleBackoff(service, wsId, lead.id)
    const wakesAfterPriming = leadWakeRows(service, wsId).length
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    await tick()

    const skips = cooldownSkipRows(service, wsId)
    assert.equal(skips.length, 1, 'the unchanged nag is cooldown-suppressed')
    assert.ok(
      String(skips[0].message).includes('backoff: 8x'),
      `expected the inflated 8x multiplier, got: ${skips[0].message}`
    )
    assert.equal(leadWakeRows(service, wsId).length, wakesAfterPriming, 'no wake is delivered for the unchanged nag')
  } finally {
    await db.close()
  }
})

test('a completed milestone breaks a stale backoff and wakes the lead after the base cooldown', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const { db, service } = await newService({ livePane: true })
  try {
    const wsId = 'ws-mbo-milestone'
    service.upsertWorkspace({ id: wsId, title: 'Milestone breaks backoff', paths: ['/tmp/ws-mbo-milestone'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = await primeStaleBackoff(service, wsId, lead.id)
    ctx.mock.timers.tick(LAST_WAKE_AGE_MS) // advance the durable attention slot as well as the in-memory fixture

    // The unchanged cause is on record, so only the milestone can be what changes the fingerprint.
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    await tick()
    assert.equal(leadWakeOutcome(service, wsId, lead.id), 'suppressed_cooldown', 'precondition: the nag is still suppressed')

    // The real production trigger, so the milestone key is built by the code under test.
    const skipsBefore = cooldownSkipRows(service, wsId).length
    makeLeadIdle(db, lead.id)
    ;(service as any).invalidateCaches(wsId)
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    const outcome = leadWakeOutcome(service, wsId, lead.id)
    assert.ok(
      outcome === 'injected' || outcome === 'attention_only',
      `the completed milestone survives the preexisting 8x backoff, got: ${outcome}`
    )
    assert.equal(cooldownSkipRows(service, wsId).length, skipsBefore, 'and is not rate-limited')
    assert.equal(
      (service as any).leadConsecutiveNoOpCount.get(key),
      0,
      'the no-op streak is reset by the new cause'
    )

    // Dedupe: re-signalling the same completion is not a new cause and must not wake again.
    makeLeadIdle(db, lead.id)
    ;(service as any).invalidateCaches(wsId)
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()
    const repeatOutcome = leadWakeOutcome(service, wsId, lead.id)
    assert.ok(
      repeatOutcome === 'suppressed_cooldown' || repeatOutcome === 'suppressed_unchanged',
      `the identical milestone is suppressed on the next cycle, got: ${repeatOutcome}`
    )
  } finally {
    await db.close()
  }
})

test('the inflated backoff still applies to the unchanged nag after a milestone got through', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const { db, service } = await newService({ livePane: true })
  try {
    const wsId = 'ws-mbo-nag-still-held'
    service.upsertWorkspace({ id: wsId, title: 'Nag still held', paths: ['/tmp/ws-mbo-nag-still-held'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    await primeStaleBackoff(service, wsId, lead.id)
    ctx.mock.timers.tick(LAST_WAKE_AGE_MS)
    makeLeadIdle(db, lead.id)
    ;(service as any).invalidateCaches(wsId)
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()
    const milestoneOutcome = leadWakeOutcome(service, wsId, lead.id)
    assert.ok(
      milestoneOutcome === 'injected' || milestoneOutcome === 'attention_only',
      `milestone got through, got: ${milestoneOutcome}`
    )

    // The wake just sent restarts the base cooldown, so the next unchanged nag is held again —
    // the milestone bypass must not turn into a general wake flood.
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    await tick()
    assert.equal(
      leadWakeOutcome(service, wsId, lead.id),
      'suppressed_cooldown',
      'the unchanged nag is held again right after the milestone'
    )
  } finally {
    await db.close()
  }
})

test('prolonged milestone suppression escalates once to the lead channel', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-mbo-escalation'
    service.upsertWorkspace({ id: wsId, title: 'Milestone suppression escalation', paths: ['/tmp/ws-mbo-escalation'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = `${wsId}::${lead.id}`
    const milestoneKey = `${done.id}:done`

    // A milestone that cannot get through at all: the last wake is now, so every cycle lands
    // inside even the base cooldown.
    ;(service as any).lastLeadWakeTimes.set(key, Date.now())
    for (let cycle = 0; cycle < 4; cycle += 1) {
      await (service as any).flushLeadWakeAsync(wsId, ['Delivery advanced'], done.id, milestoneKey)
      await tick()
    }

    const escalations = leadTopicRows(service, wsId).filter((row) =>
      typeof row.message === 'string' && row.message.includes('ESCALATION: a completed delivery milestone')
    )
    assert.equal(escalations.length, 1, 'exactly one escalation across four suppressed cycles')
    assert.ok(String(escalations[0].message).includes(milestoneKey), 'the escalation names the milestone')

    const escalatedRows = schedulerRows(service, wsId).filter((row) =>
      typeof row.message === 'string' && row.message.includes('Scheduler wake escalated')
    )
    assert.equal(escalatedRows.length, 1, 'the escalation is recorded durably exactly once')
    assert.equal(leadWakeRows(service, wsId).length, 0, 'escalating is not a wake')
  } finally {
    await db.close()
  }
})

test('suppressed milestone cycles record the milestone identity durably', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-mbo-observability'
    service.upsertWorkspace({ id: wsId, title: 'Milestone observability', paths: ['/tmp/ws-mbo-observability'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = `${wsId}::${lead.id}`
    ;(service as any).lastLeadWakeTimes.set(key, Date.now())
    await (service as any).flushLeadWakeAsync(wsId, ['Delivery advanced'], done.id, `${done.id}:done`)
    await tick()

    const skips = cooldownSkipRows(service, wsId)
    assert.equal(skips.length, 1, 'the milestone cycle is recorded')
    assert.ok(
      String(skips[0].message).includes(`pending milestone ${done.id}:done`),
      `the suppressed cycle names what was suppressed, got: ${skips[0].message}`
    )
  } finally {
    await db.close()
  }
})

test('a milestone suppressed by the cooldown is retained and actually delivered on a later cycle', async () => {
  const { db, service } = await newService({ livePane: true })
  try {
    const wsId = 'ws-mbo-retry'
    service.upsertWorkspace({ id: wsId, title: 'Milestone retried', paths: ['/tmp/ws-mbo-retry'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = `${wsId}::${lead.id}`
    // A wake just went out, so even the base cooldown holds this milestone.
    ;(service as any).lastLeadWakeTimes.set(key, Date.now())
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    assert.equal(leadWakeOutcome(service, wsId, lead.id), 'suppressed_cooldown', 'first cycle is rate-limited')
    assert.equal(
      (service as any).leadPendingMilestones.get(wsId)?.key,
      `${done.id}:done`,
      'the milestone is retained rather than dropped'
    )
    assert.equal(deliveryRows(service, wsId).length, 0, 'nothing delivered yet')

    // The next periodic cycle, once the cooldown has elapsed and the lead has gone quiet. Its
    // reason has nothing to do with the completion — the retained milestone carries it through.
    makeLeadIdle(db, lead.id)
    ;(service as any).invalidateCaches(wsId)
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - LAST_WAKE_AGE_MS)
    expireDeferredAttention(service, key)
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    await tick()

    assert.equal(deliveryRows(service, wsId).length, 1, 'the retained milestone is delivered exactly once')
    assert.equal(
      (service as any).leadPendingMilestones.has(wsId),
      false,
      'and is released only after that delivery'
    )

    // No flood: a further cycle carries no milestone, so nothing re-delivers the completion. (The
    // unrelated nag may legitimately wake on its own; what must not come back is the milestone.)
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - LAST_WAKE_AGE_MS)
    expireDeferredAttention(service, key)
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    await tick()
    assert.equal(
      (service as any).leadPendingMilestones.has(wsId),
      false,
      'the milestone does not come back on the following cycle'
    )
  } finally {
    await db.close()
  }
})

test('a busy lead pane keeps the milestone pending and the next cycle retries it', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-mbo-busy'
    service.upsertWorkspace({ id: wsId, title: 'Busy lead retry', paths: ['/tmp/ws-mbo-busy'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    // Registration/heartbeat is liveness, so declare the work activity this case requires.
    db.raw().prepare("UPDATE agent_instances SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.lastWorkActivityAt', ?) WHERE id = ?").run(new Date().toISOString(), lead.id)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = `${wsId}::${lead.id}`
    const milestoneKey = `${done.id}:done`

    // Busy lead: recent bound work evidence, so the wake is attention-only and the pane is not interrupted.
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    assert.equal(leadWakeOutcome(service, wsId, lead.id), 'attention_only', 'the busy pane is not injected into')
    assert.equal(
      schedulerRows(service, wsId).filter((row: any) =>
        typeof row.message === 'string' && row.message.includes('Scheduler wake sent')
      ).length,
      0,
      'nothing was injected into the busy pane'
    )
    assert.equal(
      (service as any).leadPendingMilestones.get(wsId)?.key,
      milestoneKey,
      'an attention-only cycle does not count as delivery: the milestone stays pending'
    )

    // The next cycle after the cooldown: the retained milestone must be attempted again rather
    // than sitting silently. Its own reason is the unrelated nag, so only the retained milestone
    // can be what carries it to the delivery step.
    const attemptsBefore = attemptRows(service, wsId).length
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - LAST_WAKE_AGE_MS)
    expireDeferredAttention(service, key)
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    await tick()

    assert.equal(
      attemptRows(service, wsId).length,
      attemptsBefore + 1,
      'the busy window is retried on the next cycle instead of the milestone being dropped'
    )
    assert.equal(
      (service as any).leadPendingMilestones.get(wsId)?.key,
      milestoneKey,
      'and it stays pending while the pane is still busy'
    )

    // Whether that attempt ends in an injection is the transport's business and is covered by
    // tests/lead-stall-wake.test.ts; what this case pins is that the milestone survives the busy
    // window and keeps being retried, which is the behavior AC2 asks for.
  } finally {
    await db.close()
  }
})

test('a milestone held by a busy pane is injected once, after the pane goes idle', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const { db, service, calls } = await newService({ livePane: true })
  try {
    const wsId = 'ws-mbo-busy-then-idle'
    service.upsertWorkspace({ id: wsId, title: 'Busy then idle', paths: ['/tmp/ws-mbo'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = `${wsId}::${lead.id}`
    const milestoneKey = `${done.id}:done`

    // 1. Busy lead: the completion is posted as attention, the pane is not interrupted, and the
    //    milestone is not treated as delivered.
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    assert.equal(leadWakeOutcome(service, wsId, lead.id), 'attention_only', 'busy pane is not injected into')
    assert.equal(sentRows(service, wsId).length, 0, 'nothing was injected while busy')
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'and tmux received no injection')
    assert.equal((service as any).leadPendingMilestones.get(wsId)?.key, milestoneKey, 'the milestone is retained')

    ctx.mock.timers.tick(LAST_WAKE_AGE_MS)

    // 2. The pane goes idle and the base cooldown elapses. The cycle's own reason is the unrelated
    //    nag, so only the retained milestone can carry the completion to an injection.
    makeLeadIdle(db, lead.id)
    ;(service as any).invalidateCaches(wsId)
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - LAST_WAKE_AGE_MS)
    expireDeferredAttention(service, key)
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    await tick()

    assert.equal(leadWakeOutcome(service, wsId, lead.id), 'injected', 'the idle pane is injected into')
    assert.equal(sentRows(service, wsId).length, 1, 'exactly one injection for the retained milestone')
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'and it reached tmux exactly once')
    assert.equal((service as any).leadPendingMilestones.has(wsId), false, 'the milestone is released only now')

    // 3. No duplicate on the following cycle.
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - LAST_WAKE_AGE_MS)
    expireDeferredAttention(service, key)
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    await tick()
    assert.equal((service as any).leadPendingMilestones.has(wsId), false, 'the delivered milestone cannot return')
    const ordinaryWakeCount = sentRows(service, wsId).length
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - LAST_WAKE_AGE_MS)
    await (service as any).flushLeadWakeAsync(wsId, [UNCHANGED_NAG])
    assert.equal(sentRows(service, wsId).length, ordinaryWakeCount, 'the later unchanged ordinary cause is also deduped')
  } finally {
    await db.close()
  }
})

test('prolonged milestone suppression reaches the operator feed, not only the lead', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-mbo-operator'
    service.upsertWorkspace({ id: wsId, title: 'Operator escalation', paths: ['/tmp/ws-mbo-operator'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = `${wsId}::${lead.id}`
    const milestoneKey = `${done.id}:done`
    ;(service as any).lastLeadWakeTimes.set(key, Date.now())
    for (let cycle = 0; cycle < 4; cycle += 1) {
      await (service as any).flushLeadWakeAsync(wsId, ['Delivery advanced'], done.id, milestoneKey)
      await tick()
    }

    const operatorRows = service.listChannelHistory(`workspace/${wsId}/instructions`, 100).filter((row) =>
      typeof row.message === 'string' && row.message.includes('Lead wake alert')
    )
    assert.equal(operatorRows.length, 1, 'exactly one operator-feed alert')
    assert.ok(String(operatorRows[0].message).includes(milestoneKey), 'the operator alert names the milestone')
    assert.ok(
      String(operatorRows[0].message).includes('Recommended manual action'),
      'the operator alert says what to do'
    )
  } finally {
    await db.close()
  }
})

test('a paused workspace produces no milestone wake', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-mbo-paused'
    service.upsertWorkspace({ id: wsId, title: 'Paused workspace', paths: ['/tmp/ws-mbo-paused'] })
    await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    await service.setWorkspaceStatusAsync(wsId, 'paused')
    ;(service as any).invalidateCaches(wsId)

    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    assert.equal(leadWakeRows(service, wsId).length, 0, 'a paused workspace is never woken')
  } finally {
    await db.close()
  }
})

test('the base cooldown is still honored for a milestone (no instant re-wake)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-mbo-base-cooldown'
    service.upsertWorkspace({ id: wsId, title: 'Base cooldown honored', paths: ['/tmp/ws-mbo-base-cooldown'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = `${wsId}::${lead.id}`
    // Half the base cooldown ago: even a brand-new cause waits out the base interval.
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - BASE_COOLDOWN_MS / 2)
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    assert.equal(leadWakeRows(service, wsId).length, 0, 'the milestone waits out the base cooldown')
    assert.equal(cooldownSkipRows(service, wsId).length, 1, 'and says so durably')
  } finally {
    await db.close()
  }
})
