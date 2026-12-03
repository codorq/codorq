import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import { reserveLeadWake, beginLeadWakeDelivery, finishLeadWake, acknowledgeLeadWake, readLeadWakeSlot, claimLeadWakeExpiryNotice, settleLeadWakeExpiryNoticeFence, supersedeLeadWakeForActivity, releaseConsumedLeadWake } from '../src/core/lead-wake-cadence.js'
import { MIGRATIONS } from '../src/db/migrations.js'

const rejectionReason = (result: Awaited<ReturnType<typeof reserveLeadWake>>) => 'reason' in result ? result.reason : undefined

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: concurrent routine lead reservations, restart, ACK fencing and session isolation`, {
    skip: engine === 'postgres' && !process.env.CODORQ_CADENCE_TEST_PG_URL
  }, async () => {
    const db = await createTestMemoryDb(engine === 'postgres' ? {
      dbEngine: 'postgres', postgres: { url: process.env.CODORQ_CADENCE_TEST_PG_URL!, host: '127.0.0.1', port: 55486, database: 'postgres' }
    } : {})
    const adapter = db.getAdapter()
    const scope = { workspaceId: 'ws-cadence', agentId: 'lead', sessionId: 'exact-session' }
    const input = { ...scope, now: 1_800_000_000_000, cooldownMs: 120_000, attentionOnly: false, fingerprint: 'first', taskId: 'task-one', reason: 'lead_event', milestoneKey: 'task-one:tested' }
    try {
      // Exercise the upgrade path as well as the fresh schema.
      if (engine === 'postgres') await adapter.requirePostgres().query('DROP TABLE lead_wake_cadence')
      else adapter.requireSqlite().exec('DROP TABLE lead_wake_cadence')
      const migration = MIGRATIONS.find(m => m.id === '20261012_lead_wake_cadence')!
      await migration.up(engine === 'postgres' ? adapter.requirePostgres() : adapter.requireSqlite(), engine)
      const reservations = await Promise.all(Array.from({ length: 16 }, () => reserveLeadWake(adapter, input)))
      const claimed = reservations.filter((r): r is { token: string } => 'token' in r)
      assert.equal(claimed.length, 1, 'only one connection/request owns the write boundary')
      for (const refusal of reservations.filter(r => 'reason' in r)) {
        assert.deepEqual(refusal, { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_reserved' })
      }
      await acknowledgeLeadWake(adapter, { ...scope, sessionId: 'foreign-session' })
      assert.equal((await readLeadWakeSlot(adapter, scope))?.state, 'reserved')
      await acknowledgeLeadWake(adapter, scope)
      assert.equal(await beginLeadWakeDelivery(adapter, scope, { ...claimed[0], now: input.now, fingerprint: 'first' }), false,
        'a verified check-in fences a preflight or crashed reservation')
      const next = await reserveLeadWake(adapter, input)
      assert.ok('token' in next)
      assert.equal(await beginLeadWakeDelivery(adapter, scope, { ...next, now: input.now, fingerprint: 'first' }), true)
      await finishLeadWake(adapter, scope, { ...next, delivered: true, now: input.now, fingerprint: 'first' })
      assert.deepEqual(await reserveLeadWake(adapter, { ...input, now: input.now + 600_000, fingerprint: 'latest', taskId: 'task-latest' }),
        { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_pending' }, 'restart/timeout never grants permission for a second pending prompt')
      const slot = await readLeadWakeSlot(adapter, scope)
      assert.equal(slot?.latest_task_id, 'task-latest')
      assert.equal(slot?.latest_milestone_key, 'task-one:tested', 'coalescing retains the durable completion marker')
      await acknowledgeLeadWake(adapter, scope)
      assert.equal(rejectionReason(await reserveLeadWake(adapter, { ...input, now: input.now + 119_999, fingerprint: 'changed' })), 'routine_lead_cooldown_active')
      assert.equal(rejectionReason(await reserveLeadWake(adapter, { ...input, now: input.now + 120_000 })), 'routine_lead_state_unchanged')
      const acknowledged = await readLeadWakeSlot(adapter, scope)
      assert.equal(acknowledged?.state, 'acknowledged')
      const retry = { ...input, now: input.now + 120_000, acknowledgedRetryToken: acknowledged!.token }
      assert.equal(rejectionReason(await reserveLeadWake(adapter, { ...retry, now: retry.now - 1, force: true })),
        'routine_lead_acknowledged_retry_changed', 'a retry retains the durable floor even on a force-capable route')
      const retries = await Promise.all(Array.from({ length: 16 }, () => reserveLeadWake(adapter, retry)))
      const owners = retries.filter(r => 'token' in r)
      assert.equal(owners.length, 1, 'only one request owns the acknowledged generation')
      const owner = owners[0]
      assert.ok('token' in owner)
      assert.equal(owner.acknowledgedDeliveryStartedAt, input.now)
      assert.equal(await beginLeadWakeDelivery(adapter, scope, { ...owner, now: retry.now, fingerprint: retry.fingerprint }), true)
      await finishLeadWake(adapter, scope, { ...owner, delivered: false, now: retry.now, abandonedBeforeWrite: true,
        restoreAcknowledgedAt: owner.acknowledgedDeliveryStartedAt })
      const restored = await readLeadWakeSlot(adapter, scope)
      assert.equal(restored?.state, 'acknowledged')
      assert.equal(Number(restored?.delivery_started_at), input.now, 'a refusal before terminal write preserves the prior delivery')
      assert.equal(rejectionReason(await reserveLeadWake(adapter, { ...retry, now: retry.now + 120_000 })),
        'routine_lead_acknowledged_retry_changed', 'the original token no longer authorizes a retry')
      const fresh = await Promise.all(Array.from({ length: 16 }, () => reserveLeadWake(adapter, { ...input, now: input.now + 120_000, fingerprint: 'changed' })))
      assert.equal(fresh.filter(r => 'token' in r).length, 1)
    } finally { await db.close() }
  })
}

test('sqlite: a changed token before the reservation CAS reports CAS loss', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.raw()
  const prepare = sqlite.prepare.bind(sqlite)
  const adapter = db.getAdapter()
  const scope = { workspaceId: 'ws-cas', agentId: 'lead', sessionId: 'exact-session' }
  const input = { ...scope, now: 1_800_000_000_000, cooldownMs: 0, attentionOnly: false, taskId: 'task', reason: 'lead_event' }
  try {
    const first = await reserveLeadWake(adapter, input)
    assert.ok('token' in first)
    await acknowledgeLeadWake(adapter, scope)
    sqlite.prepare = ((sql: string) => {
      const statement = prepare(sql)
      if (sql.includes("SET token = ?, state = 'reserved'")) {
        const all = statement.all.bind(statement)
        statement.all = ((...args: unknown[]) => {
          prepare("UPDATE lead_wake_cadence SET token = 'concurrent-token', state = 'reserved'").run()
          return all(...args)
        }) as typeof statement.all
      }
      return statement
    }) as typeof sqlite.prepare
    assert.deepEqual(await reserveLeadWake(adapter, input), {
      reason: 'routine_lead_wake_unprocessed', refusal: 'reservation_cas_lost'
    })
    assert.equal((await readLeadWakeSlot(adapter, scope))?.token, 'concurrent-token')
  } finally {
    sqlite.prepare = prepare
    await db.close()
  }
})

// Review finding f3f79647: an expiry decision carries its exact generation, so a delayed decision
// cannot consume the notice of a newer redelivery whose own delivery age was never tested.
test('sqlite: a stale expiry decision cannot claim a newer generation, which still notifies once at its own expiry', async () => {
  const db = await createTestMemoryDb()
  const adapter = db.getAdapter()
  const scope = { workspaceId: 'ws-expiry', agentId: 'lead', sessionId: 'exact-session' }
  const expiryMs = 1_200_000
  const base = { ...scope, cooldownMs: 0, attentionOnly: false, taskId: 'task', reason: 'lead_event', pendingExpiryMs: expiryMs }
  const deliver = async (token: string, now: number) => {
    assert.equal(await beginLeadWakeDelivery(adapter, scope, { token, now }), true)
    await finishLeadWake(adapter, scope, { token, delivered: true, now })
  }
  const stage = async () => Number((await readLeadWakeSlot(adapter, scope))?.expiry_stage)
  const claim = (generation: { token: string; deliveryStartedAt: number }, now: number) =>
    claimLeadWakeExpiryNotice(adapter, scope, { ...generation, now, pendingExpiryMs: expiryMs, leaseMs: 60_000 })
  try {
    // Upgrade path: a pre-expiry table gains both columns.
    adapter.requireSqlite().exec('DROP TABLE lead_wake_cadence')
    for (const id of ['20261012_lead_wake_cadence', '20261121_lead_wake_pending_expiry']) {
      await MIGRATIONS.find(m => m.id === id)!.up(adapter.requireSqlite(), 'sqlite')
    }
    let now = 1_800_000_000_000
    const first = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'a' })
    assert.ok('token' in first)
    await deliver(first.token, now)
    now += expiryMs
    const redeliveryA = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'a' })
    assert.ok('expiredRedelivery' in redeliveryA)
    await deliver(redeliveryA.token, now)
    const generationAt = now
    now += expiryMs
    const stale = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'a' })
    assert.ok('expired' in stale && stale.expired)
    assert.deepEqual(stale.expired, { token: redeliveryA.token, deliveryStartedAt: generationAt })
    assert.equal(await claim(stale.expired, generationAt + expiryMs - 1), undefined, 'a generation never notifies before its own expiry')

    // While that decision waits, the lead checks in and a new episode reaches its own redelivery.
    await acknowledgeLeadWake(adapter, scope)
    assert.equal(await stage(), 0)
    const next = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'b' })
    assert.ok('token' in next)
    await deliver(next.token, now)
    now += expiryMs
    const redeliveryB = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'b' })
    assert.ok('expiredRedelivery' in redeliveryB)
    await deliver(redeliveryB.token, now)
    const newerAt = now
    assert.equal(await claim(stale.expired, now + expiryMs), undefined, 'the stale decision cannot consume the newer generation')
    assert.equal(await stage(), 1)

    now = newerAt + expiryMs - 1
    assert.deepEqual(await reserveLeadWake(adapter, { ...base, now, fingerprint: 'b' }),
      { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_pending' })
    now += 1
    const own = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'b' })
    assert.ok('expired' in own && own.expired)
    assert.deepEqual(own.expired, { token: redeliveryB.token, deliveryStartedAt: newerAt })
    const settle = (owner: string) => {
      const fence = settleLeadWakeExpiryNoticeFence(scope, { ...own.expired!, owner })
      return adapter.requireSqlite().prepare(fence.sql).all(...fence.values).length === 1
    }
    const holder = await claim(own.expired, now)
    assert.ok(holder)
    assert.equal(await stage(), 2)
    assert.equal(await claim(own.expired, now + 59_999), undefined, 'the holder keeps the owed notice during its lease')
    const second = await claim(own.expired, now + 60_000)
    assert.ok(second && second !== holder, 'an owed notice left unsettled is reclaimable after the lease, under a new owner')
    assert.equal(settle(holder), false, 'the holder whose lease was reclaimed cannot settle')
    assert.equal(settle(second), true)
    assert.equal(await stage(), 3)
    assert.equal(settle(second), false)
    assert.equal(await claim(own.expired, now + 600_000), undefined, 'a settled notice is never reclaimed')
    assert.deepEqual(await reserveLeadWake(adapter, { ...base, now: now + 600_000, fingerprint: 'b' }),
      { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_pending_expired' }, 'a written notice is not offered again')
  } finally { await db.close() }
})

// A generation that leaves pending without a verified check-in must not hand its expiry stage to
// the next genuine generation (review finding 5ae181b0).
for (const exit of ['superseded', 'consumed'] as const) {
  test(`sqlite: a new generation after a ${exit} expired one gets its own redelivery and notice`, async () => {
    const db = await createTestMemoryDb()
    const adapter = db.getAdapter()
    const scope = { workspaceId: `ws-${exit}`, agentId: 'lead', sessionId: 'exact-session' }
    const expiryMs = 1_200_000
    const base = { ...scope, cooldownMs: 0, attentionOnly: false, taskId: 'task', reason: 'lead_event', pendingExpiryMs: expiryMs }
    const deliver = async (token: string, now: number) => {
      assert.equal(await beginLeadWakeDelivery(adapter, scope, { token, now }), true)
      await finishLeadWake(adapter, scope, { token, delivered: true, now })
    }
    const claim = (generation: { token: string; deliveryStartedAt: number }, now: number) =>
      claimLeadWakeExpiryNotice(adapter, scope, { ...generation, now, pendingExpiryMs: expiryMs, leaseMs: 60_000 })
    const settle = (generation: { token: string; deliveryStartedAt: number }, owner: string) => {
      const fence = settleLeadWakeExpiryNoticeFence(scope, { ...generation, owner })
      return adapter.requireSqlite().prepare(fence.sql).all(...fence.values).length === 1
    }
    const stage = async () => Number((await readLeadWakeSlot(adapter, scope))?.expiry_stage)
    try {
      // The first generation expires, is redelivered once, expires again and owes its notice.
      let now = 1_800_000_000_000
      const first = await reserveLeadWake(adapter, { ...base, now })
      assert.ok('token' in first)
      await deliver(first.token, now)
      now += expiryMs
      const redelivery = await reserveLeadWake(adapter, { ...base, now })
      assert.ok('expiredRedelivery' in redelivery)
      await deliver(redelivery.token, now)
      const oldAt = now
      now += expiryMs
      const oldDecision = await reserveLeadWake(adapter, { ...base, now })
      assert.ok('expired' in oldDecision && oldDecision.expired)
      const oldOwner = await claim(oldDecision.expired, now)
      assert.ok(oldOwner)
      assert.equal(await stage(), 2)

      // It leaves pending without a check-in while its notice is still unsettled.
      if (exit === 'superseded') await supersedeLeadWakeForActivity(adapter, scope, now + 1, now + 1)
      else await releaseConsumedLeadWake(adapter, scope, redelivery.token)
      assert.equal((await readLeadWakeSlot(adapter, scope))?.state, exit === 'superseded' ? 'superseded' : 'attention')
      if (exit === 'consumed') {
        // A consumed prompt acknowledges nothing: the claimed notice settles before a new generation.
        assert.deepEqual(await reserveLeadWake(adapter, { ...base, now: now + 1, fingerprint: 'next' }),
          { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_notice_owed', expired: oldDecision.expired })
        assert.equal(settle(oldDecision.expired, oldOwner), true)
      }

      // A new genuine generation starts its own expiry episode.
      now += 2
      const next = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'next' })
      assert.ok('token' in next)
      assert.equal(await stage(), 0, 'the new generation does not inherit the old expiry stage')
      assert.equal(settle(oldDecision.expired, oldOwner), false, 'the old notice owner cannot settle into the new generation')
      await deliver(next.token, now)
      assert.equal(await claim(oldDecision.expired, now + expiryMs), undefined, 'the old decision cannot claim the new generation')

      now += expiryMs - 1
      assert.deepEqual(await reserveLeadWake(adapter, { ...base, now, fingerprint: 'next' }),
        { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_pending' })
      now += 1
      const nextRedelivery = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'next' })
      assert.ok('expiredRedelivery' in nextRedelivery, 'the new generation gets its own single redelivery')
      await deliver(nextRedelivery.token, now)
      const nextAt = now
      now += expiryMs
      const decision = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'next' })
      assert.ok('expired' in decision && decision.expired)
      assert.deepEqual(decision.expired, { token: nextRedelivery.token, deliveryStartedAt: nextAt })
      assert.notEqual(nextAt, oldAt)
      const owner = await claim(decision.expired, now)
      assert.ok(owner, 'the new generation owes its own operator notice')
      assert.equal(settle(decision.expired, owner), true)
      for (const tick of [1, 2, 3]) {
        assert.deepEqual(await reserveLeadWake(adapter, { ...base, now: now + tick * 10_000, fingerprint: 'next' }),
          { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_pending_expired' }, 'repeated ticks never redeliver or notify again')
      }
      assert.equal(await claim(decision.expired, now + 600_000), undefined)
    } finally { await db.close() }
  })
}

// A redelivery that a downstream guard refuses (busy pane, composer input, native decision, hold)
// is not a new episode: the next delivered generation is the redelivery, and its expiry owes the notice.
test('sqlite: after a guard-refused redelivery the next expiry owes the notice instead of another redelivery', async () => {
  const db = await createTestMemoryDb()
  const adapter = db.getAdapter()
  const scope = { workspaceId: 'ws-refused', agentId: 'lead', sessionId: 'exact-session' }
  const expiryMs = 1_200_000
  const base = { ...scope, cooldownMs: 0, attentionOnly: false, taskId: 'task', reason: 'lead_event', pendingExpiryMs: expiryMs }
  const deliver = async (token: string, now: number) => {
    assert.equal(await beginLeadWakeDelivery(adapter, scope, { token, now }), true)
    await finishLeadWake(adapter, scope, { token, delivered: true, now })
  }
  const stage = async () => Number((await readLeadWakeSlot(adapter, scope))?.expiry_stage)
  try {
    let now = 1_800_000_000_000
    const first = await reserveLeadWake(adapter, { ...base, now })
    assert.ok('token' in first)
    await deliver(first.token, now)
    now += expiryMs
    const redelivery = await reserveLeadWake(adapter, { ...base, now })
    assert.ok('expiredRedelivery' in redelivery)
    await finishLeadWake(adapter, scope, { token: redelivery.token, delivered: false, now })
    assert.equal((await readLeadWakeSlot(adapter, scope))?.state, 'attention')
    assert.equal(await stage(), 1)

    now += 1
    const next = await reserveLeadWake(adapter, { ...base, now })
    assert.ok('token' in next && !('expiredRedelivery' in next))
    assert.equal(await stage(), 1, 'the refused redelivery keeps its episode stage')
    await deliver(next.token, now)
    const nextAt = now
    now += expiryMs
    const decision = await reserveLeadWake(adapter, { ...base, now })
    assert.ok('expired' in decision && decision.expired, 'the expiry owes the notice, not a second redelivery')
    assert.deepEqual(decision.expired, { token: next.token, deliveryStartedAt: nextAt })
    const owner = await claimLeadWakeExpiryNotice(adapter, scope, { ...decision.expired, now, pendingExpiryMs: expiryMs, leaseMs: 60_000 })
    assert.ok(owner)
    const fence = settleLeadWakeExpiryNoticeFence(scope, { ...decision.expired, owner })
    assert.equal(adapter.requireSqlite().prepare(fence.sql).all(...fence.values).length, 1)
    assert.equal(await stage(), 3)
  } finally { await db.close() }
})

// A consumed prompt does not acknowledge the work (lead ruling on finding 330bf114): a notice claimed
// before the release is delivered once or proven settled, never dropped or charged to the next generation.
for (const engine of ['sqlite', 'postgres'] as const) for (const race of ['settles after release', 'abandoned and reclaimed', 'settled before release'] as const) {
  test(`${engine}: a claimed expiry notice survives a consumed release (${race})`, {
    skip: engine === 'postgres' && !process.env.CODORQ_CADENCE_TEST_PG_URL
  }, async () => {
    const db = await createTestMemoryDb(engine === 'postgres' ? {
      dbEngine: 'postgres', postgres: { url: process.env.CODORQ_CADENCE_TEST_PG_URL!, host: '127.0.0.1', port: 55486, database: 'postgres' }
    } : {})
    const adapter = db.getAdapter()
    const scope = { workspaceId: 'ws-consumed-notice', agentId: 'lead', sessionId: 'exact-session' }
    const expiryMs = 1_200_000
    const leaseMs = 60_000
    const base = { ...scope, cooldownMs: 0, attentionOnly: false, taskId: 'task', reason: 'lead_event', pendingExpiryMs: expiryMs }
    const deliver = async (token: string, now: number) => {
      assert.equal(await beginLeadWakeDelivery(adapter, scope, { token, now }), true)
      await finishLeadWake(adapter, scope, { token, delivered: true, now })
    }
    const claim = (generation: { token: string; deliveryStartedAt: number }, now: number) =>
      claimLeadWakeExpiryNotice(adapter, scope, { ...generation, now, pendingExpiryMs: expiryMs, leaseMs })
    const settle = async (generation: { token: string; deliveryStartedAt: number }, owner: string) => {
      const fence = settleLeadWakeExpiryNoticeFence(scope, { ...generation, owner })
      if (engine === 'sqlite') return adapter.requireSqlite().prepare(fence.sql).all(...fence.values).length === 1
      let index = 0
      return (await adapter.requirePostgres().query(fence.sql.replace(/\?/g, () => `$${++index}`), fence.values)).rows.length === 1
    }
    const slot = async () => (await readLeadWakeSlot(adapter, scope))!
    try {
      let now = 1_800_000_000_000
      const first = await reserveLeadWake(adapter, { ...base, now })
      assert.ok('token' in first)
      await deliver(first.token, now)
      now += expiryMs
      const redelivery = await reserveLeadWake(adapter, { ...base, now })
      assert.ok('expiredRedelivery' in redelivery)
      await deliver(redelivery.token, now)
      now += expiryMs
      const decision = await reserveLeadWake(adapter, { ...base, now })
      assert.ok('expired' in decision && decision.expired)
      const generation = decision.expired
      const holder = await claim(generation, now)
      assert.ok(holder)

      if (race === 'settled before release') {
        assert.equal(await settle(generation, holder), true)
        await releaseConsumedLeadWake(adapter, scope, redelivery.token)
        assert.equal(Number((await slot()).expiry_stage), 0, 'a written notice ends its episode')
      } else {
        await releaseConsumedLeadWake(adapter, scope, redelivery.token)
        assert.equal((await slot()).state, 'attention')
        assert.equal(Number((await slot()).expiry_stage), 2, 'the release keeps the claimed notice')
        assert.deepEqual(await reserveLeadWake(adapter, { ...base, now: now + 1 }),
          { reason: 'routine_lead_wake_unprocessed', refusal: 'existing_notice_owed', expired: generation },
          'no new generation starts while the claimed notice is unsettled')
        assert.deepEqual(await reserveLeadWake(adapter, { ...base, now: now + 1, attentionOnly: true }),
          { reason: 'routine_lead_attention_coalesced' })
        assert.equal((await slot()).token, redelivery.token)
        if (race === 'settles after release') {
          assert.equal(await settle(generation, holder), true, 'the holder still writes the notice once')
        } else {
          assert.equal(await claim(generation, now + leaseMs - 1), undefined, 'the holder keeps its lease')
          const second = await claim(generation, now + leaseMs)
          assert.ok(second && second !== holder, 'an abandoned claim is reclaimable after its lease')
          assert.equal(await settle(generation, holder), false, 'the holder whose lease was reclaimed cannot settle')
          assert.equal(await settle(generation, second), true)
          now += leaseMs
        }
        assert.equal(Number((await slot()).expiry_stage), 0, 'settling after the release ends the episode')
        assert.equal(await settle(generation, holder), false)
      }
      assert.equal(await claim(generation, now + 600_000), undefined, 'a settled notice is never reclaimed')

      // The next genuine generation is independent: its own redelivery, then its own notice.
      now += 2
      const next = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'next' })
      assert.ok('token' in next)
      assert.equal(Number((await slot()).expiry_stage), 0)
      await deliver(next.token, now)
      now += expiryMs
      const nextRedelivery = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'next' })
      assert.ok('expiredRedelivery' in nextRedelivery, 'the new generation gets its own single redelivery')
      await deliver(nextRedelivery.token, now)
      now += expiryMs
      const nextDecision = await reserveLeadWake(adapter, { ...base, now, fingerprint: 'next' })
      assert.ok('expired' in nextDecision && nextDecision.expired)
      assert.equal(nextDecision.expired.token, nextRedelivery.token)
      const owner = await claim(nextDecision.expired, now)
      assert.ok(owner, 'the new generation owes its own notice')
      assert.equal(await settle(nextDecision.expired, owner), true)
      assert.equal(Number((await slot()).expiry_stage), 3)
    } finally { await db.close() }
  })
}
