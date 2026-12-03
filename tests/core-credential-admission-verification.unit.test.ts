import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type pg from 'pg'
import { acquireCoreMaintenanceLease, holdCoreAdmission, CORE_ADMISSION_LOCK_KEY } from '../src/core/credentials/admission-lock.js'

function fixture(shared: boolean) {
  const emitter = new EventEmitter()
  let response: 'held' | 'missing' | 'wrong-mode' | 'wrong-pid' | 'failure' = 'held'
  let connects = 0; let closes = 0; let notifications = 0
  const calls: string[] = []
  const factory = async (onLoss: (error: Error) => void) => {
    emitter.on('error', onLoss)
    emitter.on('end', () => onLoss(new Error('injected end')))
    connects++
    return Object.assign(emitter, {
      query: async (sql: string, values: unknown[]) => {
        calls.push(sql)
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true, backendPid: 123 }] }
        if (sql.includes('FROM pg_locks')) {
          assert.deepEqual(values, [...CORE_ADMISSION_LOCK_KEY, 123, shared ? 'ShareLock' : 'ExclusiveLock'])
          for (const fragment of ["locktype = 'advisory'", 'AND granted', 'pid = pg_backend_pid()', 'pid = $3::int', 'classid = $1::oid', 'objid = $2::oid', 'objsubid = 2', 'mode = $4', 'current_database()']) assert.ok(sql.includes(fragment), fragment)
          if (response === 'failure') throw new Error('injected query failure')
          return { rows: [{ held: response !== 'missing' && response !== 'wrong-mode', backendPid: response === 'wrong-pid' ? 456 : 123 }] }
        }
        assert.match(sql, /pg_advisory_unlock/)
        return { rows: [{ unlocked: true }] }
      }, end: async () => { closes++; emitter.emit('end') }
    }) as unknown as pg.Client
  }
  return { factory, emitter, calls, set: (value: typeof response) => { response = value }, loss: () => { notifications++ }, stats: () => ({ connects, closes, notifications }) }
}
test('async lease verification checks exact lock on same dedicated backend for both modes', async () => {
  for (const shared of [true, false]) {
    const f = fixture(shared)
    const lease = shared ? await holdCoreAdmission(f.factory, () => {}, f.loss) : await acquireCoreMaintenanceLease(f.factory, f.loss)
    if ('verifyHeld' in lease) await lease.verifyHeld()
    else await lease.assertClosed()
    assert.equal(f.calls.length, 2)
    assert.equal(f.stats().connects, 1)
    await lease.release()
    assert.equal(f.stats().closes, 1)
  }
})
test('async verification failure missing lock wrong mode or backend invalidates without reacquire', async () => {
  for (const shared of [true, false]) for (const result of ['failure', 'missing', 'wrong-mode', 'wrong-pid'] as const) {
    const f = fixture(shared)
    const lease = shared ? await holdCoreAdmission(f.factory, () => {}, f.loss) : await acquireCoreMaintenanceLease(f.factory, f.loss)
    f.set(result)
    const verify = () => 'verifyHeld' in lease ? lease.verifyHeld() : Promise.resolve(lease.assertClosed())
    await assert.rejects(verify())
    await assert.rejects(verify())
    f.emitter.emit('error', new Error('later error'))
    assert.equal(f.stats().notifications, 1)
    assert.equal(f.stats().connects, 1)
    assert.equal(f.calls.length, 2)
    await lease.release()
    assert.equal(f.calls.length, 2)
    assert.equal(f.stats().closes, 1)
  }
})
test('async maintenance assertion must settle before next operation callback', async () => {
  const f = fixture(false)
  const lease = await acquireCoreMaintenanceLease(f.factory, f.loss)
  f.set('missing')
  let writes = 0
  await assert.rejects((async () => { await lease.assertClosed(); writes++ })())
  assert.equal(writes, 0)
  await lease.finish('closed')
})
