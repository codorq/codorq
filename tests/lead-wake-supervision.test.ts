import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { MIGRATIONS } from '../src/db/migrations.js'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  classifyHumanWaitDisposition,
  isLeadHumanWaitCurrent,
  LEAD_HUMAN_WAIT_SELF_ACTIVITY_GRACE_MS,
  markLeadSupervisionEscalated,
  markLeadSupervisionIntentDelivered,
  noteLeadSupervisionActivity,
  noteLeadSupervisionDelivery,
  scheduleLeadSupervisionIntent
} from '../src/core/lead-wake-supervision.js'
import type { StorageAdapter } from '../src/db/adapter.js'

const scope = { workspaceId: 'ws-supervision', agentId: 'lead-supervision', sessionId: 'session-supervision' }

test('PostgreSQL activity upsert qualifies every target-row read beside EXCLUDED', async () => {
  let captured: { sql: string; values: unknown[] } | undefined
  const adapter = {
    engine: 'postgres' as const,
    requirePostgres: () => ({
      query: async (sql: string, values: unknown[]) => {
        captured = { sql, values }
        return { rows: [] }
      }
    })
  } as unknown as StorageAdapter
  const at = 1_800_200_000_000

  await noteLeadSupervisionActivity(adapter, scope, 180, at)

  assert.ok(captured)
  const updateAssignments = captured.sql.split('DO UPDATE SET')[1]?.split('RETURNING')[0]?.split(',') ?? []
  assert.equal(updateAssignments.length, 6)
  const targetColumns = new Set([
    'last_activity_at', 'next_due_at', 'interval_sec', 'pending_period_at', 'pending_forced', 'last_escalated_period_at'
  ])
  for (const assignment of updateAssignments) {
    const equalsAt = assignment.indexOf('=')
    const column = assignment.slice(0, equalsAt).trim()
    const expression = assignment.slice(equalsAt + 1)
    assert.ok(targetColumns.has(column), `unexpected conflict assignment: ${column}`)
    assert.doesNotMatch(expression, /(?<![\w.])(?:last_activity_at|next_due_at|interval_sec|pending_period_at|pending_forced|last_escalated_period_at)(?!\w)/,
      `unqualified target-row read in ${column}: ${expression}`)
  }
  assert.match(captured.sql, /excluded\.last_activity_at > lead_wake_supervision\.last_activity_at/)
  assert.match(captured.sql, /lead_wake_supervision\.next_due_at - lead_wake_supervision\.interval_sec \* 1000/)
  assert.deepEqual(captured.values, [scope.workspaceId, scope.agentId, scope.sessionId, 180, at, at + 180_000])
})

test('SQLite migration creates the durable supervision schedule table', async () => {
  const db = new Database(':memory:')
  try {
    const migration = MIGRATIONS.find(item => item.id === '20261016_lead_wake_supervision_schedule')
    assert.ok(migration)
    await migration.up(db, 'sqlite')
    const columns = db.pragma('table_info(lead_wake_supervision)') as Array<{ name: string }>
    assert.ok(columns.some(column => column.name === 'periods_scheduled'))
    assert.ok(columns.some(column => column.name === 'pending_period_at'))
  } finally {
    db.close()
  }
})

test('lead supervision persists due periods, coalesces pending intent, and forces after two quiet periods', async () => {
  const db = await createTestMemoryDb()
  try {
    const adapter = db.getAdapter()
    const t0 = 1_800_000_000_000

    for (const intervalSec of [120, 180, 1200]) {
      const freshScope = { ...scope, workspaceId: `ws-${intervalSec}` }
      const initial = await scheduleLeadSupervisionIntent(adapter, freshScope, intervalSec, t0)
      assert.equal(initial.due, false)
      const intervalMs = intervalSec * 1000
      assert.equal((await scheduleLeadSupervisionIntent(adapter, freshScope, intervalSec, t0 + intervalMs - 1)).due, false)

      const first = await scheduleLeadSupervisionIntent(adapter, freshScope, intervalSec, t0 + intervalMs)
      assert.equal(first.due, true)
      assert.equal(first.forced, false)
      assert.equal(first.periodAt, t0 + intervalMs)
      assert.equal((await scheduleLeadSupervisionIntent(adapter, freshScope, intervalSec, t0 + intervalMs + 1)).due, true,
        'an undelivered normal period remains due for the next bounded dispatcher retry')

      const restarted = await scheduleLeadSupervisionIntent(adapter, freshScope, intervalSec, t0 + intervalMs * 2)
      assert.equal(restarted.due, true)
      assert.equal(restarted.forced, true)
      assert.equal(restarted.periodAt, t0 + intervalMs, 'missed periods coalesce into one durable pending intent')
      assert.equal(Number(restarted.schedule.last_scheduled_period_at), t0 + intervalMs * 2)
      assert.equal(Number(restarted.schedule.periods_scheduled), 2, 'every due period is durably counted while pending work coalesces')

      assert.equal(await markLeadSupervisionEscalated(adapter, freshScope, restarted.periodAt!), true)
      assert.equal(await markLeadSupervisionEscalated(adapter, freshScope, restarted.periodAt!), false,
        'the same forced period raises only one durable escalation')
      const newerPeriod = await scheduleLeadSupervisionIntent(adapter, freshScope, intervalSec, t0 + intervalMs * 3)
      assert.equal(Number(newerPeriod.schedule.periods_scheduled), 3)
      await markLeadSupervisionIntentDelivered(adapter, freshScope, restarted.periodAt!, Number(restarted.schedule.last_scheduled_period_at), t0 + intervalMs * 2)
      const stillDue = await scheduleLeadSupervisionIntent(adapter, freshScope, intervalSec, t0 + intervalMs * 3 + 1)
      assert.equal(stillDue.due, true, 'delivery cannot clear a newer period coalesced while its send was in flight')
      assert.equal(stillDue.forced, true)
      await markLeadSupervisionIntentDelivered(adapter, freshScope, stillDue.periodAt!, Number(stillDue.schedule.last_scheduled_period_at), t0 + intervalMs * 3)
      const delivered = await scheduleLeadSupervisionIntent(adapter, freshScope, intervalSec, t0 + intervalMs * 3 + 2)
      assert.equal(delivered.due, false)
      assert.equal(delivered.schedule.pending_period_at, null)
    }
  } finally {
    await db.close()
  }
})

test('confirmed deliveries reanchor the quiet deadline but do not count as genuine activity', async () => {
  const db = await createTestMemoryDb()
  try {
    const adapter = db.getAdapter()
    const t0 = 1_800_150_000_000
    const intervalSec = 120
    const due = await scheduleLeadSupervisionIntent(adapter, scope, intervalSec, t0)
    const firstPeriod = await scheduleLeadSupervisionIntent(adapter, scope, intervalSec, t0 + intervalSec * 1000)
    assert.equal(firstPeriod.due, true)
    await markLeadSupervisionIntentDelivered(adapter, scope, firstPeriod.periodAt!, firstPeriod.throughPeriodAt!, t0 + intervalSec * 1000 + 5_000)

    await noteLeadSupervisionDelivery(adapter, scope, intervalSec, t0 + intervalSec * 1000 + 10_000)
    const deliveryAnchored = await scheduleLeadSupervisionIntent(adapter, scope, intervalSec, t0 + intervalSec * 1000 + 10_000)
    assert.equal(Number(deliveryAnchored.schedule.last_activity_at), t0,
      'neither a periodic nor event delivery advances the genuine-activity watermark')
    assert.equal(Number(deliveryAnchored.schedule.next_due_at), t0 + intervalSec * 1000 + 130_000,
      'a confirmed event delivery starts a fresh quiet period')

    const forced = await scheduleLeadSupervisionIntent(adapter, scope, intervalSec, t0 + intervalSec * 3000)
    assert.equal(forced.forced, true, 'unprocessed delivered wakes do not reset the two-period genuine-inactivity watchdog')
    assert.equal(Number(forced.schedule.last_activity_at), t0)
    void due
  } finally { await db.close() }
})

test('lead supervision reanchors only on genuine activity and persists across service adapters', async () => {
  const db = await createTestMemoryDb()
  try {
    const adapter = db.getAdapter()
    const t0 = 1_800_100_000_000
    await scheduleLeadSupervisionIntent(adapter, scope, 180, t0)
    await scheduleLeadSupervisionIntent(adapter, scope, 180, t0 + 180_000)
    await noteLeadSupervisionActivity(adapter, scope, 180, t0 + 200_000)

    const freshAdapter = db.getAdapter()
    const before = await scheduleLeadSupervisionIntent(freshAdapter, scope, 180, t0 + 379_999)
    assert.equal(before.due, false)
    assert.equal(Number(before.schedule.last_activity_at), t0 + 200_000)
    const due = await scheduleLeadSupervisionIntent(freshAdapter, scope, 180, t0 + 380_000)
    assert.equal(due.due, true)
    assert.equal(due.forced, false)
    assert.equal(due.periodAt, t0 + 380_000)
  } finally {
    await db.close()
  }
})

test('PostgreSQL delivery clear casts the millisecond deadline instead of inferring integer from interval_sec', async () => {
  let captured: { sql: string; values: unknown[] } | undefined
  const adapter = {
    engine: 'postgres' as const,
    requirePostgres: () => ({
      query: async (sql: string, values: unknown[]) => {
        captured = { sql, values }
        return { rows: [] }
      }
    })
  } as unknown as StorageAdapter
  const deliveredAt = 1_792_440_051_199

  await markLeadSupervisionIntentDelivered(adapter, scope, deliveredAt - 120_000, deliveredAt - 120_000, deliveredAt)

  assert.ok(captured)
  assert.match(captured.sql, /next_due_at = CAST\(\$1 AS BIGINT\) \+ interval_sec \* 1000/)
  assert.equal(captured.values[0], deliveredAt)
  assert.ok(deliveredAt > 2 ** 31 - 1, 'the delivered timestamp exceeds a PostgreSQL integer')
})

test('a waiting_for_human mirror is current only while its approval is pending and the lead has not worked since', () => {
  const createdAt = '2026-10-19T21:56:57.000Z'
  const waitAt = Date.parse(createdAt)
  const after = (ms: number) => new Date(waitAt + ms).toISOString()
  const linked = { activityState: 'waiting_for_human', waitingForHumanApprovalId: 'approval-1', activityUpdatedAt: createdAt }

  assert.equal(isLeadHumanWaitCurrent({ activityState: 'active' }, undefined), false)
  assert.equal(isLeadHumanWaitCurrent(linked, { status: 'pending', createdAt }), true, 'pending approval and no later work')
  assert.equal(isLeadHumanWaitCurrent({ ...linked, lastWorkActivityAt: after(LEAD_HUMAN_WAIT_SELF_ACTIVITY_GRACE_MS) },
    { status: 'pending', createdAt }), true, 'the approval call stamping its own activity does not end the wait')
  assert.equal(isLeadHumanWaitCurrent({ ...linked, lastWorkActivityAt: after(LEAD_HUMAN_WAIT_SELF_ACTIVITY_GRACE_MS + 1) },
    { status: 'pending', createdAt }), false, 'genuine lead work after the wait began')
  for (const status of ['approved', 'denied', 'expired']) {
    assert.equal(isLeadHumanWaitCurrent(linked, { status, createdAt }), false, `${status} approval leaves only a stale mirror`)
  }
  assert.equal(isLeadHumanWaitCurrent(linked, null), false, 'a missing linked approval cannot hold the lead')

  const manual = { activityState: 'waiting_for_human', activityUpdatedAt: createdAt }
  assert.equal(isLeadHumanWaitCurrent(manual, undefined), true, 'an explicit unlinked wait stays protected')
  assert.equal(isLeadHumanWaitCurrent({ ...manual, lastWorkActivityAt: after(LEAD_HUMAN_WAIT_SELF_ACTIVITY_GRACE_MS + 1) }, undefined), false)
  assert.equal(isLeadHumanWaitCurrent({ activityState: 'waiting_for_human' }, undefined), true, 'unknown timing fails closed')
})

test('human-wait disposition admits only a demonstrably obsolete wait and names its evidence', () => {
  const createdAt = '2026-11-03T20:00:00.000Z'
  const waitAt = Date.parse(createdAt)
  const at = (ms: number) => new Date(waitAt + ms).toISOString()
  const grace = LEAD_HUMAN_WAIT_SELF_ACTIVITY_GRACE_MS
  const linked = { activityState: 'waiting_for_human', waitingForHumanApprovalId: 'approval-1', activityUpdatedAt: createdAt }
  const pending = { status: 'pending', createdAt }

  assert.deepEqual(classifyHumanWaitDisposition({ activityState: 'active' }, undefined), { disposition: 'stale', reason: 'no_wait_mirror' })
  assert.deepEqual(classifyHumanWaitDisposition(linked, { status: 'approved', createdAt }), { disposition: 'stale', reason: 'linked_approval_approved' })
  assert.deepEqual(classifyHumanWaitDisposition(linked, { status: 'expired', createdAt }), { disposition: 'stale', reason: 'linked_approval_expired' })
  assert.deepEqual(classifyHumanWaitDisposition(linked, null), { disposition: 'unknown', reason: 'linked_approval_missing' })
  assert.deepEqual(classifyHumanWaitDisposition(linked, null, undefined, { target: 'lead' }), { disposition: 'stale', reason: 'linked_approval_missing' })
  assert.deepEqual(classifyHumanWaitDisposition({ ...linked, lastWorkActivityAt: at(grace + 1) }, null),
    { disposition: 'stale', reason: 'genuine_work_after_wait' })
  // A newer active wait outranks every resolution of the old one, including later genuine work.
  assert.deepEqual(classifyHumanWaitDisposition({ ...linked, lastWorkActivityAt: at(grace + 1) }, { status: 'approved', createdAt }, { id: 'approval-2' }),
    { disposition: 'current', reason: 'newer_pending_approval' })
  assert.deepEqual(classifyHumanWaitDisposition({ ...linked, lastWorkActivityAt: at(grace + 1) }, pending), { disposition: 'stale', reason: 'genuine_work_after_wait' })
  // A heartbeat never stamps lastWorkActivityAt, so work before the wait leaves it current.
  assert.deepEqual(classifyHumanWaitDisposition({ ...linked, lastWorkActivityAt: at(-1) }, pending), { disposition: 'current', reason: 'linked_approval_pending' })
  assert.deepEqual(classifyHumanWaitDisposition({ ...linked, lastWorkActivityAt: at(grace) }, pending), { disposition: 'current', reason: 'linked_approval_pending' })
  assert.deepEqual(classifyHumanWaitDisposition(linked, pending), { disposition: 'current', reason: 'linked_approval_pending' })
  assert.deepEqual(classifyHumanWaitDisposition(linked, pending, undefined, { target: 'lead' }), { disposition: 'unknown', reason: 'wait_timing_unknown' })
  assert.deepEqual(classifyHumanWaitDisposition({ activityState: 'waiting_for_human' }, undefined), { disposition: 'unknown', reason: 'wait_timing_unknown' })

  const manual = { activityState: 'waiting_for_human', activityUpdatedAt: createdAt, lastWorkActivityAt: createdAt }
  assert.deepEqual(classifyHumanWaitDisposition(manual, undefined), { disposition: 'current', reason: 'manual_wait' })
  assert.deepEqual(classifyHumanWaitDisposition({ ...manual, lastWorkActivityAt: at(grace + 1) }, undefined), { disposition: 'stale', reason: 'genuine_work_after_wait' })
  // The lead predicate is the same classification: unknown stays protected, stale does not.
  assert.equal(isLeadHumanWaitCurrent(linked, pending), true)
  assert.equal(isLeadHumanWaitCurrent({ ...linked, lastWorkActivityAt: at(grace + 1) }, pending), false)
})
