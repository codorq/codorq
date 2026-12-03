import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type pg from 'pg'
import { acquireCoreMaintenanceLease, holdCoreAdmission, CORE_ADMISSION_LOCK_KEY } from '../src/core/credentials/admission-lock.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'

function fixture() {
  let shared = 0
  let exclusive = false
  const clients: (EventEmitter & { ends: number; queries: string[]; mode?: 'shared' | 'exclusive' })[] = []
  const factory = async (onLoss: (error: Error) => void) => {
    const client = Object.assign(new EventEmitter(), { ends: 0, queries: [] as string[], mode: undefined as 'shared' | 'exclusive' | undefined })
    client.on('error', onLoss)
    client.on('end', () => onLoss(new Error('injected end')))
    clients.push(client)
    return Object.assign(client, {
      query: async (sql: string, values: number[]) => {
        if (sql.includes('FROM pg_locks')) return { rows: [{ backendPid: 123, held: true }] }
        assert.deepEqual(values, [...CORE_ADMISSION_LOCK_KEY])
        client.queries.push(sql)
        if (sql.includes('pg_try_advisory_lock')) {
          const isShared = sql.includes('_shared')
          const locked = !exclusive && (isShared || shared === 0)
          if (locked) { client.mode = isShared ? 'shared' : 'exclusive'; if (isShared) shared++; else exclusive = true }
          return { rows: [{ locked, backendPid: 123 }] }
        }
        assert.match(sql, /pg_advisory_unlock/)
        if (client.mode === 'shared') shared--
        else if (client.mode === 'exclusive') exclusive = false
        client.mode = undefined
        return { rows: [{ unlocked: true }] }
      },
      end: async () => { client.ends++; client.emit('end') }
    }) as unknown as pg.Client
  }
  return { factory, clients }
}

test('admission refusal prevents marker/start and maintenance refusal prevents write', async () => {
  const f = fixture()
  const maintenance = await acquireCoreMaintenanceLease(f.factory, () => {})
  let effects = 0
  await assert.rejects(holdCoreAdmission(f.factory, () => { effects++ }, () => {}), /maintenance_in_progress/)
  await assert.rejects((async () => { await acquireCoreMaintenanceLease(f.factory, () => {}); effects++ })(), /maintenance_in_progress/)
  assert.equal(effects, 0)
  assert.equal(f.clients[1].ends, 1)
  assert.equal(f.clients[2].ends, 1)
  await maintenance.finish('closed')
})
test('admission lock precedes marker callback and release is idempotent', async () => {
  const f = fixture()
  const lease = await holdCoreAdmission(f.factory, () => { assert.match(f.clients[0].queries[0], /pg_try_advisory_lock_shared/); assert.equal(f.clients[0].ends, 0) }, () => {})
  lease.assertOpen()
  await Promise.all([lease.release(), lease.release()])
  assert.equal(f.clients[0].ends, 1)
  assert.equal(f.clients[0].queries.length, 2)
  assert.throws(lease.assertOpen, /lease_closed/)
})
test('exclusive maintenance refuses while shared admission held', async () => {
  const f = fixture()
  const shared = await holdCoreAdmission(f.factory, () => {}, () => {})
  await assert.rejects(acquireCoreMaintenanceLease(f.factory, () => {}), /maintenance_in_progress/)
  await shared.release()
  const maintenance = await acquireCoreMaintenanceLease(f.factory, () => {})
  await maintenance.assertClosed()
  await maintenance.finish('marker-aware-only')
  await maintenance.release()
  assert.equal(f.clients[2].ends, 1)
})
test('own connection loss invalidates shared and maintenance leases and notifies once', async () => {
  for (const exclusive of [false, true]) {
    const f = fixture(); let notifications = 0
    const lease = exclusive ? await acquireCoreMaintenanceLease(f.factory, () => { notifications++ }) : await holdCoreAdmission(f.factory, () => {}, () => { notifications++ })
    f.clients[0].emit('error', new Error('injected connection loss'))
    f.clients[0].emit('end')
    if ('assertClosed' in lease) await assert.rejects(Promise.resolve().then(() => lease.assertClosed()), /lease_closed/)
    else assert.throws(lease.assertOpen, /lease_closed/)
    assert.equal(notifications, 1)
    await lease.release()
    assert.equal(f.clients[0].queries.length, 1) // Never unlock via a lost connection.
    assert.equal(f.clients[0].ends, 1)
  }
})
test('core execution refuses admission and maintenance before connection effects', async () => {
  const principal: CorePrincipal = {
    credentialId: 'fixture', credentialExpiresAt: Number.MAX_SAFE_INTEGER, transportId: 'fixture', bindingGeneration: 1,
    actor: { installationId: 'fixture', workspaceId: 'w', namespace: 'n', agentId: 'a', runtimeSessionId: 's', family: 'codex', generation: 1, mode: 'core-credential' },
    scopes: [], roles: ['dev'], roleCeiling: ['dev']
  }
  const f = fixture()
  await assert.rejects(withCoreExecution(principal, () => holdCoreAdmission(f.factory, () => {}, () => {})), /context_refused/)
  await assert.rejects(withCoreExecution(principal, () => acquireCoreMaintenanceLease(f.factory, () => {})), /context_refused/)
  assert.equal(f.clients.length, 0)
})
