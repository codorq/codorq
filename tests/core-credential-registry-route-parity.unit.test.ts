import assert from 'node:assert/strict'
import test from 'node:test'
import { assertRegistryRouteParity, assertMarkerRegistryParity } from '../src/core/credentials/registry-route-parity.js'
import type { PrivateRegistryConnection } from '../src/core/credentials/private-registry-config.js'
import type { PostgresConfig } from '../src/config.js'

const registry: PrivateRegistryConnection = { host: '127.0.0.1', port: 5432, database: 'fixture', user: 'fixture-user', password: 'fixture-secret-only', schema: 'work', ssl: true, sslRejectUnauthorized: true }
const app = (): PostgresConfig => ({ ...registry })
test('explicit equal registry route config passes with canonical rejectUnauthorized default', () => {
  assertRegistryRouteParity(app(), registry)
  assertRegistryRouteParity({ ...app(), sslRejectUnauthorized: undefined }, registry)
})
test('URL and missing explicit user password schema refuse without fallback', () => {
  for (const url of ['postgres://fixture/fixture', '']) assert.throws(() => assertRegistryRouteParity({ ...app(), url }, registry), /core_auth_registry_route_mismatch/)
  for (const key of ['user', 'password', 'schema'] as const) for (const value of [undefined, '']) {
    assert.throws(() => assertRegistryRouteParity({ ...app(), [key]: value }, registry), /core_auth_registry_route_mismatch/)
  }
})
test('each explicit route field and secret mismatch refuses including aliases and SSL defaults', () => {
  const changes: Partial<PostgresConfig>[] = [{ host: 'localhost' }, { port: 5433 }, { database: 'other' }, { user: 'other' }, { schema: 'other' }, { ssl: false }, { sslRejectUnauthorized: false }, { password: 'other-secret' }, { ssl: undefined }]
  for (const changed of changes) assert.throws(() => assertRegistryRouteParity({ ...app(), ...changed }, registry), /core_auth_registry_route_mismatch/)
  assert.throws(() => assertRegistryRouteParity(app(), { ...registry, ssl: false }), /core_auth_registry_route_mismatch/)
})
test('route refusal has a fixed diagnostic without secrets route values or digests', () => {
  try { assertRegistryRouteParity({ ...app(), password: 'private-mismatch' }, registry); assert.fail() }
  catch (error) {
    assert.equal((error as Error).message, 'core_auth_registry_route_mismatch')
    for (const value of ['private-mismatch', registry.password, registry.host, registry.user, registry.database]) assert.equal(String(error).includes(value), false)
  }
})
test('marker absent preserves legacy and never reads registry; nonPG marker refuses', () => {
  let reads = 0
  const readRegistry = () => { reads++; return registry }
  for (const engine of ['postgres', 'sqlite']) assertMarkerRegistryParity({ engine, postgres: { ...app(), url: 'legacy-url' } }, { readMarker: () => { throw { code: 'ENOENT' } }, readRegistry })
  assert.equal(reads, 0)
  assert.throws(() => assertMarkerRegistryParity({ engine: 'sqlite', postgres: app() }, { readMarker: () => {}, readRegistry }), /core_auth_registry_route_mismatch/)
  assert.equal(reads, 0)
})
test('permission corrupt and unknown marker or registry failures refuse before DB', () => {
  let db = 0; let reads = 0
  for (const failure of [{ code: 'EACCES' }, { code: 'EIO' }, new Error('unknown marker')]) {
    assert.throws(() => {
      assertMarkerRegistryParity({ engine: 'postgres', postgres: app() }, { readMarker: () => { throw failure }, readRegistry: () => { reads++; return registry } }); db++
    }, /core_auth_registry_route_mismatch/)
  }
  assert.throws(() => {
    assertMarkerRegistryParity({ engine: 'postgres', postgres: app() }, { readMarker: () => {}, readRegistry: () => { throw new Error('corrupt private registry') } }); db++
  }, /core_auth_registry_route_mismatch/)
  assert.equal(db, 0); assert.equal(reads, 0)
})
test('fake ordinary startup checks reader then parity under lease before DB factory', async () => {
  for (const mismatch of [false, true]) {
    const events: string[] = []; let held = false
    const fakeAcquire = async (beforeMarker: () => void) => { events.push('lease'); held = true; beforeMarker() }
    const start = async () => {
      await fakeAcquire(() => {
        assert.equal(held, true); events.push('reader-gate')
        assertMarkerRegistryParity({ engine: 'postgres', postgres: mismatch ? { ...app(), schema: 'other' } : app() }, {
          readMarker: () => { assert.equal(held, true); events.push('marker') },
          readRegistry: () => { assert.equal(held, true); events.push('registry'); return registry }
        })
      })
      events.push('DB-factory')
    }
    if (mismatch) { await assert.rejects(start(), /core_auth_registry_route_mismatch/); assert.equal(events.includes('DB-factory'), false) }
    else { await start(); assert.deepEqual(events, ['lease', 'reader-gate', 'marker', 'registry', 'DB-factory']) }
  }
})
