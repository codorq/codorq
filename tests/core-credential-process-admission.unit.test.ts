import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type pg from 'pg'
import { createCoreAdmissionConnectionFactory } from '../src/core/credentials/admission-lock.js'
import { ProcessAdmission, admissionSetup, requireAdmission } from '../src/core/credentials/process-admission.js'

const domain = { dataDir: '/owned/data', engine: 'postgres', target: 'trusted-db/schema' }
function fixture() {
  let connections = 0; let ends = 0
  const client = new EventEmitter()
  const factory = createCoreAdmissionConnectionFactory(() => {
    connections++
    return Object.assign(client, { connect: async () => {}, end: async () => { ends++; client.emit('end') },
      query: async (sql: string) => ({ rows: [sql.includes('pg_try') ? { locked: true, backendPid: 123 } : { unlocked: true }] }) }) as unknown as pg.Client
  })
  return { factory, client, stats: () => ({ connections, ends }) }
}
test('process admission shares concurrent acquisition and reruns every marker under held matching lease', async () => {
  const owner = new ProcessAdmission(); const f = fixture(); let markers = 0
  const marker = () => { owner.require(domain.dataDir, domain.engine); markers++ }
  await Promise.all([owner.acquire(domain, f.factory, marker), owner.acquire(domain, f.factory, marker)])
  await owner.acquire({ ...domain, dataDir: '/owned/./data' }, f.factory, marker)
  assert.equal(markers, 3); assert.equal(f.stats().connections, 1)
  for (const changed of [{ dataDir: '/other' }, { target: 'other-db' }]) await assert.rejects(owner.acquire({ ...domain, ...changed }, f.factory, marker), /domain_mismatch/)
  await owner.release()
})
test('PostgreSQL admission is mandatory without marker and settled intentional close permits fresh same-domain lease', async () => {
  const owner = new ProcessAdmission(); const f = fixture()
  assert.throws(() => requireAdmission(undefined, domain.dataDir, 'postgres'), /admission_required/)
  assert.throws(() => owner.require(domain.dataDir, 'postgres'), /admission_required/)
  let guards = 0
  const marker = () => { guards++ }
  await owner.acquire(domain, f.factory, marker)
  await Promise.all([owner.release(), owner.release()])
  const second = fixture()
  await owner.acquire(domain, second.factory, marker)
  assert.equal(guards, 2)
  assert.notEqual(f.client, second.client)
  assert.deepEqual(f.stats(), { connections: 1, ends: 1 })
  assert.deepEqual(second.stats(), { connections: 1, ends: 0 })
  await owner.release()
})
test('held loss notifies once including late handlers and never reacquires', async () => {
  const owner = new ProcessAdmission(); const f = fixture(); let losses = 0
  await owner.acquire(domain, f.factory, () => {})
  owner.onLost(() => { losses++ })
  f.client.emit('error', new Error('injected'))
  f.client.emit('end')
  owner.onLost(() => { losses++ })
  assert.equal(losses, 2)
  assert.throws(() => owner.require(domain.dataDir, 'postgres'), /admission_lost/)
  await assert.rejects(owner.acquire(domain, f.factory, () => {}), /admission_lost/)
  await owner.release()
  assert.equal(f.stats().connections, 1)
})
test('setup loss cleans owned resources once and late setup refuses publication', async () => {
  const owner = new ProcessAdmission(); const f = fixture(); let closed = 0
  await owner.acquire(domain, f.factory, () => {})
  const setup = admissionSetup(owner, domain.dataDir, domain.engine)
  await setup.add(() => { closed++ })
  f.client.emit('error', new Error('setup lost'))
  await assert.rejects(setup.add(() => { closed++ }), /admission_lost/)
  assert.throws(setup.check, /admission_lost/)
  await Promise.all([setup.close(), setup.close()])
  assert.equal(closed, 2)
  await owner.release()
})
test('startup connect refusal preserves original error when end fails and never invokes runtime loss handlers', async () => {
  const owner = new ProcessAdmission(); let losses = 0; let closes = 0
  owner.onLost(() => { losses++ })
  const expected = new Error('original connect error')
  const client = Object.assign(new EventEmitter(), { connect: async () => { throw expected }, end: async () => { closes++; throw new Error('cleanup error') } }) as unknown as pg.Client
  await assert.rejects(owner.acquire(domain, createCoreAdmissionConnectionFactory(() => client), () => { throw new Error('must not start') }), error => error === expected)
  assert.equal(closes, 1); assert.equal(losses, 0)
})
test('SQLite legacy marker path uses no factory and reference close releases only last context', async () => {
  const owner = new ProcessAdmission(); const f = fixture(); let markers = 0
  await owner.acquire({ ...domain, engine: 'sqlite' }, f.factory, () => { markers++ })
  requireAdmission(undefined, domain.dataDir, 'sqlite')
  assert.equal(markers, 1); assert.equal(f.stats().connections, 0)
  await owner.acquire(domain, f.factory, () => {})
  const a = owner.retain(); const b = owner.retain()
  await a(); owner.require(domain.dataDir, 'postgres')
  await b(); assert.equal(f.stats().ends, 1)
})

test('failing second caller guard preserves shared lease and retained first context', async () => {
  const owner = new ProcessAdmission(); const f = fixture()
  await owner.acquire(domain, f.factory, () => {})
  const closeFirst = owner.retain()
  const expected = new Error('second caller marker refused')
  await assert.rejects(owner.acquire(domain, f.factory, () => { throw expected }), error => error === expected)
  owner.require(domain.dataDir, 'postgres')
  assert.deepEqual(f.stats(), { connections: 1, ends: 0 })
  let guards = 0
  await owner.acquire(domain, f.factory, () => { guards++ })
  assert.equal(guards, 1)
  await closeFirst()
  assert.equal(f.stats().ends, 1)
})
test('initial factory failure preserves same error for concurrent subsequent and late observers without host loss', async () => {
  const owner = new ProcessAdmission(); let notifications = 0; let attempts = 0; let closes = 0
  const expected = new Error('initial exact connect refusal')
  let rejectConnect!: (error: Error) => void
  const client = Object.assign(new EventEmitter(), {
    connect: () => new Promise<void>((_resolve, reject) => { rejectConnect = reject }),
    end: async () => { closes++ }
  }) as unknown as pg.Client
  const factory = createCoreAdmissionConnectionFactory(() => { attempts++; return client })
  owner.onLost(() => { notifications++ })
  const a = owner.acquire(domain, factory, () => { throw new Error('must not reach marker') })
  const b = owner.acquire(domain, factory, () => { throw new Error('must not reach marker') })
  await Promise.resolve()
  rejectConnect(expected)
  const result = await Promise.allSettled([a, b])
  for (const item of result) { assert.equal(item.status, 'rejected'); if (item.status === 'rejected') assert.equal(item.reason, expected) }
  owner.onLost(() => { notifications++ })
  await assert.rejects(owner.acquire(domain, factory, () => {}), error => error === expected)
  assert.throws(() => owner.require(domain.dataDir, 'postgres'), error => error === expected)
  assert.equal(notifications, 0); assert.equal(attempts, 1); assert.equal(closes, 1)
})
test('initial concurrent all-guard refusal closes only unretained startup once with no running-host loss', async () => {
  const owner = new ProcessAdmission(); const f = fixture(); let notifications = 0
  owner.onLost(() => { notifications++ })
  const expected = new Error('all initial markers refuse')
  const fail = () => { throw expected }
  const result = await Promise.allSettled([owner.acquire(domain, f.factory, fail), owner.acquire(domain, f.factory, fail)])
  for (const item of result) { assert.equal(item.status, 'rejected'); if (item.status === 'rejected') assert.equal(item.reason, expected) }
  assert.deepEqual(f.stats(), { connections: 1, ends: 1 })
  owner.onLost(() => { notifications++ })
  await assert.rejects(owner.acquire(domain, f.factory, () => {}), error => error === expected)
  assert.equal(notifications, 0)
})
test('initial failing guard does not close lease while concurrent caller can succeed', async () => {
  const owner = new ProcessAdmission(); const f = fixture()
  const expected = new Error('one caller guard refuses')
  const result = await Promise.allSettled([
    owner.acquire(domain, f.factory, () => { throw expected }),
    owner.acquire(domain, f.factory, async () => { await Promise.resolve() })
  ])
  assert.equal(result[0].status, 'rejected'); assert.equal(result[1].status, 'fulfilled')
  owner.require(domain.dataDir, 'postgres')
  assert.deepEqual(f.stats(), { connections: 1, ends: 0 })
  await owner.release()
})

test('loss during deferred init closes newly created late resources after initial cleanup', async () => {
  const owner = new ProcessAdmission(); const f = fixture()
  await owner.acquire(domain, f.factory, () => {})
  const setup = admissionSetup(owner, domain.dataDir, domain.engine)
  let resources = 0; let closes = 0; let complete!: () => void
  const clean = () => { resources = 0; closes++ }
  await setup.add(clean)
  const init = new Promise<void>(resolve => { complete = resolve }).then(() => { resources++ })
  f.client.emit('error', new Error('loss while init awaits'))
  await setup.close()
  assert.equal(closes, 1)
  complete(); await init
  assert.equal(resources, 1)
  await assert.rejects(setup.afterSetup(clean), /admission_lost/)
  assert.equal(resources, 0); assert.equal(closes, 2)
  await setup.close(); assert.equal(closes, 2)
  await owner.release()
})
test('successful init completion leaves cleanup registered once', async () => {
  const owner = new ProcessAdmission(); const f = fixture(); let closes = 0
  await owner.acquire(domain, f.factory, () => {})
  const setup = admissionSetup(owner, domain.dataDir, domain.engine)
  await setup.add(() => { closes++ })
  await setup.afterSetup(() => { closes++ })
  assert.equal(closes, 0)
  await setup.close(); assert.equal(closes, 1)
  await owner.release()
})

test('same-domain reopen waits for intentional close completion and takes a fresh client and marker', async () => {
  const owner = new ProcessAdmission(); const clients: EventEmitter[] = []
  let finishClose!: () => void; let guards = 0
  const factory = createCoreAdmissionConnectionFactory(() => {
    const number = clients.length; const client = new EventEmitter(); clients.push(client)
    return Object.assign(client, { connect: async () => {},
      query: async (sql: string) => ({ rows: [sql.includes('pg_try') ? { locked: true, backendPid: 123 + number } : { unlocked: true }] }),
      end: async () => { if (number === 0) await new Promise<void>(resolve => { finishClose = resolve }); client.emit('end') }
    }) as unknown as pg.Client
  })
  const marker = () => { guards++ }
  await owner.acquire(domain, factory, marker)
  const close = owner.release()
  const reopenA = owner.acquire(domain, factory, marker)
  const reopenB = owner.acquire(domain, factory, marker)
  await Promise.resolve(); await Promise.resolve()
  assert.equal(clients.length, 1)
  finishClose(); await close; await Promise.all([reopenA, reopenB])
  assert.equal(clients.length, 2); assert.notEqual(clients[0], clients[1]); assert.equal(guards, 3)
  await owner.release()
})
test('failed intentional close is terminal and never creates a replacement connection', async () => {
  const owner = new ProcessAdmission(); let clients = 0
  const expected = new Error('owned end failed')
  const factory = createCoreAdmissionConnectionFactory(() => {
    clients++
    return Object.assign(new EventEmitter(), { connect: async () => {}, end: async () => { throw expected },
      query: async (sql: string) => ({ rows: [sql.includes('pg_try') ? { locked: true, backendPid: 123 } : { unlocked: true }] }) }) as unknown as pg.Client
  })
  await owner.acquire(domain, factory, () => {})
  await assert.rejects(owner.release(), error => error === expected)
  await assert.rejects(owner.acquire(domain, factory, () => {}), error => error === expected)
  assert.equal(clients, 1)
})
