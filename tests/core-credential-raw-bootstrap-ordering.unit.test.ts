import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import type pg from 'pg'
import { createCoreAdmissionConnectionFactory } from '../src/core/credentials/admission-lock.js'
import { ProcessAdmission } from '../src/core/credentials/process-admission.js'
import { openOrderedRawBootstrap, type RawBootstrapDiscovery, type RawBootstrapValidated } from '../src/core/credentials/raw-bootstrap-ordering.js'

function discovery(): RawBootstrapDiscovery {
  return { locator: { format: 1, minimumReader: 1, requireCredentials: true, installationId: 'i', hostFenceFile: '/private-host/fence.json', hostDir: '/private-host' },
    operator: { installationId: 'i', issuerId: 'issuer', capabilityHash: 'a'.repeat(64), credentialDirectory: '/private-host/credentials', serverUrl: 'http://127.0.0.1:8787/mcp' },
    registry: { host: 'fixture', port: 5432, user: 'fake', password: 'fixture-only-not-real', database: 'fixture', schema: 'work', ssl: false, sslRejectUnauthorized: true } }
}
function fixture() {
  const events: string[] = []; const owner = new ProcessAdmission(); let received: RawBootstrapValidated | undefined
  const factory = createCoreAdmissionConnectionFactory(() => Object.assign(new EventEmitter(), {
    connect: async () => { events.push('connect') }, end: async () => {},
    query: async (sql: string) => { events.push(sql.includes('pg_try') ? 'lock' : 'unlock'); return { rows: [sql.includes('pg_try') ? { locked: true, backendPid: 123 } : { unlocked: true }] } }
  }) as unknown as pg.Client)
  const discovered = discovery()
  let fresh: RawBootstrapValidated = { ...discovery(), policy: { installationId: 'i', hostFenceFile: '/private-host/fence.json', generation: 7, readHostGeneration: () => 7 } }
  return { events, owner, discovered, set: (value: RawBootstrapValidated) => { fresh = value }, fresh: () => fresh, received: () => received,
    input: { dataDir: '/fixture/data', discovered, authenticate: () => { events.push('authenticate') } },
    ports: {
      admit: async (_registry: RawBootstrapDiscovery['registry'], before: () => void) => { await owner.acquire({ dataDir: '/fixture/data', engine: 'postgres', target: 'fixed' }, factory, before); return owner },
      readFresh: () => { events.push('fresh-policy'); owner.require('/fixture/data', 'postgres'); return fresh },
      open: async (validated: RawBootstrapValidated) => { events.push('adapter-store'); received = validated; return { close: async () => { events.push('backend-close') } } }
    } }
}
test('raw bootstrap authenticates before connection and reads authoritative values only under lease', async () => {
  const f = fixture()
  const result = await openOrderedRawBootstrap(f.input, f.ports)
  assert.deepEqual(f.events.slice(0, 5), ['authenticate', 'connect', 'lock', 'fresh-policy', 'adapter-store'])
  assert.equal(f.received(), f.fresh())
  assert.equal(f.received()!.policy.generation, 7) // No pre-lease generation exists to compare.
  await result.close()
  assert.ok(f.events.indexOf('backend-close') < f.events.indexOf('unlock'))
})
test('raw bootstrap authentication or descriptor route mismatch refuses before lease and journal', async () => {
  const f = fixture(); const expected = new Error('capability refused')
  await assert.rejects(openOrderedRawBootstrap({ ...f.input, authenticate: () => { throw expected } }, f.ports), error => error === expected)
  assert.equal(f.events.length, 0)
  await assert.rejects(openOrderedRawBootstrap({ ...f.input, descriptorRegistry: { ...f.discovered.registry, database: 'redirect' } }, f.ports), /enrollment_denied/)
  assert.deepEqual(f.events, ['authenticate'])
})
test('raw bootstrap canonical config or locator change refuses before adapter without retry', async () => {
  for (const key of ['locator', 'operator', 'registry'] as const) {
    const f = fixture(); const current = f.fresh()
    f.set({ ...current, [key]: { ...current[key], ...(key === 'locator' ? { hostFenceFile: '/changed/fence.json' } : key === 'operator' ? { issuerId: 'changed' } : { schema: 'changed' }) } })
    await assert.rejects(openOrderedRawBootstrap(f.input, f.ports), /enrollment_denied/)
    assert.equal(f.received(), undefined)
    assert.equal(f.events.filter(event => event === 'connect').length, 1)
    assert.equal(f.events.includes('adapter-store'), false)
  }
})
test('raw bootstrap pending revoked or mismatching fresh policy refuses under lease', async () => {
  const f = fixture()
  await assert.rejects(openOrderedRawBootstrap(f.input, { ...f.ports, readFresh: () => { f.owner.require('/fixture/data', 'postgres'); throw new Error('pending or revoked fence') } }), /pending or revoked/)
  assert.equal(f.received(), undefined)
  const other = fixture()
  other.set({ ...other.fresh(), policy: { ...other.fresh().policy, installationId: 'other' } })
  await assert.rejects(openOrderedRawBootstrap(other.input, other.ports), /enrollment_denied/)
  assert.equal(other.received(), undefined)
})
test('raw bootstrap required-auth locator and matching canonical route allow fresh current generation', async () => {
  const f = fixture()
  const result = await openOrderedRawBootstrap({ ...f.input, descriptorRegistry: { ...f.discovered.registry } }, f.ports)
  assert.equal(f.received()!.locator.requireCredentials, true)
  assert.equal(f.received()!.policy.generation, 7)
  assert.notEqual(f.received()!.operator, f.discovered.operator)
  await result.close()
})
test('raw bootstrap revalidation refusal leaves another retained shared context valid', async () => {
  const f = fixture()
  const first = await openOrderedRawBootstrap(f.input, f.ports)
  f.set({ ...f.fresh(), registry: { ...f.fresh().registry, database: 'changed' } })
  await assert.rejects(openOrderedRawBootstrap(f.input, f.ports), /enrollment_denied/)
  f.owner.require('/fixture/data', 'postgres')
  assert.equal(f.events.filter(event => event === 'connect').length, 1)
  assert.equal(f.events.includes('unlock'), false)
  await first.close()
})
