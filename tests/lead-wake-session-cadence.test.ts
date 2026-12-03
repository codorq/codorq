process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { taskMirrorPath } from '../src/core/task-file-mirror.js'
import { recordLeadCompletionInTransactionSync } from '../src/core/lead-completions.js'
import { addMessageFencedAsync } from '../src/core/conversation-messages.js'
import { HOLD, NAG, enters, expiryNotices, heartbeat, send, setup, tick, workAt, type LeadFamily } from './support/lead-wake-session-cadence-fixture.js'

test('scheduled lead supervision survives unchanged idle state and default keepalive sweeps', async ctx => {
  const start = 1_800_200_000_000
  ctx.mock.timers.enable({ apis: ['Date'], now: start })
  const t = await setup('ws-periodic-supervision', { livePane: true })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Configured cadence', paths: ['/tmp/ws-periodic-supervision'],
      metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: 120 } })
    const runTick = () => (t.service as any).runIdleWakeTick()

    await runTick()
    assert.equal(enters(t), 0, 'the initial tick anchors the durable schedule')
    t.pane.busy = true
    ctx.mock.timers.tick(120_000)
    await runTick()
    assert.equal(enters(t), 0, 'a busy lead receives no pasted prompt')
    const pending = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    assert.equal(Number(pending.pending_period_at), start + 120_000, 'busy delivery leaves the due intent pending')
    assert.equal(Number(pending.next_due_at), start + 240_000)

    ctx.mock.timers.tick(120_000)
    await runTick()
    assert.equal(enters(t), 0, 'the forced watchdog still respects a busy pane')
    const pendingForced = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    assert.equal(Number(pendingForced.pending_period_at), start + 120_000)
    assert.equal(Boolean(pendingForced.pending_forced), true)
    assert.equal(Number(pendingForced.last_activity_at), start, 'periodic delivery is not genuine activity')
    assert.equal(t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/human`, 50)
      .some(row => (row.metadata as any)?.kind === 'lead_supervision_delivery_blocked'), true,
    'a forced check blocked by a busy lead is visible')

    t.pane.busy = false
    t.pane.input = true
    await runTick()
    assert.equal(enters(t), 0, 'an operator draft still blocks paste and Enter')
    t.pane.input = false
    await runTick()
    await tick(200)
    assert.equal(enters(t), 1, 'the same due intent redrives once the lead is idle')
    const delivered = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    assert.equal(delivered.pending_period_at, null)

    const recipient = t.service.withMcpSession('supervision-recipient', undefined, 'sess-lead')
    await recipient.workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
    const checkedIn = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    assert.equal(Number(checkedIn.last_activity_at), Date.now(), 'the verified recipient check-in reanchors the interval')
    assert.equal(Number(checkedIn.next_due_at), Date.now() + 120_000)

    const genuineActivityAt = Number(checkedIn.last_activity_at)
    ctx.mock.timers.tick(120_000)
    await send(t, t.service, 'confirmed-event-reanchor')
    const eventReanchor = t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
    assert.equal(Number(eventReanchor.last_activity_at), genuineActivityAt, 'a confirmed event wake does not count as genuine activity')
    assert.equal(Number(eventReanchor.next_due_at), Date.now() + 120_000)
  } finally { await t.db.close() }
})



test('MCP request services share the lead delivery floor', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-request', { livePane: true })
  try {
    const a = t.service.withMcpSession('request-a') as any
    const b = t.service.withMcpSession('request-b') as any
    await a.flushLeadWakeAsync(t.lead.workspaceId, [NAG])
    assert.equal(t.rows('Scheduler wake sent'), 1)
    ctx.mock.timers.tick(12_000)
    await b.flushLeadWakeAsync(t.lead.workspaceId, [NAG])
    assert.equal(t.rows('Scheduler wake sent'), 1, 'a fresh request must not reset the lead cooldown or pending wake')
  } finally { await t.db.close() }
})

test('an acknowledged lead wake retries an unchanged review stall after the cooldown', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-acknowledged-review-stall-retry', { livePane: true })
  const slot = () => t.db.raw().prepare('SELECT state, delivery_fingerprint FROM lead_wake_cadence WHERE workspace_id = ?')
    .get(t.lead.workspaceId) as { state: string; delivery_fingerprint: string }
  try {
    const task = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Review pending source', status: 'ready',
      metadata: { workspaceId: t.lead.workspaceId, requiredRoles: ['reviewer'], acceptanceCriteria: ['Review source'], testPlan: ['Verify source'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(task.id)
    await t.flush()
    assert.equal(enters(t), 1)
    const fingerprint = slot().delivery_fingerprint
    await t.service.withMcpSession('retry-stall-recipient', undefined, 'sess-lead')
      .workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
    assert.deepEqual(slot(), { state: 'acknowledged', delivery_fingerprint: fingerprint })
    ctx.mock.timers.tick(120_000)
    await t.flush()
    assert.equal(enters(t), 2)
    assert.deepEqual(slot(), { state: 'pending', delivery_fingerprint: fingerprint })
    assert.equal((await t.service.getTaskByIdAsync(task.id))?.status, 'ready_for_review')
  } finally { await tick(100); await t.db.close() }
})

test('disposing a completion leaves an independent review stall eligible for a later wake', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-disposed-completion-pending-review', { livePane: true })
  const workspaceId = t.lead.workspaceId
  const recipient = t.service.withMcpSession('mixed-handoff-recipient', undefined, 'sess-lead')
  try {
    const review = t.service.createTask({ listId: `work::workspace-${workspaceId}`, title: 'Review pending source', status: 'ready',
      metadata: { workspaceId, requiredRoles: ['reviewer'], acceptanceCriteria: ['Review source'], testPlan: ['Verify source'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(review.id)
    const handoff = t.service.createTask({ listId: `work::workspace-${workspaceId}`, title: 'Completed QA report', status: 'draft',
      metadata: { workspaceId, completionPolicy: 'non_git' } })
    t.db.raw().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(handoff.id)
    recordLeadCompletionInTransactionSync(t.db.raw(), workspaceId, handoff.id, new Date().toISOString())
    await t.s.flushLeadWakeAsync(workspaceId, ['Lead handoffs and notices await explicit disposition'])
    assert.equal(enters(t), 1)
    const queue = await recipient.workspaceMyWork(workspaceId, t.lead.id, 10, { callerVerified: true, detail: 'full', cursor: 'full' })
    assert.ok(queue.ok)
    const eventId = queue.channelAttention.find(row => row.completionEventId)?.completionEventId
    assert.ok(eventId)
    const disposition = await recipient.workspaceMyWork(workspaceId, t.lead.id, 10, {
      callerVerified: true, cursor: 'full', detail: 'full', acknowledgeCursor: queue.nextCursor,
      acknowledgeLeadCompletionEventIds: [eventId]
    })
    assert.ok(disposition.ok)
    assert.ok(disposition.channelAttention.every(row => row.completionEventId !== eventId))
    assert.equal(await t.s.hasPendingLeadReminderAsync(workspaceId, t.lead), false, JSON.stringify(disposition.inbox?.items))
    const afterDisposition = enters(t)
    ctx.mock.timers.tick(120_000)
    await t.s.flushLeadWakeAsync(workspaceId, ['Lead handoffs and notices await explicit disposition'])
    assert.equal(enters(t), afterDisposition, 'disposition ends reminders for the completion')
    await t.flush()
    assert.equal(enters(t), afterDisposition + 1, 'the pending review still wakes the lead')
  } finally { await tick(100); await t.db.close() }
})

test('an acknowledged lead wake honors the retry guards with unchanged owned work', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-acknowledged-lead-wake-retry', { livePane: true })
  const slot = () => t.db.raw().prepare('SELECT state, delivery_fingerprint FROM lead_wake_cadence WHERE workspace_id = ?')
    .get(t.lead.workspaceId) as { state: string; delivery_fingerprint: string }
  const flush = (service = t.service) => (service as any).flushLeadWakeAsync(
    t.lead.workspaceId, ['Workspace stall needs lead action'], undefined, undefined, undefined, true)
  const checkIn = () => t.service.withMcpSession('retry-recipient', undefined, 'sess-lead')
    .workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
  try {
    const task = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Lead backlog checkpoint', status: 'ready',
      metadata: { workspaceId: t.lead.workspaceId, assignedAgentId: t.lead.id, requiredRoles: ['lead'], kind: 'ready_backlog_checkpoint',
        acceptanceCriteria: ['Route the backlog'], testPlan: ['Verify the next eligible task'] } })
    await flush()
    assert.equal(enters(t), 1)
    const fingerprint = slot().delivery_fingerprint
    await checkIn()
    assert.deepEqual(slot(), { state: 'acknowledged', delivery_fingerprint: fingerprint })
    ctx.mock.timers.tick(119_999)
    await flush()
    assert.equal(enters(t), 1, 'check-in does not bypass the cooldown')
    ctx.mock.timers.tick(1)
    workAt(t, Date.now())
    await flush()
    assert.equal(enters(t), 1, 'recent work defers another wake')
    ctx.mock.timers.tick(120_000)
    t.pane.busy = true
    await flush()
    assert.equal(enters(t), 1, 'a visibly busy lead remains undisturbed')
    t.pane.busy = false
    const pastes = () => t.calls.filter(call => call[0] === 'paste-buffer').length
    const initialPastes = pastes()
    t.pane.input = true
    await flush()
    assert.equal(pastes(), initialPastes, 'operator input blocks the retry before paste')
    assert.equal(slot().state, 'acknowledged', 'a pre-write refusal leaves the acknowledged cause retryable')
    t.pane.input = false
    ctx.mock.timers.tick(120_000)
    await Promise.all([flush(), flush(t.service.withMcpSession('retry-fresh-request'))])
    assert.equal(enters(t), 2, 'the durable acknowledged generation permits one pending delivery')
    assert.deepEqual(slot(), { state: 'pending', delivery_fingerprint: fingerprint })
    assert.equal((await t.service.getTaskByIdAsync(task.id))?.status, 'ready')
    ctx.mock.timers.tick(120_000)
    await flush()
    assert.equal(enters(t), 2, 'another tick cannot duplicate an unacknowledged retry')
    await checkIn()
    t.db.raw().prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(task.id)
    t.db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(t.dev.id)
    t.s.invalidateCaches(t.lead.workspaceId)
    ctx.mock.timers.tick(240_000)
    await flush()
    assert.equal(enters(t), 2, 'an empty actionable queue does not retry')
  } finally { await tick(100); await t.db.close() }
})

test('a held lead assignment cannot hide an independent review stall after acknowledgement', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-acknowledged-review-with-held-checkpoint', { livePane: true })
  const workspaceId = t.lead.workspaceId
  const slot = () => t.db.raw().prepare('SELECT state, delivery_fingerprint FROM lead_wake_cadence WHERE workspace_id = ?')
    .get(workspaceId) as { state: string; delivery_fingerprint: string }
  try {
    const held = t.service.createTask({ listId: `work::workspace-${workspaceId}`, title: 'Held lead backlog checkpoint', status: 'ready',
      metadata: { workspaceId, requiredRoles: ['lead'], kind: 'ready_backlog_checkpoint',
        acceptanceCriteria: ['Route approved work'], testPlan: ['Read operator decision'] } })
    t.db.raw().prepare("UPDATE tasks SET metadata_json = json_set(metadata_json, '$.assignedAgentId', ?, '$.waitingForHumanReason', 'Operator decision') WHERE id = ?")
      .run(t.lead.id, held.id)
    const review = t.service.createTask({ listId: `work::workspace-${workspaceId}`, title: 'Independent stalled review', status: 'ready',
      metadata: { workspaceId, requiredRoles: ['reviewer'], acceptanceCriteria: ['Review source'], testPlan: ['Verify source'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(review.id)
    t.s.invalidateCaches(workspaceId)
    await t.flush()
    assert.equal(enters(t), 1)
    const fingerprint = slot().delivery_fingerprint
    const recipient = t.service.withMcpSession('mixed-retry-recipient', undefined, 'sess-lead')
    await recipient.workspaceMyWork(workspaceId, t.lead.id, 10, { callerVerified: true })
    assert.equal(slot().state, 'acknowledged')
    ctx.mock.timers.tick(120_000)
    await t.flush()
    assert.equal(enters(t), 2, 'the independent review stall remains eligible even with an operator-held lead assignment')
    assert.deepEqual(slot(), { state: 'pending', delivery_fingerprint: fingerprint }, 'the retry is for the unchanged stall')
    assert.equal((await t.service.getTaskByIdAsync(review.id))?.status, 'ready_for_review')
  } finally { await tick(100); await t.db.close() }
})

test('an acknowledged wake cannot retry solely for an operator-held task', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-acknowledged-lead-wake-held', { livePane: true })
  try {
    const task = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Lead backlog checkpoint', status: 'ready',
      metadata: { workspaceId: t.lead.workspaceId, assignedAgentId: t.lead.id, requiredRoles: ['lead'], kind: 'ready_backlog_checkpoint',
        acceptanceCriteria: ['Route the backlog'], testPlan: ['Verify the next eligible task'] } })
    await t.flush()
    assert.equal(enters(t), 1)
    await t.service.withMcpSession('retry-held-recipient', undefined, 'sess-lead')
      .workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
    t.db.raw().prepare("UPDATE tasks SET metadata_json = json_set(metadata_json, '$.waitingForHumanReason', 'Operator decision') WHERE id = ?")
      .run(task.id)
    t.s.invalidateCaches(t.lead.workspaceId)
    ctx.mock.timers.tick(240_000)
    const fresh = t.service.withMcpSession('retry-held-fresh') as any
    await fresh.flushLeadWakeAsync(t.lead.workspaceId, [NAG], undefined, undefined, undefined, true)
    assert.equal(enters(t), 1, 'the unchanged projection is not eligibility for a new wake')
  } finally { await tick(100); await t.db.close() }
})

test('completed handoffs get one idle reminder until their exact dispositions are acknowledged', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-lead-completion-reminder', { livePane: true })
  const workspaceId = t.lead.workspaceId
  const recipient = t.service.withMcpSession('completion-recipient', undefined, 'sess-lead')
  const checkIn = (options: { acknowledgeCursor?: string; acknowledgeLeadCompletionEventIds?: number[] } = {}) =>
    recipient.workspaceMyWork(workspaceId, t.lead.id, 1, { ...options, callerVerified: true, detail: 'full', cursor: 'full' })
  const flush = (service = t.service) =>
    (service as any).flushLeadWakeAsync(workspaceId, ['Lead handoffs and notices await explicit disposition'])
  const completionIds = async () => {
    const result = await checkIn()
    assert.ok(result.ok)
    return result.channelAttention.flatMap(row => row.completionEventId ?? [])
  }
  try {
    for (const title of ['Completed QA estimate', 'Completed QA follow-up']) {
      const task = t.service.createTask({ listId: `work::workspace-${workspaceId}`, title, status: 'draft',
        metadata: { workspaceId, completionPolicy: 'non_git' } })
      t.db.raw().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id)
      recordLeadCompletionInTransactionSync(t.db.raw(), workspaceId, task.id, new Date().toISOString())
    }
    const unrelated = t.service.createTask({ listId: `work::workspace-${workspaceId}`, title: 'Unrelated lead work', status: 'draft',
      metadata: { workspaceId, assignedAgentId: t.lead.id } })
    t.db.raw().prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(unrelated.id)
    assert.equal(await t.s.agentHasConcreteAutomatedWakeWorkAsync(workspaceId, t.lead.id), false)
    await t.s.runIdleWakeTick()
    await tick(200)
    assert.equal(enters(t), 1)
    const first = await checkIn()
    assert.ok(first.ok)
    const firstId = first.channelAttention[0].completionEventId
    assert.ok(firstId)
    const afterCursor = await checkIn({ acknowledgeCursor: first.nextCursor })
    assert.ok(afterCursor.ok)
    assert.equal(afterCursor.channelAttention[0].completionEventId, firstId)
    workAt(t, Date.now())
    ctx.mock.timers.tick(119_999)
    await flush(t.service.withMcpSession('restart-too-soon'))
    assert.equal(enters(t), 1, 'a new scheduler uses the durable cooldown')
    ctx.mock.timers.tick(1)
    t.pane.busy = true
    await flush(t.service.withMcpSession('restart-busy'))
    assert.equal(enters(t), 1, 'unrelated visible work defers the pending handoffs')
    t.pane.busy = false
    ctx.mock.timers.tick(120_000)
    await Promise.all([flush(t.service.withMcpSession('restart-one')), flush(t.service.withMcpSession('restart-two'))])
    assert.equal(enters(t), 2, 'two schedulers share one pending reminder for both completions')
    const next = await checkIn({ acknowledgeLeadCompletionEventIds: [firstId] })
    assert.ok(next.ok)
    const secondId = next.channelAttention[0].completionEventId
    assert.ok(secondId && secondId !== firstId, 'the completion outside the previous page stayed pending')
    await checkIn({ acknowledgeLeadCompletionEventIds: [secondId] })
    assert.deepEqual(await completionIds(), [])
    ctx.mock.timers.tick(240_000)
    await flush(t.service.withMcpSession('restart-after-ack'))
    assert.equal(enters(t), 2, 'after the last exact acknowledgement there is no reminder')
  } finally { await tick(100); await t.db.close() }
})

test('only lead-addressed unread notices produce reminders and the delivered inbox page controls acknowledgement', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-lead-addressed-reminder', { livePane: true })
  const workspaceId = t.lead.workspaceId
  const topic = `workspace/${workspaceId}/instructions`
  const post = (content: string, metadata?: Record<string, unknown>) =>
    t.service.addMessageAsync({ sessionId: topic, role: 'human', content, metadata })
  const flush = () => t.s.flushLeadWakeAsync(workspaceId, ['Lead handoffs and notices await explicit disposition'])
  const recipient = t.service.withMcpSession('notice-recipient', undefined, 'sess-lead')
  const checkIn = (options: { cursor?: string; acknowledgeCursor?: string } = {}) =>
    recipient.workspaceMyWork(workspaceId, t.lead.id, 5, { callerVerified: true, cursor: 'full', ...options })
  try {
    await t.s.ensureControlTopicAsync(topic, workspaceId)
    for (let index = 0; index < 6; index++) await post(`Workspace broadcast ${index}`)
    await post('Only for another agent', { audience: [{ type: 'agent', agentId: t.dev.id }] })
    await flush()
    assert.equal(enters(t), 0)
    await post('QA needs a one-use lead decision', { type: 'instruction', audience: [{ type: 'role', role: 'lead' }] })
    const first = await checkIn()
    assert.ok(first.ok && first.inbox?.hasMore && first.nextCursor)
    assert.ok(first.inbox.items.every(row => !row.message.includes('one-use')))
    const next = await checkIn({ acknowledgeCursor: first.nextCursor, cursor: first.nextCursor })
    assert.ok(next.ok && next.nextCursor)
    assert.ok(next.inbox?.items.some(row => row.message.includes('one-use')))
    ctx.mock.timers.tick(120_000)
    const pasteCount = () => t.calls.filter(call => call[0] === 'paste-buffer').length
    t.pane.input = true
    await flush()
    assert.equal(pasteCount(), 0, 'the pending notice cannot bypass a draft')
    t.pane.input = false
    ctx.mock.timers.tick(120_000)
    await flush()
    assert.equal(enters(t), 1, 'reading the separate page did not acknowledge it')
    await checkIn({ acknowledgeCursor: next.nextCursor })
    ctx.mock.timers.tick(120_000)
    await flush()
    assert.equal(enters(t), 1, 'the explicit inbox ACK stops the addressed notice reminder')
  } finally { await tick(100); await t.db.close() }
})


test('a verified Claude lead wake skips inserted recovery and redelivers once at pending expiry', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-claude-verified-expiry', { livePane: true, leadFamily: 'claude' })
  const slot = () => t.db.raw().prepare('SELECT state, expiry_stage FROM lead_wake_cadence WHERE workspace_id = ?')
    .get(t.lead.workspaceId)
  const advance = async (minutes: number) => {
    ctx.mock.timers.tick(minutes * 60_000)
    await heartbeat(t)
  }
  try {
    assert.deepEqual(await send(t, t.service, 'same'), { ok: true })
    const submission = (await t.service.getAgentInstanceByIdAsync(t.lead.id))?.metadata?.wakeSubmission as
      { state?: string; verifiedAt?: string } | undefined
    assert.equal(submission?.state, 'verified', 'Claude records a verified submission at delivery')
    assert.equal(submission.verifiedAt, new Date().toISOString())
    assert.deepEqual(slot(), { state: 'pending', expiry_stage: 0 })
    assert.equal(enters(t), 1)

    await advance(19)
    const request = t.service.withVerifiedActor(t.lead.id) as any
    const recovery = ctx.mock.method(request, 'sendWakeToBindingUnlockedAsync')
    assert.deepEqual(await send(t, request, 'same', { reason: 'channel_attention_direct_agent_audience' }),
      { ok: false, reason: 'routine_lead_wake_unprocessed' })
    assert.equal(recovery.mock.callCount(), 0, 'deduplication skips inserted-attempt recovery')
    assert.equal(enters(t), 1)
    assert.deepEqual(slot(), { state: 'pending', expiry_stage: 0 })

    await advance(1)
    assert.deepEqual(await send(t, t.service, 'same'), { ok: true }, 'the pending slot expires after 20 minutes')
    assert.equal(enters(t), 2)
    assert.deepEqual(slot(), { state: 'pending', expiry_stage: 1 })

    await advance(20)
    assert.deepEqual(await send(t, t.service, 'same'), { ok: false, reason: 'routine_lead_wake_unprocessed' })
    assert.equal(enters(t), 2, 'a second expiry sends no additional wake')
    assert.equal((slot() as { state: string }).state, 'pending')

    const recipient = t.service.withMcpSession('recipient', undefined, 'sess-lead')
    await recipient.workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
    assert.deepEqual(slot(), { state: 'acknowledged', expiry_stage: 0 })
  } finally { await t.db.close() }
})

test('one unprocessed routine prompt survives expiry, fresh services and duplicate routes', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-pending', { livePane: true })
  try {
    assert.equal((await send(t, t.service, 'first')).ok, true)
    assert.equal(enters(t), 1)
    for (let i = 0; i < 4; i++) {
      ctx.mock.timers.tick(120_000)
      const request = t.service.withMcpSession(`fresh-${i}`)
      await (request as any).checkPendingAcksAsync()
      await heartbeat(t)
      request.noteAgentActionEvidence(t.lead.id) // unrelated task activity is not consumption of this queued wake
      const results = await Promise.all([send(t, request, `latest-${i}`),
        send(t, t.service.withVerifiedActor(t.lead.id), `channel-${i}`, { reason: 'channel_attention_direct_agent_audience' })])
      assert.equal(results.every(r => !r.ok), true)
      assert.equal(enters(t), 1)
    }
    const slot = t.db.raw().prepare('SELECT * FROM lead_wake_cadence').get() as any
    assert.equal(slot.state, 'pending')
    assert.match(slot.latest_fingerprint, /^[a-f0-9]{64}$/, 'durable state stores a digest rather than channel text')
    assert.equal((await t.service.workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: false })).ok, true)
    assert.equal((await send(t, t.service.withMcpSession('unverified'), 'new')).ok, false)
    await t.service.withMcpSession('recipient', undefined, 'sess-lead').workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
    assert.equal((await send(t, t.service.withMcpSession('next'), 'changed')).ok, true)
    assert.equal(enters(t), 2)
  } finally { await t.db.close() }
})

test('ACK retains the configured 120-second floor and unchanged-state coalescing', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-ack', { livePane: true, leadFamily: 'codex' })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Configured cadence', paths: ['/tmp/ws-cadence-ack'], metadata: { leadWakeIntervalSec: 120 } })
    assert.equal(t.s.getLeadWakeCooldownMs(await t.service.getWorkspaceByIdAsync(t.lead.workspaceId), t.lead.id).cooldownMs, 120_000)
    await send(t, t.service, 'same')
    await t.service.withMcpSession('recipient', undefined, 'sess-lead').workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
    const acknowledged = (await t.service.getAgentInstanceByIdAsync(t.lead.id))?.metadata?.wakeSubmission as any
    assert.equal(acknowledged?.state, 'verified', 'the exact recipient check-in verifies its taskless inserted wake')
    assert.ok(acknowledged?.retiredAt, 'verified taskless attempt is retired from recovery')
    ctx.mock.timers.tick(119_999)
    assert.equal((await send(t, t.service.withMcpSession('floor'), 'changed')).reason, 'routine_lead_cooldown_active')
    ctx.mock.timers.tick(1)
    assert.equal((await send(t, t.service.withMcpSession('unchanged'), 'same')).reason, 'routine_lead_state_unchanged')
    assert.equal((await send(t, t.service.withMcpSession('changed'), 'changed')).ok, true)
    assert.equal(enters(t), 2)
  } finally { await t.db.close() }
})

// Task db46e713. Locked-lead self-report routing delivers to the stable pane id, while the binding
// names coordinates. The exact recipient's check-in must still retire that attempt, but only while
// the id is proven to be the bound pane on the binding's own tmux server since the attempt began.
async function setupPaneIdLead(wsId: string, leadFamily: LeadFamily = 'claude') {
  const t = await setup(wsId, { livePane: true, leadFamily })
  t.db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = ?, tmux_socket_path = ? WHERE agent_id = ?')
    .run('%920001', '/private/tmp/tmux-501/default', t.lead.id)
  t.server.socketPath = '/private/tmp/tmux-501/default'
  t.server.startedAtSec = 1_799_999_000
  const sendToPaneId = (fingerprint: string, service = t.service) => send(t, service, fingerprint, { target: '%920001' })
  const checkIn = () => t.service.withMcpSession('recipient', undefined, 'sess-lead').workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
  const record = async () => (await t.service.getAgentInstanceByIdAsync(t.lead.id))?.metadata?.wakeSubmission as any
  return { ...t, sendToPaneId, checkIn, record }
}

test('own check-in retires a pane-id wake proven to be the bound coordinate pane, and the next period delivers once', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setupPaneIdLead('ws-cadence-pane-id-ack', 'codex')
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Pane id cadence', paths: ['/tmp/ws-cadence-pane-id-ack'], metadata: { leadWakeIntervalSec: 120 } })
    assert.equal((await t.sendToPaneId('same')).ok, true)
    assert.equal(enters(t), 1)
    const inserted = await t.record()
    assert.equal(inserted?.state, 'inserted')
    assert.equal(inserted?.target, '%920001', 'the attempt keeps the stable pane id it was delivered to')
    await t.checkIn()
    const acknowledged = await t.record()
    assert.equal(acknowledged?.state, 'verified', 'the exact recipient check-in verifies the pane-id attempt')
    assert.ok(acknowledged?.retiredAt)
    assert.equal(acknowledged?.submissionAttemptId, inserted.submissionAttemptId)
    ctx.mock.timers.tick(120_000)
    assert.equal((await t.sendToPaneId('changed', t.service.withMcpSession('due'))).ok, true)
    assert.equal(enters(t), 2, 'the acknowledged attempt no longer blocks the next due period')
  } finally { await t.db.close() }
})

test('pane-id wake acknowledgement refuses an alias that is not proven current', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const cases: Array<{ name: string; break: (t: Awaited<ReturnType<typeof setupPaneIdLead>>) => void; restore: (t: Awaited<ReturnType<typeof setupPaneIdLead>>) => void }> = [
    { name: 'a different tmux server socket', break: t => { t.server.socketPath = '/private/tmp/tmux-501/other' }, restore: t => { t.server.socketPath = '/private/tmp/tmux-501/default' } },
    { name: 'a server started after the attempt', break: t => { t.server.startedAtSec = 1_800_000_100 }, restore: t => { t.server.startedAtSec = 1_799_999_000 } },
    { name: 'an unreadable server start', break: t => { t.server.startedAtSec = undefined }, restore: t => { t.server.startedAtSec = 1_799_999_000 } },
    { name: 'the pane id now at other coordinates', break: t => t.provider.configure('%920001', { index: 3 }), restore: t => t.provider.configure('%920001', { index: 1 }) },
    { name: 'the pane id gone', break: t => t.provider.retire('%920001'), restore: t => t.provider.declare({ id: '%920001', session: 'tns-codorq-rfd-lead', family: 'claude', index: 1, rootPid: 790000, providerPid: process.pid }) },
    {
      name: 'a binding naming another stable pane',
      break: t => t.db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = ? WHERE agent_id = ?').run('%920009', t.lead.id),
      restore: t => t.db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = ? WHERE agent_id = ?').run('%920001', t.lead.id)
    }
  ]
  for (const [index, scenario] of cases.entries()) {
    const t = await setupPaneIdLead(`ws-cadence-pane-id-refuse-${index}`)
    try {
      assert.equal((await t.sendToPaneId('same')).ok, true, scenario.name)
      const inserted = await t.record()
      scenario.break(t)
      await t.checkIn()
      assert.deepEqual(await t.record(), inserted, `${scenario.name} leaves the attempt untouched`)
      scenario.restore(t)
      await t.checkIn()
      assert.equal((await t.record())?.state, 'verified', `${scenario.name} was the only reason for the refusal`)
    } finally { await t.db.close() }
  }
})

test('busy full scheduler ticks coalesce one attention slot, then idle delivers at most one routine wake', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-full-tick', { livePane: true })
  try {
    const task = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Review owned source', status: 'ready',
      metadata: { workspaceId: t.lead.workspaceId, requiredRoles: ['reviewer'], acceptanceCriteria: ['Review source'], testPlan: ['Verify source'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(task.id)
    t.pane.busy = true
    for (let i = 0; i < 4; i++) {
      workAt(t, Date.now())
      await heartbeat(t)
      const request = t.service.withMcpSession(`busy-tick-${i}`) as any
      await request.runIdleWakeTick() // default pre-stale keepalive stays enabled
      await tick(150)
      ctx.mock.timers.tick(120_000)
    }
    assert.equal(enters(t), 0)
    assert.equal(t.rows('Scheduler wake sent'), 0, 'attention is not delivery or ACK')
    assert.equal((t.db.raw().prepare('SELECT COUNT(*) AS n FROM lead_wake_cadence').get() as { n: number }).n, 1)
    const attention = t.db.raw().prepare('SELECT state FROM lead_wake_cadence').get() as any
    assert.equal(attention.state, 'attention')
    t.pane.busy = false
    ctx.mock.timers.tick(180_000)
    await heartbeat(t)
    const idle = t.service.withMcpSession('idle-restart') as any
    await idle.runIdleWakeTick()
    await tick(200)
    assert.equal(enters(t), 1, 'a fresh runtime recovers the deferred latest state once')
    for (let i = 0; i < 4; i++) {
      ctx.mock.timers.tick(120_000)
      await heartbeat(t)
      await (t.service.withMcpSession(`drain-${i}`) as any).runIdleWakeTick()
      await tick(150)
    }
    assert.equal(enters(t), 1, 'no per-turn backlog drains while the submitted wake remains unprocessed')
    assert.equal((await t.service.getTaskByIdAsync(task.id))?.status, 'ready_for_review', 'the unread task remains durable')
    assert.equal(existsSync(taskMirrorPath(t.dataDir, t.lead.workspaceId, task.id)), true,
      'task mirrors stay inside the owned fixture dataDir, not the real ~/.codorq')
  } finally { await tick(100); await t.db.close() }
})

test('fleet-idle attention bypasses a 1200-second routine interval but retains the pending session slot', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-fleet-idle', { livePane: true })
  try {
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Fleet idle', paths: ['/tmp/ws-cadence-fleet-idle'],
      metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: 1200 } })
    t.s.lastLeadWakeTimes.set(t.key, Date.now())
    const coordination = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Open fleet coordination',
      status: 'ready', metadata: { workspaceId: t.lead.workspaceId, assignedAgentId: t.lead.id, requiredRoles: ['lead'],
        acceptanceCriteria: ['Coordinate'], testPlan: ['Inspect'] } })
    await t.service.updateTaskAsync({ id: coordination.id, status: 'in_progress', actorAgentId: t.lead.id })
    const handoff = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Unstaffed review handoff',
      status: 'ready', metadata: { workspaceId: t.lead.workspaceId, requiredRoles: ['reviewer'], acceptanceCriteria: ['Review'], testPlan: ['Inspect'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(handoff.id)
    t.s.invalidateCaches(t.lead.workspaceId)
    const queueFleetIdle = (reason: string) => t.s.maybeWakeLeadForEventAsync(
      t.lead.workspaceId,
      `Non-lead capacity is idle; route or release the next work item, or resolve the stranded assignment. ${reason}`,
      undefined,
      undefined,
      true
    )

    queueFleetIdle('last worker stopped')
    await tick(100)
    assert.equal(enters(t), 1, 'the event-driven prompt does not wait for routine 1200-second supervision')
    assert.equal((t.db.raw().prepare('SELECT state FROM lead_wake_cadence WHERE workspace_id = ?').get(t.lead.workspaceId) as any).state, 'pending')

    ctx.mock.timers.tick(1200_000)
    queueFleetIdle('bounded fallback repeated')
    await tick(100)
    assert.equal(enters(t), 1, 'a pending unacknowledged prompt remains protected by the durable session slot')
  } finally { await tick(100); await t.db.close() }
})

test('idle scheduler tick detects a stale worker row despite an open lead coordination task', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-idle-stall', { livePane: true })
  try {
    t.pane.visibleIdle = true
    t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Idle stall', paths: ['/tmp/ws-cadence-idle-stall'],
      metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: 1200 } })
    t.s.lastLeadWakeTimes.set(t.key, Date.now())
    const coordination = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Open lead coordination',
      status: 'ready', metadata: { workspaceId: t.lead.workspaceId, assignedAgentId: t.lead.id, requiredRoles: ['lead'],
        isSummaryTask: true, acceptanceCriteria: ['Coordinate'], testPlan: ['Inspect'] } })
    await t.service.updateTaskAsync({ id: coordination.id, status: 'in_progress', actorAgentId: t.lead.id })
    const stale = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Stale worker execution',
      status: 'ready', metadata: { workspaceId: t.lead.workspaceId, assignedAgentId: t.dev.id,
        requiredRoles: ['dev'], acceptanceCriteria: ['Work'], testPlan: ['Check'] } })
    const workerId = t.dev.id
    await t.service.updateTaskAsync({ id: stale.id, status: 'in_progress', actorAgentId: workerId })
    const staleAt = new Date(Date.now() - 5 * 60_000).toISOString()
    t.db.raw().prepare(`UPDATE tasks SET updated_at = ?, metadata_json = json_set(metadata_json,
      '$.execution.lastTransition.at', ?, '$.execution.lastActivityAt', ?, '$.execution.firstWorkEvidenceAt', ?) WHERE id = ?`)
      .run(staleAt, staleAt, staleAt, staleAt, stale.id)
    const handoff = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Unstaffed review handoff',
      status: 'ready', metadata: { workspaceId: t.lead.workspaceId, requiredRoles: ['reviewer'], acceptanceCriteria: ['Review'], testPlan: ['Inspect'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(handoff.id)
    t.s.invalidateCaches(t.lead.workspaceId)

    t.pane.leadBusy = true
    await (t.service as any).runIdleWakeTick()
    await tick(200)
    assert.equal(enters(t), 0, 'the active lead turn is not interrupted')
    assert.equal((t.db.raw().prepare('SELECT state FROM lead_wake_cadence WHERE workspace_id = ?').get(t.lead.workspaceId) as any).state, 'attention',
      'idle capacity and the unstaffed handoff create deferred attention despite stale active rows')

    t.pane.leadBusy = false
    await (t.service.withMcpSession('fleet-idle-redelivery') as any).runIdleWakeTick()
    await tick(200)
    assert.equal(enters(t), 1, 'the bounded idle tick redelivers when the lead becomes idle, ahead of the 1200-second routine interval')
    await (t.service.withMcpSession('fleet-idle-repeat') as any).runIdleWakeTick()
    await tick(200)
    assert.equal(enters(t), 1, 'repeated idle scans do not duplicate an unacknowledged event prompt')
  } finally { await tick(100); await t.db.close() }
})

test('idle scheduler suppresses human-only waits and a final explicitly closed sprint', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-final-sprint-closed', { livePane: true })
  try {
    const humanWait = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Operator approval wait',
      status: 'ready', metadata: { workspaceId: t.lead.workspaceId, activityState: 'waiting_for_human', requiredActor: 'operator',
        requiredRoles: ['dev'], acceptanceCriteria: ['Approve'], testPlan: ['Wait'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'blocked' WHERE id = ?").run(humanWait.id)
    t.s.invalidateCaches(t.lead.workspaceId)
    t.s.getDispatchableAgentsAsync = async () => ({ dispatchable: [t.lead, t.dev], diagnostics: [] })
    const leadWakeCount = () => t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/scheduler`, 50)
      .filter(row => (row.metadata as any)?.agentId === t.lead.id && typeof row.message === 'string' &&
        (row.message.includes('Scheduler wake attention') || row.message.includes('Scheduler wake sent'))).length

    await t.s.maybeWakeIdleAgentsForWorkspaceAsync(t.lead.workspaceId)
    await tick(150)
    assert.equal(leadWakeCount(), 0, 'an intentional operator-only wait is not framed as idle worker capacity')

    t.db.raw().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(humanWait.id)
    const summary = t.service.createTask({ listId: `work::workspace-${t.lead.workspaceId}`, title: 'Closed final sprint',
      status: 'ready', metadata: { workspaceId: t.lead.workspaceId, isSummaryTask: true, requiredRoles: ['lead'],
        acceptanceCriteria: ['Finish'], testPlan: ['Verify'] } })
    t.db.raw().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(summary.id)
    t.s.invalidateCaches(t.lead.workspaceId)

    await t.s.maybeWakeIdleAgentsForWorkspaceAsync(t.lead.workspaceId)
    await tick(150)
    assert.equal(leadWakeCount(), 0, 'closed-sprint exhaustion is not presented as unfinished fleet-idle work')
  } finally { await tick(100); await t.db.close() }
})

test('addressed channel attention coalesces with a pending lead wake and explicit operator directives remain available', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-cadence-channel', { livePane: true })
  try {
    await send(t, t.service, 'first')
    await t.service.withMcpSession('channel-recipient').handleChannelAttentionWakeAsync({
      topic: `workspace/${t.lead.workspaceId}/agent/${t.lead.id}`, message: 'Read the latest durable task state', metadata: { taskId: 'workspace-event' }
    })
    assert.equal(enters(t), 1, 'the actual addressed-channel route cannot queue another routine prompt')
    assert.equal((await send(t, t.service.withVerifiedOperator(), 'operator', {
      taskId: 'operator-prompt', prompt: 'c', overrideUnackableWake: true
    })).ok, true)
    assert.equal(enters(t), 2, 'an explicit authorized operator directive keeps its existing bypass')
    assert.equal((t.db.raw().prepare('SELECT state FROM lead_wake_cadence').get() as any).state, 'pending',
      'an operator directive does not pretend to acknowledge the queued routine prompt')
  } finally { await t.db.close() }
})

// Task 0d812170: a lead whose check-in never acknowledges the delivered wake had every later wake,
// direct-message attention included, deduped silently for over an hour.
