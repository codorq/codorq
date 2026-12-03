import { ownCoreHttpRuntime } from '../src/core/credentials/http-runtime-ownership.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreEffectSweep, assertTrustedCoreEffectHost } from '../src/core/credentials/effect-sweep.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'
import type pg from 'pg'

test('effect sweep stops at null and bounds nonempty attempts at four with admission each time', async () => {
  let checks = 0, claims = 0
  const full = createCoreEffectSweep({ check: () => { checks++ }, drainOne: async () => { claims++; return {} } })
  await full.sweep()
  assert.equal(checks, 4); assert.equal(claims, 4)
  const empty = createCoreEffectSweep({ check: () => { checks++ }, drainOne: async () => { claims++; return null } })
  await empty.sweep()
  assert.equal(checks, 5); assert.equal(claims, 5)
})

test('admission loss before next claim refuses, without a second attempt', async () => {
  let claims = 0
  const sweep = createCoreEffectSweep({ check: () => { if (claims) throw Error('lost') }, drainOne: async () => { claims++; return {} } })
  await assert.rejects(sweep.sweep(), /lost/)
  assert.equal(claims, 1)
})

test('stop prevents new claims while the caller can await the already issued operation', async () => {
  let finish!: () => void, claims = 0, done = false
  const pending = new Promise<void>(resolve => { finish = resolve })
  const sweep = createCoreEffectSweep({ check: () => {}, drainOne: async () => { claims++; await pending; return {} } })
  const run = sweep.sweep().then(() => { done = true })
  sweep.stop(); assert.equal(done, false)
  finish(); await run; await sweep.sweep()
  assert.equal(claims, 1)
})

test('credential and transaction contexts refuse before admission or claim', async () => {
  let checks = 0, claims = 0
  const sweep = createCoreEffectSweep({ check: () => { checks++ }, drainOne: async () => { claims++; return null } })
  await assert.rejects(withCoreExecution({} as CorePrincipal, () => sweep.sweep()), /core_effect_delivery_unverified/)
  await assert.rejects(withPostgresTransactionClient({} as pg.Pool, {} as pg.PoolClient, () => sweep.sweep()), /core_auth_database_lifecycle_refused/)
  assert.equal(checks, 0); assert.equal(claims, 0)
})

test('host consume boundary rechecks admission and propagates refusal; failed sweep has no retry', async () => {
  assert.throws(() => assertTrustedCoreEffectHost(() => { throw Error('lost') }), /lost/)
  let claims = 0
  const sweep = createCoreEffectSweep({ check: () => {}, drainOne: async () => { claims++; throw Error('claim') } })
  await assert.rejects(sweep.sweep(), /claim/)
  assert.equal(claims, 1)
})

test('existing HTTP owner single-flights effects, stops scheduling and awaits issued work before shutdown', async () => {
  let tick!: () => void, finish!: () => void, claims = 0, shutdown = false
  const pending = new Promise<void>(resolve => { finish = resolve })
  const effects = createCoreEffectSweep({ check: () => {}, drainOne: async () => { claims++; await pending; return {} } })
  const runtime = await ownCoreHttpRuntime({
    listen: async () => {}, stopAccept: async () => {}, closeConnections: () => {}, onError: () => {},
    startSweep: callback => { tick = callback; return () => effects.stop() },
    sweep: () => effects.sweep(), shutdown: async () => { shutdown = true }, failed: () => {}
  })
  tick(); tick(); await Promise.resolve(); assert.equal(claims, 1)
  const closing = runtime.close(); assert.equal(shutdown, false)
  tick(); finish(); await closing
  assert.equal(claims, 1); assert.equal(shutdown, true)
})
