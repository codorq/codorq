import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type pg from 'pg'
import { beginOrdinaryAdmission } from '../src/core/credentials/ordinary-entrypoint-admission.js'
import { ProcessAdmission } from '../src/core/credentials/process-admission.js'
import { createCoreAdmissionConnectionFactory } from '../src/core/credentials/admission-lock.js'

// Pure owner semantics: fake client, no runtime pg, filesystem, timers or ports.
const domain = { dataDir: '/owned/data', engine: 'postgres', target: 'fixture-route' }
function fixture() {
  const owner = new ProcessAdmission()
  const client = new EventEmitter()
  const events: string[] = []
  let connections = 0, ends = 0
  const factory = createCoreAdmissionConnectionFactory(() => {
    connections++
    return Object.assign(client, {
      connect: async () => { events.push('connect') },
      end: async () => { ends++; events.push('release'); client.emit('end') },
      query: async (sql: string) => ({ rows: [sql.includes('pg_try') ? { locked: true, backendPid: 123 } : { unlocked: true }] })
    }) as unknown as pg.Client
  })
  const acquire = async (guard: () => void | Promise<void>) => {
    await owner.acquire(domain, factory, guard)
    return owner
  }
  const begin = (guard: () => void | Promise<void> = () => { events.push('guard') }) =>
    beginOrdinaryAdmission({ ...domain, acquire, guard })
  return { owner, client, events, begin, stats: () => ({ connections, ends }) }
}

test('refused guard runs under acquired lease and prevents caller factory', async () => {
  const f = fixture()
  const denied = new Error('fixture_guard_refused')
  let factories = 0
  await assert.rejects((async () => {
    await f.begin(() => {
      f.owner.require(domain.dataDir, domain.engine)
      f.events.push('guard')
      throw denied
    })
    factories++
  })(), error => error === denied)
  assert.equal(factories, 0)
  assert.deepEqual(f.events, ['connect', 'guard', 'release'])
  assert.deepEqual(f.stats(), { connections: 1, ends: 1 })
})

test('retained lease is registered first and released after resources exactly once', async () => {
  const f = fixture()
  const { setup } = await f.begin()
  try {
    await setup.add(() => { f.owner.require(domain.dataDir, domain.engine); f.events.push('db-close') })
    await setup.add(() => { f.events.push('service-close') })
    await Promise.all([setup.close(), setup.close()])
    assert.deepEqual(f.events, ['connect', 'guard', 'service-close', 'db-close', 'release'])
    assert.deepEqual(f.stats(), { connections: 1, ends: 1 })
  } finally { await setup.close() }
})

test('loss closes probes and a late resource closes immediately without publication', async () => {
  const f = fixture()
  const { setup } = await f.begin()
  let closes = 0, published = false
  try {
    await setup.add(() => { closes++ })
    f.client.emit('error', new Error('fixture_connection_lost'))
    await assert.rejects((async () => {
      await setup.add(() => { closes++ })
      published = true
    })(), /core_auth_admission_lost/)
    assert.throws(setup.check, /core_auth_admission_lost/)
    await setup.close()
    assert.equal(closes, 2)
    assert.equal(published, false)
    assert.deepEqual(f.stats(), { connections: 1, ends: 1 })
  } finally { await setup.close() }
})

test('up-shaped shared owner keeps lease until both context and web references close', async () => {
  const f = fixture()
  const up = await f.begin()
  let web: Awaited<ReturnType<typeof f.begin>> | undefined
  try {
    web = await f.begin()
    await up.setup.add(() => { f.events.push('up-db-close') })
    await web.setup.add(() => { f.events.push('web-db-close') })
    await web.setup.close()
    f.owner.require(domain.dataDir, domain.engine)
    assert.deepEqual(f.stats(), { connections: 1, ends: 0 })
    await up.setup.close()
    await web.setup.close()
    assert.deepEqual(f.events, ['connect', 'guard', 'guard', 'web-db-close', 'up-db-close', 'release'])
    assert.deepEqual(f.stats(), { connections: 1, ends: 1 })
  } finally { await web?.setup.close(); await up.setup.close() }
})
