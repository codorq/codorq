import assert from 'node:assert/strict'
import test from 'node:test'
import { executeCoreHostCommand, readCoreHostCommandRequest, type CoreHostCommandPorts } from '../src/core/credentials/core-host-command.js'

const input = { requestFd: 7, dataDir: '/fixture/data', hostFenceFile: '/private-host/fence.json' }
const request = { operation: 'initialize' as const, installationId: 'i', capability: 'x'.repeat(43) }
function fixture() {
  const events: string[] = []
  const operator = { installationId: 'i', issuerId: 'issuer', capabilityHash: 'a'.repeat(64), credentialDirectory: '/private-host/credentials', serverUrl: 'http://127.0.0.1:8787/mcp' }
  const registry = { host: 'fixture', port: 5432, database: 'fixture', user: 'fake', password: 'fixture-only', schema: 'work', ssl: false, sslRejectUnauthorized: true }
  const ports: CoreHostCommandPorts = {
    activationGate: () => { events.push('gate') },
    readRequest: fd => { assert.equal(fd, 7); events.push('read-fd'); return request },
    closeRequest: fd => { assert.equal(fd, 7); events.push('close-fd') },
    assertPaths: () => { events.push('paths') },
    readOperator: (dataDir, hostDir, id) => { assert.equal(dataDir, input.dataDir); assert.equal(hostDir, '/private-host'); assert.equal(id, 'i'); events.push('operator'); return operator },
    readRegistry: hostDir => { assert.equal(hostDir, '/private-host'); events.push('registry'); return registry },
    authenticate: (raw, config) => { events.push('authenticate'); if (raw.capability !== request.capability || config.capabilityHash !== operator.capabilityHash) throw new Error('auth refused') },
    provision: async (config, route, raw) => { events.push('exclusive-provision'); assert.equal(route, registry); assert.equal(config.hostFenceFile, input.hostFenceFile); assert.equal(raw.operation, 'initialize'); events.push('finish-and-close'); return { operation: 'initialize', generation: 1, state: 'active' } },
    print: value => { events.push('receipt'); assert.deepEqual(JSON.parse(value), { operation: 'initialize', generation: 1, state: 'active' }); assert.equal(value.includes(request.capability), false) }
  }
  return { events, ports, operator, registry }
}
test('core-host activation refusal precedes every FD config and provision port', async () => {
  const f = fixture(); const expected = new Error('feature incomplete')
  await assert.rejects(executeCoreHostCommand(input, { ...f.ports, activationGate: () => { throw expected } }), error => error === expected)
  assert.deepEqual(f.events, [])
})
test('core-host closes exact request FD and validates paths before config with receipt after closure', async () => {
  const f = fixture()
  await executeCoreHostCommand(input, f.ports)
  assert.deepEqual(f.events, ['gate', 'read-fd', 'close-fd', 'paths', 'operator', 'registry', 'authenticate', 'exclusive-provision', 'finish-and-close', 'receipt'])
})
test('core-host relative or contained locator and unsafe dirs refuse before config', async () => {
  for (const hostFenceFile of ['relative/fence.json', '/fixture/data/fence.json', '/fixture/fence.json']) {
    const f = fixture()
    await assert.rejects(executeCoreHostCommand({ ...input, hostFenceFile }, f.ports), /core_auth_private_repair_required/)
    assert.equal(f.events.includes('operator'), false)
  }
  const f = fixture()
  await assert.rejects(executeCoreHostCommand(input, { ...f.ports, assertPaths: () => { throw new Error('unsafe') } }), /core_auth_private_repair_required/)
  assert.equal(f.events.includes('operator'), false)
})
test('core-host missing mismatched or unsafe preprovisioned configs refuse before authentication or provision', async () => {
  for (const port of ['readOperator', 'readRegistry'] as const) {
    const f = fixture()
    await assert.rejects(executeCoreHostCommand(input, { ...f.ports, [port]: () => { throw new Error('missing private config') } }), /core_auth_private_repair_required/)
    assert.equal(f.events.includes('authenticate'), false)
    assert.equal(f.events.includes('exclusive-provision'), false)
  }
  const f = fixture()
  await assert.rejects(executeCoreHostCommand(input, { ...f.ports, readOperator: () => ({ ...f.operator, installationId: 'other' }) }), /core_auth_private_repair_required/)
  assert.equal(f.events.includes('exclusive-provision'), false)
})
test('core-host strict unknown fields or invalid capability refuse and never reach effects', async () => {
  for (const raw of [{ ...request, unknown: true }, { ...request, capability: 'bad' }]) {
    const f = fixture()
    await assert.rejects(executeCoreHostCommand(input, { ...f.ports, readRequest: () => raw }), /core_auth_private_repair_required/)
    assert.equal(f.events.includes('close-fd'), true)
    assert.equal(f.events.includes('paths'), false)
  }
  const f = fixture()
  await assert.rejects(executeCoreHostCommand(input, { ...f.ports, authenticate: () => { throw new Error('wrong capability') } }), /core_auth_private_repair_required/)
  assert.equal(f.events.includes('exclusive-provision'), false)
})
test('core-host FD read failure still closes exact FD and no config or receipt', async () => {
  const f = fixture()
  await assert.rejects(executeCoreHostCommand(input, { ...f.ports, readRequest: () => { throw new Error('bad descriptor') } }), /core_auth_private_repair_required/)
  assert.deepEqual(f.events, ['gate', 'close-fd'])
})
test('core-host exclusive refusal or failed final publication returns fixed error and no receipt', async () => {
  for (const reason of ['shared holder blocks exclusive', 'recorded fence locator mismatch', 'loss after precommit leaves pending', 'owned close failed']) {
    const f = fixture()
    await assert.rejects(executeCoreHostCommand(input, { ...f.ports, provision: async () => { throw new Error(reason) } }), /core_auth_private_repair_required/)
    assert.equal(f.events.includes('receipt'), false)
    assert.equal(f.events.at(-1), 'authenticate')
  }
})


test('shared host descriptor prefix closes before parsing and preserves gate exception identity', () => {
  const f = fixture()
  const value = readCoreHostCommandRequest(7, f.ports, raw => { f.events.push('parse'); return raw })
  assert.equal(value, request)
  assert.deepEqual(f.events, ['gate', 'read-fd', 'close-fd', 'parse'])
  const expected = new Error('gate closed')
  assert.throws(() => readCoreHostCommandRequest(7, { ...f.ports, activationGate: () => { throw expected } }, () => null), error => error === expected)
})

test('shared host descriptor prefix never closes invalid FD and normalizes close or parser errors', () => {
  const bad = fixture()
  assert.throws(() => readCoreHostCommandRequest(2, bad.ports, () => null), /core_auth_private_repair_required/)
  assert.deepEqual(bad.events, ['gate'])
  for (const failClose of [false, true]) {
    const f = fixture(); let parsed = false
    const ports = { ...f.ports, closeRequest: () => { f.events.push('close-fd'); if (failClose) throw new Error('private detail') } }
    assert.throws(() => readCoreHostCommandRequest(7, ports, () => { parsed = true; throw new Error('private detail') }), { message: 'core_auth_private_repair_required' })
    assert.equal(parsed, !failClose)
    assert.deepEqual(f.events, ['gate', 'read-fd', 'close-fd'])
  }
})
