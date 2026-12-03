process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { liveEventBus, type LiveEvent } from '../src/core/event-bus.js'
import { claimLeadWakeExpiryNotice, settleLeadWakeExpiryNoticeFence } from '../src/core/lead-wake-cadence.js'
import { addMessageFencedAsync } from '../src/core/conversation-messages.js'
import { HOLD, NAG, enters, expiryNotices, heartbeat, newService, send, setup, tick, workAt } from './support/lead-wake-session-cadence-fixture.js'

test('a pending lead wake unacknowledged for two configured periods is surfaced to the operator once per slot', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-stale-pending', { livePane: true })
  const notices = () => t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/human`, 50)
    .filter(row => (row.metadata as any)?.kind === 'lead_wake_pending_unacknowledged')
  const directMessage = (i: string) => send(t, t.service.withVerifiedActor(t.lead.id), `channel-${i}`, { reason: 'channel_attention_direct_agent_audience' })
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    assert.equal(enters(t), 1)

    ctx.mock.timers.tick(120_000)
    await heartbeat(t)
    assert.equal((await directMessage('fresh')).ok, false)
    assert.equal(notices().length, 0, 'one configured period of pending is ordinary latency')

    ctx.mock.timers.tick(120_000)
    await heartbeat(t)
    assert.equal((await directMessage('stale')).ok, false, 'the pending slot still suppresses the new wake')
    assert.equal(notices().length, 1, 'two configured periods without a verified check-in are visible')
    assert.equal((notices()[0].metadata as any).pendingSec, 240)
    assert.equal((notices()[0].metadata as any).requiredActor, 'operator')

    ctx.mock.timers.tick(120_000)
    await heartbeat(t)
    assert.equal((await directMessage('repeat')).ok, false)
    assert.equal(notices().length, 1, 'the same stuck slot is surfaced once')
    assert.equal(enters(t), 1, 'surfacing the slot never submits another prompt')
    assert.equal((t.db.raw().prepare('SELECT state FROM lead_wake_cadence').get() as any).state, 'pending',
      'surfacing the slot does not release it')

    await t.service.withMcpSession('recipient', undefined, 'sess-lead').workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
    assert.equal((await send(t, t.service.withMcpSession('next'), 'changed')).ok, true)
    assert.equal(enters(t), 2)
    ctx.mock.timers.tick(240_000)
    await heartbeat(t)
    assert.equal((await directMessage('next-stale')).ok, false)
    assert.equal(notices().length, 2, 'a new unacknowledged slot is surfaced again')
  } finally { await t.db.close() }
})

// Task 88e6a549 (20-21 Nov incident): a lead turn answered without workspace_my_work left the slot
// pending, and 475 later decisions over about seven hours were refused routine_lead_wake_unprocessed
// with nobody told. Past the expiry the wake is redelivered once; an expired redelivery notifies once.
test('an unacknowledged lead wake is redelivered once after the expiry, then notifies the operator once', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-pending-expiry', { livePane: true })
  const events: LiveEvent[] = []
  const unsubscribe = liveEventBus.subscribe(e => { if (e.type === 'lead.wake_unacknowledged' && e.workspaceId === t.lead.workspaceId) events.push(e) })
  const slot = () => t.db.raw().prepare('SELECT state, expiry_stage FROM lead_wake_cadence').get() as { state: string; expiry_stage: number }
  const minutes = async (n: number) => { ctx.mock.timers.tick(n * 60_000); await heartbeat(t) }
  const notices = () => expiryNotices(t)
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    assert.equal(enters(t), 1)

    await minutes(19)
    assert.equal((await send(t, t.service, 'before-expiry')).ok, false, 'inside the expiry the pending slot still dedupes')
    assert.equal(enters(t), 1)

    await minutes(1)
    assert.equal((await send(t, t.service, 'expired')).ok, true, 'the expired pending wake is redelivered as a fresh wake')
    assert.equal(enters(t), 2)
    assert.deepEqual(slot(), { state: 'pending', expiry_stage: 1 })
    assert.equal(events.length, 0, 'the first expiry redelivers instead of notifying')

    await minutes(10)
    assert.equal((await send(t, t.service, 'redelivered-fresh')).ok, false)
    assert.equal(events.length, 0)

    await minutes(10)
    assert.equal((await send(t, t.service, 'redelivered-expired')).ok, false, 'a second expiry never submits another prompt')
    assert.equal(enters(t), 2)
    assert.equal(events.length, 1, 'the expired redelivery raises one operator notification')
    assert.equal(events[0].payload.agentId, t.lead.id)
    assert.equal(events[0].payload.target, 'tns-codorq-rfd-lead:0.1')
    assert.equal(events[0].payload.pendingSec, 1200)
    assert.equal(notices().length, 1, 'the notice is also written durably for the operator')
    assert.deepEqual(slot(), { state: 'pending', expiry_stage: 3 })

    for (let i = 0; i < 3; i++) {
      await minutes(20)
      assert.equal((await send(t, t.service.withMcpSession(`cycle-${i}`), `cycle-${i}`)).ok, false)
    }
    assert.equal(events.length, 1, 'later supervision cycles and request services do not repeat it')
    assert.equal(notices().length, 1)
    assert.equal(enters(t), 2)

    await t.service.withMcpSession('recipient', undefined, 'sess-lead').workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
    assert.deepEqual(slot(), { state: 'acknowledged', expiry_stage: 0 }, 'a verified check-in resets the expiry state')
    assert.equal((await send(t, t.service.withMcpSession('next'), 'changed')).ok, true)
    assert.equal(enters(t), 3)
  } finally { unsubscribe(); await t.db.close() }
})

// Review finding 99f45f99: the claim must not be the only record of the notice. A scheduler that
// claimed it and stopped before writing anything leaves the notice owed, and a later cycle delivers it.
test('an expiry notice claimed by a scheduler that stopped before writing it is still delivered once', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-expiry-notice-restart', { livePane: true })
  const events: LiveEvent[] = []
  const unsubscribe = liveEventBus.subscribe(e => { if (e.type === 'lead.wake_unacknowledged' && e.workspaceId === t.lead.workspaceId) events.push(e) })
  const row = () => t.db.raw().prepare('SELECT token, delivery_started_at, expiry_stage FROM lead_wake_cadence').get() as { token: string; delivery_started_at: number; expiry_stage: number }
  const minutes = async (n: number) => { ctx.mock.timers.tick(n * 60_000); await heartbeat(t) }
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    await minutes(20)
    assert.equal((await send(t, t.service, 'expired')).ok, true)
    assert.equal(row().expiry_stage, 1)
    await minutes(20)

    const { token, delivery_started_at: deliveryStartedAt } = row()
    assert.ok(await claimLeadWakeExpiryNotice(t.db.getAdapter(), { workspaceId: t.lead.workspaceId, agentId: t.lead.id, sessionId: 'sess-lead' },
      { token, deliveryStartedAt: Number(deliveryStartedAt), now: Date.now(), pendingExpiryMs: 1_200_000, leaseMs: 60_000 }))
    assert.equal(row().expiry_stage, 2, 'the stopped scheduler left the notice owed')

    assert.equal((await send(t, t.service.withMcpSession('restarted'), 'inside-lease')).ok, false)
    assert.equal(events.length + expiryNotices(t).length, 0, 'the claim holder keeps its lease')

    await minutes(1)
    assert.equal((await send(t, t.service.withMcpSession('restarted'), 'after-lease')).ok, false)
    assert.equal(enters(t), 2, 'delivering the notice never submits another prompt')
    const [notice] = expiryNotices(t)
    assert.equal(expiryNotices(t).length, 1)
    const metadata = notice.metadata as Record<string, unknown>
    assert.equal(metadata.severity, 'high')
    assert.equal(metadata.agentId, t.lead.id)
    assert.equal(metadata.target, 'tns-codorq-rfd-lead:0.1')
    assert.equal(metadata.pendingSec, 1260)
    assert.match(notice.message, /tns-codorq-rfd-lead:0\.1.*21 min/)
    assert.equal(events.length, 1)
    assert.equal(row().expiry_stage, 3)

    for (let i = 0; i < 3; i++) {
      await minutes(20)
      assert.equal((await send(t, t.service.withMcpSession(`cycle-${i}`), `cycle-${i}`)).ok, false)
    }
    assert.equal(expiryNotices(t).length, 1)
    assert.equal(events.length, 1)
  } finally { unsubscribe(); await t.db.close() }
})

// Review finding ce454199: a holder that stalls past its lease must not write a second notice
// after the reclaiming holder wrote and settled it.
test('a stalled expiry notice holder resuming after a reclaim writes no second notice', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-expiry-notice-stale-writer', { livePane: true })
  const scope = { workspaceId: t.lead.workspaceId, agentId: t.lead.id, sessionId: 'sess-lead' }
  const row = () => t.db.raw().prepare('SELECT token, delivery_started_at, expiry_stage FROM lead_wake_cadence').get() as { token: string; delivery_started_at: number; expiry_stage: number }
  const minutes = async (n: number) => { ctx.mock.timers.tick(n * 60_000); await heartbeat(t) }
  const humanTopic = `workspace/${t.lead.workspaceId}/human`
  const deps = (t.service as any).conversationMessagesDeps()
  const write = (owner: string, text: string) => addMessageFencedAsync(deps, {
    sessionId: humanTopic, role: 'system', content: text, metadata: { kind: 'lead_wake_redelivery_unacknowledged', writer: text }
  }, settleLeadWakeExpiryNoticeFence(scope, { ...generation, owner }))
  let generation = { token: '', deliveryStartedAt: 0 }
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    await minutes(20)
    assert.equal((await send(t, t.service, 'expired')).ok, true)
    await minutes(20)
    generation = { token: row().token, deliveryStartedAt: Number(row().delivery_started_at) }
    const claim = () => claimLeadWakeExpiryNotice(t.db.getAdapter(), scope, { ...generation, now: Date.now(), pendingExpiryMs: 1_200_000, leaseMs: 60_000 })
    await (t.service as any).ensureControlTopicAsync(humanTopic, t.lead.workspaceId)

    const stalled = await claim()
    assert.ok(stalled)
    ctx.mock.timers.tick(60_000)
    const reclaimed = await claim()
    assert.ok(reclaimed && reclaimed !== stalled)
    assert.equal(await write(reclaimed, 'reclaimed'), true)
    assert.equal(row().expiry_stage, 3)
    assert.equal(await write(stalled, 'stalled'), false, 'the stalled holder resumes after the settlement and writes nothing')
    assert.deepEqual(expiryNotices(t).map(n => (n.metadata as Record<string, unknown>).writer), ['reclaimed'])

    for (let i = 0; i < 2; i++) {
      await minutes(20)
      assert.equal((await send(t, t.service.withMcpSession(`after-commit-${i}`), `after-commit-${i}`)).ok, false)
    }
    assert.equal(expiryNotices(t).length, 1, 'a settled notice is not rewritten by later cycles')
  } finally { await t.db.close() }
})

test('the expiry redelivery keeps the busy-pane and operator-draft guards', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-pending-expiry-guards', { livePane: true })
  const slot = () => t.db.raw().prepare('SELECT state, expiry_stage FROM lead_wake_cadence').get() as { state: string; expiry_stage: number }
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    assert.equal(enters(t), 1)

    ctx.mock.timers.tick(20 * 60_000)
    await heartbeat(t)
    t.pane.leadBusy = true
    assert.equal((await send(t, t.service, 'busy')).ok, false, 'a busy lead pane refuses the redelivery')
    t.pane.leadBusy = undefined
    t.pane.leadInput = true
    assert.equal((await send(t, t.service, 'draft')).ok, false, 'an operator draft refuses it as well')
    assert.equal(enters(t), 1, 'no prompt is submitted while a guard refuses')
    assert.equal(slot().state, 'attention', 'a refused redelivery is not left pending')

    t.pane.leadInput = undefined
    assert.equal((await send(t, t.service, 'idle-cooldown')).ok, false, 'the ordinary attention cooldown still applies')
    ctx.mock.timers.tick(120_000)
    await heartbeat(t)
    assert.equal((await send(t, t.service, 'idle')).ok, true, 'the idle pane then gets the wake through the ordinary path')
    assert.equal(enters(t), 2)
  } finally { await t.db.close() }
})

// Task 453939ce. The first wake deduped against a fresh delivery goes through the recovery of that
// delivery's inserted attempt rather than the plain dedupe, so with nothing in between it never
// surfaced the stale slot.
test('the first wake two periods after an unacknowledged delivery surfaces the slot through attempt recovery', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-stale-first-dedupe', { livePane: true })
  const notices = () => t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/human`, 50)
    .filter(row => (row.metadata as any)?.kind === 'lead_wake_pending_unacknowledged')
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    assert.equal(enters(t), 1)

    ctx.mock.timers.tick(240_000)
    await heartbeat(t)
    assert.equal((await send(t, t.service.withVerifiedActor(t.lead.id), 'channel-stale', { reason: 'channel_attention_direct_agent_audience' })).ok, false)
    assert.equal(notices().length, 1, 'the stale slot is surfaced by the first deduped wake')
    assert.equal(enters(t), 1, 'surfacing the slot never submits another prompt')
    assert.equal((t.db.raw().prepare('SELECT state FROM lead_wake_cadence').get() as any).state, 'pending',
      'surfacing the slot does not release it')
  } finally { await t.db.close() }
})


// Task 42ddb817 (6 Nov incident). A delivered lead wake left its slot pending; the next recovery
// proved the prompt gone from the exact idle composer and retired the attempt, but the slot stayed
// pending with no check-in left to arrive, so every later lead wake, including the QA handoff, was
// deduped until the operator stepped in. Only that proven outcome releases the slot, without an ACK.
// The terminal boundary is stubbed: real composer evidence is the existing recovery's own gate.
for (const [label, recovery, released] of [
  ['a consumed prompt releases the slot to attention and the next wake delivers once', 'inserted_generic_wake_consumed', true],
  ['a deferred recovery keeps the slot pending', 'inserted_generic_wake_recovery_deferred', false],
  ['an open acknowledgement window keeps the slot pending', 'wake_submission_ack_window_open', false]
] as const) {
  test(`stale lead wake recovery: ${label}`, async ctx => {
    ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
    const t = await setup(`ws-cadence-consumed-${recovery}`, { livePane: true, leadFamily: 'codex' })
    const slot = () => t.db.raw().prepare('SELECT * FROM lead_wake_cadence').get() as any
    try {
      assert.equal((await send(t, t.service, 'first')).ok, true)
      assert.equal(enters(t), 1)
      const delivered = slot()
      ctx.mock.timers.tick(240_000)
      await heartbeat(t)
      // A request service is its own instance; the stub replaces only its terminal boundary.
      const request = t.service.withVerifiedActor(t.lead.id) as any
      const recoveries: string[] = []
      request.sendWakeToBindingUnlockedAsync = async (input: any) => {
        recoveries.push(input.taskId)
        return { ok: false, reason: recovery }
      }
      assert.equal((await send(t, request, 'qa-handoff', { reason: 'channel_attention_direct_agent_audience' })).ok, false)
      assert.deepEqual(recoveries, ['workspace-event'], 'the deduped wake took the inserted-attempt recovery')
      assert.equal(enters(t), 1, 'the recovery itself writes nothing to the pane')
      const after = slot()
      assert.equal(after.state, released ? 'attention' : 'pending')
      assert.equal(after.token, delivered.token, 'no acknowledgement rotated the slot')
      assert.equal(Number(after.delivery_started_at), Number(delivered.delivery_started_at), 'delivery history is kept')

      if (released) {
        // The real recovery now sees the consumed composer and retires the attempt. Since 03991a4,
        // consumed input never authorizes a paste on that same retry; the following wake delivers.
        const retry = await send(t, t.service.withVerifiedActor(t.lead.id), 'qa-handoff-retry', { reason: 'channel_attention_direct_agent_audience' })
        assert.deepEqual(retry, { ok: false, reason: 'inserted_generic_wake_consumed' })
        assert.equal(enters(t), 1, 'the consumed retry writes nothing')
        ctx.mock.timers.tick(120_000)
        const next = await send(t, t.service.withVerifiedActor(t.lead.id), 'qa-handoff-next', { reason: 'channel_attention_direct_agent_audience' })
        assert.equal(next.ok, true)
        assert.equal(enters(t), 2)
        assert.equal(slot().state, 'pending', 'the new delivery owns a fresh pending slot')
      } else {
        // The lead is still working, so the real recovery defers as well.
        t.pane.leadBusy = true
        const next = await send(t, t.service.withVerifiedActor(t.lead.id), 'qa-handoff-retry', { reason: 'channel_attention_direct_agent_audience' })
        assert.equal(next.ok, false)
        assert.equal(enters(t), 1)
        assert.equal(slot().state, 'pending', 'still the original pending slot')
      }
    } finally { await t.db.close() }
  })
}

test('stale lead wake recovery: a check-in during the recovery wins over the consumed release', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-consumed-ack-race', { livePane: true, leadFamily: 'codex' })
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    ctx.mock.timers.tick(240_000)
    await heartbeat(t)
    const request = t.service.withVerifiedActor(t.lead.id) as any
    let recovered = false
    request.sendWakeToBindingUnlockedAsync = async () => {
      recovered = true
      await t.service.withMcpSession('recipient', undefined, 'sess-lead').workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
      return { ok: false, reason: 'inserted_generic_wake_consumed' }
    }
    assert.equal((await send(t, request, 'race', { reason: 'channel_attention_direct_agent_audience' })).ok, false)
    assert.equal(recovered, true, 'the deduped wake took the inserted-attempt recovery')
    assert.equal((t.db.raw().prepare('SELECT state FROM lead_wake_cadence').get() as any).state, 'acknowledged',
      'the rotated token fences the release')
  } finally { await t.db.close() }
})

test('observer, missing authority and mismatched sessions cannot acknowledge a recipient wake', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-verified-recipient', { livePane: true, leadFamily: 'codex' })
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    const original = async () => (await t.service.getAgentInstanceByIdAsync(t.lead.id))?.metadata?.wakeSubmission as any
    assert.equal((await original())?.state, 'inserted')
    const state = () => (t.db.raw().prepare('SELECT state FROM lead_wake_cadence').get() as { state: string }).state
    const observers = [
      { service: t.service.withMcpSession('unbound-observer'), options: { detail: 'compact' as const } },
      { service: t.service.withMcpSession('unbound-assertion'), options: { callerVerified: true } },
      { service: t.service.withMcpSession('other-recipient', undefined, 'sess-dev'), options: { callerVerified: true } },
      { service: t.service.withMcpSession('internal-reader', undefined, 'sess-lead'), options: { callerVerified: false } },
      { service: t.service.withMcpSession('omitted-verification', undefined, 'sess-lead'), options: {} }
    ]
    for (const observer of observers) {
      assert.equal((await observer.service.workspaceMyWork(t.lead.workspaceId, t.lead.id, 5, observer.options)).ok, true)
      assert.equal(state(), 'pending', 'only a positively authenticated exact recipient can acknowledge')
      assert.equal((await original())?.state, 'inserted', 'unverified and mismatched readers cannot retire a taskless attempt')
    }
    const recipient = t.service.withMcpSession('recipient', undefined, 'sess-lead')
    t.db.raw().prepare("UPDATE sessions SET status = 'detached' WHERE id = ?").run('sess-lead')
    await recipient.workspaceMyWork(t.lead.workspaceId, t.lead.id, 5, { callerVerified: true })
    assert.equal(state(), 'pending', 'a detached session cannot acknowledge')
    assert.equal((await original())?.state, 'inserted', 'a detached session cannot retire a taskless attempt')
    t.db.raw().prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run('sess-lead')
    t.db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('rotated-session', t.lead.id)
    await recipient.workspaceMyWork(t.lead.workspaceId, t.lead.id, 5, { callerVerified: true })
    assert.equal(state(), 'pending', 'a stale transport cannot acknowledge a rotated agent session')
    assert.equal((await original())?.state, 'inserted', 'a rotated session cannot retire a taskless attempt')
    t.db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('sess-lead', t.lead.id)
    await recipient.workspaceMyWork(t.lead.workspaceId, t.lead.id, 5, { callerVerified: true })
    assert.equal(state(), 'acknowledged', 'the exact current authenticated recipient acknowledges')
    assert.equal((await original())?.state, 'verified', 'the exact current recipient retires only its inserted attempt')
    assert.ok((await original())?.retiredAt)
    ctx.mock.timers.tick(120_000)
    assert.equal((await send(t, t.service, 'changed')).ok, true)
    assert.equal(enters(t), 2)
  } finally { await t.db.close() }
})

test('ordinary configured supervision period delivers an unchanged-state check-in after the first ACK', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_400_000_000 })
  const t = await setup('ws-first-period-review-repro', { livePane: true })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Strict configured period', paths: ['/tmp/ws-first-period-review-repro'],
      metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: 120 } })
    await (t.service as any).runIdleWakeTick()
    await tick(200)
    assert.equal(enters(t), 1, 'the initial eligible event wake is sent')
    await t.service.withMcpSession('period-recipient', undefined, 'sess-lead').workspaceMyWork(
      t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })

    ctx.mock.timers.tick(120_000)
    await heartbeat(t)
    await (t.service as any).runIdleWakeTick()
    await tick(200)
    assert.equal(enters(t), 2, 'the N-period check bypasses semantic novelty and event backoff')
  } finally { await tick(100); await t.db.close() }
})

test('delivered but unprocessed event wake does not reset the genuine inactivity watchdog', async ctx => {
  const start = 1_800_450_000_000
  ctx.mock.timers.enable({ apis: ['Date'], now: start })
  const t = await setup('ws-delivery-not-activity', { livePane: true })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Delivery is not activity', paths: ['/tmp/ws-delivery-not-activity'],
      metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: 120 } })
    await send(t, t.service, 'unprocessed-confirmed-event')
    assert.equal(enters(t), 1, 'the event wake was confirmed delivered')
    const scope = { workspace_id: t.lead.workspaceId }
    const before = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(scope.workspace_id) as any
    assert.equal(Number(before.last_activity_at), start)

    ctx.mock.timers.tick(240_000)
    await (t.s as any).runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    await tick(100)
    const after = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(scope.workspace_id) as any
    assert.equal(Boolean(after.pending_forced), true, 'two quiet periods force supervision despite the unprocessed delivered prompt')
    assert.equal(Number(after.last_activity_at), start, 'delivery did not advance the genuine-activity watermark')
    assert.equal(enters(t), 1, 'the exact pending prompt still prevents a duplicate terminal submission')
  } finally { await t.db.close() }
})

test('verified bound task activity advances the inactivity watchdog after check-in', async ctx => {
  const start = 1_800_475_000_000
  ctx.mock.timers.enable({ apis: ['Date'], now: start })
  const t = await setup('ws-bound-work-activity-watermark', { livePane: true })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Bound work activity', paths: ['/tmp/ws-bound-work-activity-watermark'], metadata: {
      routineLeadWakeEnabled: true, leadWakeIntervalSec: 120
    } })
    await (t.s as any).runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    ctx.mock.timers.tick(60_000)
    await (t.service as any).touchLivenessAsync('sess-lead', undefined, true)
    const lead = await t.service.getAgentInstanceByIdAsync(t.lead.id)
    assert.equal(Date.parse(String(lead?.metadata?.lastWorkActivityAt ?? '')), start + 60_000)

    await (t.s as any).runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    let row = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    assert.equal(Number(row.last_activity_at), start + 60_000,
      'the verified bound work timestamp becomes the genuine-activity watermark')
    assert.equal(Number(row.next_due_at), start + 180_000,
      'genuine work starts a full quiet interval after that activity')

    ctx.mock.timers.tick(180_000)
    await (t.s as any).runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    row = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    assert.equal(Boolean(row.pending_forced), false,
      'no forced escalation occurs before two periods from the bound work activity')

    ctx.mock.timers.tick(60_000)
    await (t.s as any).runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    row = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    assert.equal(Boolean(row.pending_forced), true,
      'the forced watchdog becomes due at two periods from genuine bound activity')
  } finally { await t.db.close() }
})

test('dedicated lead deadline callback dispatches configured intervals while the full scan is stuck', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_800_500_000_000 })
  const t = await setup('ws-deadline-dispatch-anchor', { wakeIdleIntervalMs: 30_000 })
  const intervals = [120, 180, 1200]
  const workspaceIds: string[] = []
  let releaseIdleScan!: () => void
  const idleScan = new Promise<void>(resolve => { releaseIdleScan = resolve })
  try {
    for (const interval of intervals) {
      const workspaceId = `ws-deadline-${interval}`
      workspaceIds.push(workspaceId)
      t.service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`], metadata: {
        routineLeadWakeEnabled: true, leadWakeIntervalSec: interval
      } })
      const lead = await t.service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['lead'], sessionId: `sess-${interval}` })
      await t.service.setWorkspaceLeadAsync({ workspaceId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    }
    const changedWorkspaceId = 'ws-deadline-config-change'
    t.service.upsertWorkspace({ id: changedWorkspaceId, title: changedWorkspaceId, paths: [`/tmp/${changedWorkspaceId}`], metadata: {
      routineLeadWakeEnabled: true, leadWakeIntervalSec: 120
    } })
    const changedLead = await t.service.registerAgentInstance({ workspaceId: changedWorkspaceId, family: 'codex', roles: ['lead'], sessionId: 'sess-config-change' })
    await t.service.setWorkspaceLeadAsync({ workspaceId: changedWorkspaceId, agentId: changedLead.id,
      actorAgentId: changedLead.id, trigger: 'manual', leadState: 'locked' })
    const service = t.service as any
    service.runReaperTick = async () => undefined
    service.runIdleWakeTick = () => idleScan
    service.startBackgroundTimers()

    const advanceTo = async (deadline: number) => {
      while (Date.now() < deadline) {
        ctx.mock.timers.tick(Math.min(10_000, deadline - Date.now()))
        await tick(0)
      }
      await tick(20)
    }
    await advanceTo(Date.now() + 10_000)
    const rowFor = (workspaceId: string) => t.db.raw().prepare(
      'SELECT * FROM lead_wake_supervision WHERE workspace_id = ?'
    ).get(workspaceId) as any
    const anchors = workspaceIds.map((id) => Number(rowFor(id).next_due_at))
    const changeAnchor = Number(rowFor(changedWorkspaceId).next_due_at)
    assert.deepEqual(workspaceIds.map((id) => Number(rowFor(id).interval_sec)), intervals)
    t.service.upsertWorkspace({ id: changedWorkspaceId, title: changedWorkspaceId, paths: [`/tmp/${changedWorkspaceId}`], metadata: {
      routineLeadWakeEnabled: true, leadWakeIntervalSec: 180
    } })
    await advanceTo(Date.now() + 10_000)
    assert.equal(Number(rowFor(changedWorkspaceId).interval_sec), 180, 'setting changes apply on the next dispatcher pass')
    assert.equal(Number(rowFor(changedWorkspaceId).next_due_at), changeAnchor - 120_000 + 180_000,
      'the updated period is recalculated from the prior delivery/schedule anchor')

    for (let index = 0; index < intervals.length; index++) {
      await advanceTo(anchors[index] + 1)
      assert.equal(Number(rowFor(workspaceIds[index]).periods_scheduled), 1,
        `${intervals[index]}s deadline is dispatched independently of the blocked full scan`)
      if (intervals[index] === 180) {
        assert.equal(Number(rowFor(changedWorkspaceId).periods_scheduled), 1,
          'the changed deadline dispatches at the new 180-second interval')
      }
    }
  } finally {
    releaseIdleScan()
    await t.service.close()
    await t.db.close()
  }
})

test('ordinary due period retries after a busy lead becomes idle at the next dispatcher tick', async ctx => {
  const start = 1_800_525_000_000
  ctx.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start })
  const t = await setup('ws-period-busy-retry', { livePane: true, wakeIdleIntervalMs: 30_000 })
  let releaseIdleScan!: () => void
  const idleScan = new Promise<void>(resolve => { releaseIdleScan = resolve })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Retry a deferred period', paths: ['/tmp/ws-period-busy-retry'], metadata: {
      routineLeadWakeEnabled: true, leadWakeIntervalSec: 120
    } })
    const service = t.service as any
    service.runReaperTick = async () => undefined
    service.runIdleWakeTick = () => idleScan
    await service.runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    service.startBackgroundTimers()
    t.pane.busy = true

    const advanceTo = async (deadline: number) => {
      while (Date.now() < deadline) {
        ctx.mock.timers.tick(Math.min(10_000, deadline - Date.now()))
        await tick(0)
      }
      await tick(100)
    }
    await advanceTo(start + 120_000)
    const pending = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?')
      .get(t.lead.workspaceId) as any
    assert.equal(Number(pending.pending_period_at), start + 120_000)
    assert.equal(enters(t), 0, 'busy lead receives no terminal submission')

    t.pane.busy = false
    await advanceTo(start + 130_000)
    assert.equal(enters(t), 1, 'the pending period retries after the lead becomes idle, before the two-period watchdog')
  } finally {
    releaseIdleScan()
    await t.service.close()
    await t.db.close()
  }
})

test('zero full-scan interval disables the independent lead deadline timer too', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_800_550_000_000 })
  const t = await setup('ws-deadline-disabled', { wakeIdleIntervalMs: 0 })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Disabled scheduler', paths: ['/tmp/ws-deadline-disabled'], metadata: {
      routineLeadWakeEnabled: true, leadWakeIntervalSec: 120
    } })
    const service = t.service as any
    service.runReaperTick = async () => undefined
    service.startBackgroundTimers()
    assert.equal(service.leadSupervisionTimer, undefined)
    ctx.mock.timers.tick(240_000)
    await tick(20)
    assert.equal((t.db.raw().prepare('SELECT COUNT(*) AS n FROM lead_wake_supervision WHERE workspace_id = ?')
      .get(t.lead.workspaceId) as { n: number }).n, 0)
  } finally { await t.service.close(); await t.db.close() }
})

test('intentional family and provider quota holds stay quiet before forced supervision is armed', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_600_000_000 })
  const t = await setup('ws-supervision-held', { livePane: true })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Held lead', paths: ['/tmp/ws-supervision-held'], metadata: {
      routineLeadWakeEnabled: true,
      leadWakeIntervalSec: 120,
      capacitySuppressions: {
        [`agent:${t.lead.id}`]: {
          active: true, scope: 'agent', family: t.lead.family, provider: 'test-provider', kind: 'quota',
          reason: 'operator-held quota', detectedAt: new Date(Date.now()).toISOString(), fingerprint: 'test-quota-hold',
          sourceClass: 'provider_error_line', nextRetryAt: new Date(Date.now() + 3_600_000).toISOString()
        }
      }
    } })
    await (t.s as any).runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    assert.equal((t.db.raw().prepare('SELECT COUNT(*) AS n FROM lead_wake_supervision WHERE workspace_id = ?')
      .get(t.lead.workspaceId) as { n: number }).n, 0, 'quota hold does not schedule forced-delivery escalation')

    await t.service.setWorkspaceAgentFamilyPolicyAsync({ workspaceId: t.lead.workspaceId, family: 'claude', mode: 'disabled' })
    t.db.raw().prepare("UPDATE workspaces SET metadata_json = json_remove(metadata_json, '$.capacitySuppressions') WHERE id = ?")
      .run(t.lead.workspaceId)
    t.s.invalidateCaches(t.lead.workspaceId)
    await (t.s as any).runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    assert.equal((t.db.raw().prepare('SELECT COUNT(*) AS n FROM lead_wake_supervision WHERE workspace_id = ?')
      .get(t.lead.workspaceId) as { n: number }).n, 0, 'disabled family remains quiet until policy resumes')
    assert.equal(t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/human`, 50)
      .some(row => (row.metadata as any)?.kind === 'lead_supervision_delivery_blocked'), false)
  } finally { await t.db.close() }
})

// Task c6326be3: lead381 stayed silent for hours because two approvals executed through chat
// consent were never resolved, so the waiting_for_human mirror silenced every supervision period.
async function humanWaitSetup(ctx: TestContext, wsId: string, start: number) {
  ctx.mock.timers.enable({ apis: ['Date'], now: start })
  const t = await setup(wsId, { livePane: true })
  t.service.upsertWorkspace({ id: t.lead.workspaceId, title: wsId, paths: [`/tmp/${wsId}`],
    metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: 120 } })
  t.s.getDispatchableAgentsAsync = async () => ({ dispatchable: [], diagnostics: [] })
  const period = async () => { await t.s.runLeadSupervisionPeriodAsync(t.lead.workspaceId); await tick(200) }
  const supervisionRow = () => t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
  // Names the exact gate when a due period is not delivered.
  const why = () => JSON.stringify({ decision: t.s.leadWakeLastDecision.get(t.key),
    scheduler: t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/scheduler`, 20).slice(-5).map((row) => row.message) })
  return { t, period, supervisionRow, why }
}

test('a current operator approval wait stays quiet until genuine lead work shows the lead is not blocked on it', async ctx => {
  const { t, period, supervisionRow, why } = await humanWaitSetup(ctx, 'ws-supervision-pending-wait', 1_800_700_000_000)
  try {
    const approval = await t.service.createApprovalRequestAsync({ workspaceId: t.lead.workspaceId, sessionId: 'sess-lead',
      agentId: t.lead.id, requestType: 'remote_push', description: 'Publish exact candidate' })
    await period()
    ctx.mock.timers.tick(240_000)
    await heartbeat(t)
    await period()
    assert.equal(supervisionRow(), undefined, 'a fresh pending approval wait stays quiet; a runtime heartbeat is not genuine work')
    assert.equal(enters(t), 0)

    workAt(t, Date.now())
    await period()
    ctx.mock.timers.tick(120_000)
    await period()
    assert.equal(enters(t), 1, `genuine lead work after the wait began re-enables idle supervision with no dispatchable agent: ${why()}`)
    assert.equal((await t.service.getApprovalRequestByIdAsync(approval.id))?.status, 'pending', 'the approval is not resolved or claimed executed')
    assert.equal((await t.service.getAgentInstanceByIdAsync(t.lead.id))?.metadata?.activityState, 'waiting_for_human')
  } finally { await tick(100); await t.db.close() }
})

test('an approval decided without clearing the waiting_for_human mirror cannot silence supervision', async ctx => {
  const { t, period, why } = await humanWaitSetup(ctx, 'ws-supervision-stale-wait', 1_800_710_000_000)
  try {
    const approval = await t.service.createApprovalRequestAsync({ workspaceId: t.lead.workspaceId, sessionId: 'sess-lead',
      agentId: t.lead.id, requestType: 'remote_push', description: 'Publish exact candidate' })
    t.db.raw().prepare("UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?").run(new Date().toISOString(), approval.id)
    await period()
    ctx.mock.timers.tick(120_000)
    await period()
    assert.equal(enters(t), 1, `a stale mirror of a decided approval no longer suppresses the period or its send: ${why()}`)
    assert.equal((await t.service.getApprovalRequestByIdAsync(approval.id))?.status, 'approved', 'the decided approval is not rewritten')
    assert.equal((await t.service.getAgentInstanceByIdAsync(t.lead.id))?.metadata?.activityState, 'waiting_for_human',
      'supervision does not rewrite agent state')
  } finally { await tick(100); await t.db.close() }
})

test('a due supervision period recovers a missing lead binding from the exact live session and delivers', async ctx => {
  const { t, period, supervisionRow } = await humanWaitSetup(ctx, 'ws-supervision-missing-binding', 1_800_720_000_000)
  try {
    await period()
    t.db.raw().prepare('DELETE FROM terminal_bindings WHERE agent_id = ?').run(t.lead.id)
    t.s.invalidateCaches(t.lead.workspaceId)
    ctx.mock.timers.tick(120_000)
    await period()
    assert.equal(enters(t), 1, 'the missing binding is not where the due period ends')
    assert.equal(supervisionRow().pending_period_at, null)
    const binding = await t.service.getTerminalBinding(t.lead.id, t.lead.workspaceId)
    assert.equal(binding?.tmuxPaneId, '%920001', 'the binding is re-proven at the session pane')
  } finally { await tick(100); await t.db.close() }
})

test('a recycled pane id without the lead process keeps the period pending and escalates when forced', async ctx => {
  const { t, period, supervisionRow } = await humanWaitSetup(ctx, 'ws-supervision-recycled-pane', 1_800_730_000_000)
  try {
    await period()
    t.db.raw().prepare('DELETE FROM terminal_bindings WHERE agent_id = ?').run(t.lead.id)
    // A recycled pane id means the lead's own process is gone and another CLI now owns the pane.
    t.db.raw().prepare("UPDATE sessions SET pid = 999999, metadata_json = json_set(metadata_json, '$.primaryPaneId', '%920002') WHERE id = 'sess-lead'").run()
    t.s.invalidateCaches(t.lead.workspaceId)
    ctx.mock.timers.tick(120_000)
    await period()
    assert.equal(enters(t), 0, 'a numeric pane alone never recovers identity')
    assert.equal(await t.service.getTerminalBinding(t.lead.id, t.lead.workspaceId), null)
    assert.notEqual(supervisionRow().pending_period_at, null, 'the intent stays pending for a bounded retry')

    ctx.mock.timers.tick(120_000)
    await period()
    assert.equal(enters(t), 0)
    assert.equal(t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/human`, 50)
      .some(row => (row.metadata as any)?.kind === 'lead_supervision_delivery_blocked'), true, 'the forced period is visible to the operator')
  } finally { await tick(100); await t.db.close() }
})

// The transport boundary is synthetic: this regression proves that the dedicated timer and
// durable forced intent retry a deferred result, not that any real pane received a key.
test('dedicated supervision retries a deferred inserted recovery on later forced periods without treating escalation as delivery', async ctx => {
  const start = 1_800_800_000_000
  ctx.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start })
  const t = await setup('ws-forced-inserted-recovery', { livePane: true, wakeIdleIntervalMs: 30_000 })
  const service = t.service as any
  const attempts: Array<{ periodAt: number; forced: boolean; taskId: string }> = []
  const decisions: Array<{ event: string; data: Record<string, unknown> }> = []
  let releaseIdleScan!: () => void
  const idleScan = new Promise<void>(resolve => { releaseIdleScan = resolve })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Deferred inserted recovery', paths: ['/tmp/ws-forced-inserted-recovery'],
      metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: 120 } })
    service.runReaperTick = async () => undefined
    service.runIdleWakeTick = () => idleScan
    service.logSchedulerDiagnostic = (_level: string, event: string, data: Record<string, unknown>) => decisions.push({ event, data })
    service.sendWakeToBindingUnlockedAsync = async (input: any) => {
      assert.equal(await service.getTaskByIdAsync(input.taskId), null, 'the inserted recovery has no task row')
      attempts.push({ periodAt: input.routineLeadSupervisionPeriodAt, forced: input.routineLeadForce, taskId: input.taskId })
      return { ok: false, reason: 'inserted_generic_wake_recovery_deferred' }
    }
    await service.runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    service.startBackgroundTimers()
    // Advancing Date+setInterval together makes the first dispatcher continuation see a
    // two-period quiet lead; the full idle scan never completes during this test.
    ctx.mock.timers.tick(240_000)
    await tick(100)
    const row = () => t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    const first = row()
    assert.equal(Boolean(first.pending_forced), true)
    assert.notEqual(first.pending_period_at, null)
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0].forced, true)
    assert.equal(enters(t), 0)
    assert.equal(t.outcome(), 'delivery_failed')
    assert.equal(service.leadWakeLastDecision.get(t.key).reason, 'delivery refused (inserted_generic_wake_recovery_deferred)')
    assert.equal(Number(first.last_escalated_period_at), Number(first.pending_period_at))

    ctx.mock.timers.tick(120_000)
    await tick(100)
    const later = row()
    assert.equal(attempts.length, 2, 'escalation must not suppress the next dedicated forced decision')
    assert.equal(Number(later.pending_period_at), Number(first.pending_period_at))
    assert.equal(Boolean(later.pending_forced), true)
    assert.ok(Number(later.periods_scheduled) > Number(first.periods_scheduled))
    assert.equal(enters(t), 0, 'neither a deferred result nor an escalation authorizes terminal input')
    const delivery = decisions.filter(x => x.event === 'lead-supervision-delivery-decision')
    assert.equal(delivery.length, 2)
    assert.equal(delivery.every(x => x.data.outcome === 'delivery_failed' && x.data.refusal === 'inserted_generic_wake_recovery_deferred'), true)
    assert.equal(JSON.stringify(decisions).includes('operator draft'), false)
  } finally {
    releaseIdleScan()
    await t.service.close()
    await t.db.close()
  }
})

// Startup configuration evidence must not depend on a timer having been installed.
test('supervision startup reports each configuration gate without installing a disabled dispatcher', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_800_810_000_000 })
  const cases = [
    { backgroundTimersDisabled: true, schedulerDisabled: false, wakeIdleIntervalMs: 10_000, reason: 'background_timers_disabled' },
    { backgroundTimersDisabled: false, schedulerDisabled: true, wakeIdleIntervalMs: 10_000, reason: 'scheduler_disabled' },
    { backgroundTimersDisabled: false, schedulerDisabled: false, wakeIdleIntervalMs: 0, reason: 'idle_interval_nonpositive' },
    { backgroundTimersDisabled: false, schedulerDisabled: false, wakeIdleIntervalMs: 10_000, reason: 'installed' },
    { backgroundTimersDisabled: false, schedulerDisabled: false, wakeIdleIntervalMs: 10_000, reason: 'already_installed' }
  ]
  for (const [index, input] of cases.entries()) {
    const t = await setup(`ws-startup-gate-${index}`, { wakeIdleIntervalMs: input.wakeIdleIntervalMs })
    const service = t.service as any
    const records: Array<Record<string, unknown>> = []
    try {
      Object.assign(service.options, { backgroundTimersDisabled: input.backgroundTimersDisabled, schedulerDisabled: input.schedulerDisabled })
      service.logSchedulerDiagnostic = (_level: string, event: string, data: Record<string, unknown>) => {
        if (event === 'lead-supervision-dispatcher-decision') records.push(data)
      }
      if (input.reason === 'already_installed') service.leadSupervisionTimer = setInterval(() => {}, 60_000)
      service.startBackgroundTimers()
      assert.deepEqual(records.map(x => x.reason), [input.reason])
      assert.equal(Boolean(service.leadSupervisionTimer), input.reason === 'installed' || input.reason === 'already_installed')
      assert.equal(enters(t), 0, 'a startup diagnostic must not submit a wake')
    } finally { await t.service.close(); await t.db.close() }
  }
})
