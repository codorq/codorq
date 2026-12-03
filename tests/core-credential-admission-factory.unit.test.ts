import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import type pg from 'pg'
import { createCoreAdmissionConnectionFactory, holdCoreAdmission } from '../src/core/credentials/admission-lock.js'

function fixture(connect: (client: EventEmitter) => Promise<void>) {
  const client = new EventEmitter()
  let ends = 0; let queries = 0
  const raw = Object.assign(client, {
    connect: () => connect(client),
    end: async () => { ends++; client.emit('end') },
    query: async (sql: string) => { queries++; return { rows: [sql.includes('pg_try_advisory_lock') ? { locked: true, backendPid: 123 } : { unlocked: true }] } }
  }) as unknown as pg.Client
  return { client, factory: createCoreAdmissionConnectionFactory(() => raw), stats: () => ({ ends, queries }) }
}
test('trusted factory catches immediate connect-phase error before first await', async () => {
  const f = fixture(async client => {
    assert.equal(client.listenerCount('error'), 1)
    assert.equal(client.listenerCount('end'), 1)
    client.emit('error', new Error('immediate loss'))
  })
  let notifications = 0; let starts = 0
  await assert.rejects(holdCoreAdmission(f.factory, () => { starts++ }, () => { notifications++ }), /immediate loss/)
  assert.deepEqual(f.stats(), { ends: 1, queries: 0 })
  assert.equal(starts, 0)
  assert.equal(notifications, 1)
})
test('trusted factory cleans failed or asynchronously lost connect once with no duplicate notifications', async () => {
  for (const mode of ['reject', 'error', 'end'] as const) {
    const f = fixture(async client => {
      await Promise.resolve()
      if (mode === 'reject') throw new Error('connect rejected')
      client.emit(mode, ...(mode === 'error' ? [new Error('connect lost')] : []))
    })
    let notifications = 0
    await assert.rejects(holdCoreAdmission(f.factory, () => { throw new Error('must not start') }, () => { notifications++ }))
    f.client.emit('error', new Error('late failure'))
    assert.deepEqual(f.stats(), { ends: 1, queries: 0 })
    assert.equal(notifications, 1)
  }
})
test('trusted factory retains loss callback through lease handoff and closes once', async () => {
  const f = fixture(async () => {})
  let notifications = 0
  const lease = await holdCoreAdmission(f.factory, () => {}, () => { notifications++ })
  lease.assertOpen()
  assert.equal(f.client.listenerCount('error'), 1)
  f.client.emit('error', new Error('after handoff'))
  f.client.emit('end')
  assert.throws(lease.assertOpen, /lease_closed/)
  await Promise.all([lease.release(), lease.release()])
  assert.equal(notifications, 1)
  assert.deepEqual(f.stats(), { ends: 1, queries: 1 })
})
test('trusted factory successful handoff releases without reporting intentional close as loss', async () => {
  const f = fixture(async () => {})
  let notifications = 0
  const lease = await holdCoreAdmission(f.factory, () => {}, () => { notifications++ })
  await lease.release()
  assert.deepEqual(f.stats(), { ends: 1, queries: 2 })
  assert.equal(notifications, 0)
})

test('trusted factory aborts pending connect on loss and cleans owned client once', async () => {
  const f = fixture(client => {
    queueMicrotask(() => client.emit('end'))
    return new Promise<void>(() => {}) // Fake connect never settles; loss must abort it.
  })
  let notifications = 0
  await assert.rejects(holdCoreAdmission(f.factory, () => { throw new Error('must not start') }, () => { notifications++ }), /connection_lost/)
  assert.deepEqual(f.stats(), { ends: 1, queries: 0 })
  assert.equal(notifications, 1)
})
