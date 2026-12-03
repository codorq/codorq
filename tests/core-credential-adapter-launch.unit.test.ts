import assert from 'node:assert/strict'
import test from 'node:test'
import { executeCoreAdapterLaunch, type CoreAdapterLaunchPorts } from '../src/core/credentials/adapter-launch.js'
import { assertCoreCredentialActivationReady, CORE_CREDENTIAL_ACTIVATION_READY } from '../src/core/credentials/activation.js'

// SOURCE ONLY / UNRUN: injected ports, no FD/file/DB/SDK/process/network access.
const input = { requestFd: 7, dataDir: '/fixture/data', hostFenceFile: '/private-host/fence.json' }
const credentialId = '00000000-0000-4000-8000-000000000001'
const locator = { format: 1, installationId: 'i', credentialId }
const canary = 'synthetic-private-canary-never-output'
function fixture() {
  const events: string[] = []
  const policy = { installationId: 'i', hostFenceFile: input.hostFenceFile, generation: 1,
    readHostGeneration: () => { events.push('generation'); return 1 } }
  const operator = { installationId: 'i', credentialDirectory: '/private-host/credentials', serverUrl: 'http://127.0.0.1:8787/mcp' }
  const credential = { state: 'active' as const, credentialId, serverUrl: operator.serverUrl, expiresAt: 2000 }
  const file = `${operator.credentialDirectory}/credential-${credentialId}.json`
  const ports: CoreAdapterLaunchPorts = {
    activationGate: () => { events.push('gate') },
    readRequest: fd => { assert.equal(fd, 7); events.push('read-fd'); return locator },
    closeRequest: fd => { assert.equal(fd, 7); events.push('close-fd') },
    assertPaths: config => {
      assert.deepEqual(config, { installationId: 'i', capabilityHash: '', dataDir: input.dataDir, hostFenceFile: input.hostFenceFile })
      events.push('paths')
    },
    assertReader: dataDir => { assert.equal(dataDir, input.dataDir); events.push('reader') },
    readHostPolicy: dataDir => { assert.equal(dataDir, input.dataDir); events.push('policy'); return policy },
    readOperator: (dataDir, hostDir, id) => { assert.equal(dataDir, input.dataDir); assert.equal(hostDir, '/private-host'); assert.equal(id, 'i'); events.push('operator'); return operator },
    readCredential: path => { assert.equal(path, file); events.push('credential'); return credential },
    now: () => { events.push('now'); return 1000 },
    start: async path => { assert.equal(path, file); events.push('start'); return { close: async () => { events.push('close-adapter') } } }
  }
  return { events, policy, operator, credential, file, ports }
}

test('H01 real dark activation gate refuses before all descriptor and configuration effects', async () => {
  const f = fixture()
  assert.equal(CORE_CREDENTIAL_ACTIVATION_READY, false)
  await assert.rejects(executeCoreAdapterLaunch(input, { ...f.ports, activationGate: assertCoreCredentialActivationReady }), /credential_feature_incomplete/)
  assert.deepEqual(f.events, [])
  const expected = new Error('gate identity')
  await assert.rejects(executeCoreAdapterLaunch(input, { ...f.ports, activationGate: () => { throw expected } }), error => error === expected)
  assert.deepEqual(f.events, [])
})

test('H02 invalid FD is not closed and descriptor read parse or close failures stop before configuration', async () => {
  for (const requestFd of [-1, 0, 2, 1025, 3.5, NaN, '7' as unknown as number]) {
    const f = fixture()
    await assert.rejects(executeCoreAdapterLaunch({ ...input, requestFd }, f.ports), /core_auth_private_repair_required/)
    assert.deepEqual(f.events, ['gate'])
  }
  for (const failure of ['read', 'parse', 'close']) {
    const f = fixture()
    f.ports.readRequest = () => { f.events.push('read-fd'); if (failure === 'read') throw new Error(canary); return failure === 'parse' ? null : locator }
    f.ports.closeRequest = fd => { assert.equal(fd, 7); f.events.push('close-fd'); if (failure === 'close') throw new Error(canary) }
    await assert.rejects(executeCoreAdapterLaunch(input, f.ports), { message: 'core_auth_private_repair_required' })
    assert.deepEqual(f.events, ['gate', 'read-fd', 'close-fd'])
  }
})

test('H03 locator authority path tricks and credential mismatches refuse without start', async () => {
  for (const extra of [{ credentialFile: '/other/file' }, { capability: canary }, { enrollmentSecret: canary },
    { secret: canary }, { actorId: 'peer' }, { roles: ['lead'] }, { serverUrl: 'http://remote' }]) {
    const f = fixture(); f.ports.readRequest = () => ({ ...locator, ...extra })
    await assert.rejects(executeCoreAdapterLaunch(input, f.ports), /core_auth_private_repair_required/)
    assert.deepEqual(f.events, ['gate', 'close-fd'])
  }
  for (const id of ['', 'not-a-uuid', '../peer', '%2fpeer', 'a\\peer', `${credentialId}/../peer`]) {
    const f = fixture(); f.ports.readRequest = () => ({ ...locator, credentialId: id })
    await assert.rejects(executeCoreAdapterLaunch(input, f.ports), /core_auth_private_repair_required/)
    assert.equal(f.events.includes('operator'), false)
  }
  for (const fault of ['foreign-installation', 'operator-installation', 'missing-file', 'unsafe-directory', 'credential-id', 'endpoint', 'expired', 'pending', 'secret-field', 'clock']) {
    const f = fixture()
    if (fault === 'foreign-installation') f.policy.installationId = 'foreign'
    if (fault === 'operator-installation') f.operator.installationId = 'foreign'
    if (fault === 'missing-file') f.ports.readCredential = () => { throw new Error('missing '+canary) }
    if (fault === 'unsafe-directory') f.ports.readOperator = () => { throw new Error('unsafe-directory') }
    if (fault === 'credential-id') f.credential.credentialId = '00000000-0000-4000-8000-000000000002'
    if (fault === 'endpoint') f.credential.serverUrl = 'http://127.0.0.1:9999/mcp'
    if (fault === 'expired') f.credential.expiresAt = 1000
    if (fault === 'pending') f.ports.readCredential = () => ({ ...f.credential, state: 'pending' as 'active' })
    if (fault === 'secret-field') f.ports.readCredential = () => ({ ...f.credential, secret: canary })
    if (fault === 'clock') f.ports.now = () => NaN
    await assert.rejects(executeCoreAdapterLaunch(input, f.ports), { message: 'core_auth_private_repair_required' })
    assert.equal(f.events.includes('start'), false, fault)
  }
  for (const directory of ['relative', input.dataDir, input.dataDir+'/credentials', '/private-host/credentials/..']) {
    const f = fixture(); f.operator.credentialDirectory = directory
    await assert.rejects(executeCoreAdapterLaunch(input, f.ports), /core_auth_private_repair_required/)
    assert.equal(f.events.includes('credential'), false)
  }
})

test('H04 reader pending changed or foreign host fences and unsafe paths refuse before credentials', async () => {
  for (const reason of ['missing marker', 'newer reader', 'required credentials', 'pending host']) {
    const f = fixture(); f.ports.assertReader = () => { throw new Error(reason) }
    await assert.rejects(executeCoreAdapterLaunch(input, f.ports), /core_auth_private_repair_required/)
    assert.equal(f.events.includes('policy'), false)
  }
  for (const fault of ['foreign-fence', 'changed-generation', 'invalid-generation']) {
    const f = fixture()
    if (fault === 'foreign-fence') f.policy.hostFenceFile = '/other-host/fence.json'
    if (fault === 'changed-generation') f.policy.readHostGeneration = () => 2
    if (fault === 'invalid-generation') f.policy.generation = 0
    await assert.rejects(executeCoreAdapterLaunch(input, f.ports), /core_auth_private_repair_required/)
    assert.equal(f.events.includes('operator'), false)
  }
  for (const hostFenceFile of ['relative', input.dataDir+'/fence.json', '/fixture/fence.json']) {
    const f = fixture()
    await assert.rejects(executeCoreAdapterLaunch({ ...input, hostFenceFile }, f.ports), /core_auth_private_repair_required/)
    assert.deepEqual(f.events, ['gate', 'read-fd', 'close-fd'])
  }
})

test('H05 successful launch is ordered starts once and closes idempotently; startup failure never retries', async () => {
  const f = fixture()
  const adapter = await executeCoreAdapterLaunch(input, f.ports)
  assert.deepEqual(f.events, ['gate', 'read-fd', 'close-fd', 'paths', 'reader', 'policy', 'generation', 'operator', 'credential', 'now', 'start'])
  assert.deepEqual(Object.keys(adapter), ['close'])
  const a = adapter.close(), b = adapter.close()
  assert.equal(a, b)
  await Promise.all([a, b])
  assert.equal(f.events.filter(event => event === 'close-adapter').length, 1)
  const bad = fixture(); let attempts = 0
  bad.ports.start = async () => { attempts++; throw new Error(canary) }
  await assert.rejects(executeCoreAdapterLaunch(input, bad.ports), { message: 'core_auth_private_repair_required' })
  assert.equal(attempts, 1)
  const failedClose = fixture(); let closes = 0
  failedClose.ports.start = async () => ({ close: async () => { closes++; throw new Error(canary) } })
  const stopped = await executeCoreAdapterLaunch(input, failedClose.ports)
  const first = stopped.close(), second = stopped.close()
  assert.equal(first, second)
  await assert.rejects(first, { message: 'core_auth_private_repair_required' })
  await assert.rejects(second, { message: 'core_auth_private_repair_required' })
  assert.equal(closes, 1)
})

test('H06 injected private errors never leak request or credential content in public refusal', async () => {
  for (const port of ['assertPaths', 'assertReader', 'readHostPolicy', 'readOperator', 'readCredential', 'now', 'start'] as const) {
    const f = fixture()
    const ports = { ...f.ports, [port]: () => { throw new Error(canary) } }
    try { await executeCoreAdapterLaunch(input, ports); assert.fail('expected refusal') }
    catch (error) {
      assert.equal((error as Error).message, 'core_auth_private_repair_required')
      assert.equal(String(error).includes(canary), false)
      assert.equal(JSON.stringify(error).includes(canary), false)
    }
  }
})
