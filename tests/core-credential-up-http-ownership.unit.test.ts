import test from 'node:test'
import assert from 'node:assert/strict'
import { coreAdapterPort, coreAdapterUrl } from '../src/core/credentials/loopback-endpoint.js'
import { assembleUpCoreHttp } from '../src/core/credentials/up-http-assembly.js'
import { connectOwnedCoreSdk, ownCoreHttpRuntime, publishOwnedCoreSession, type CoreHttpOwnershipPorts } from '../src/core/credentials/http-runtime-ownership.js'
import { admissionSetup } from '../src/core/credentials/process-admission.js'
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { promise, resolve } }
function assembly() {
  const events: string[] = []; let closes = 0
  const ports = { check: () => { events.push('check') }, marker: async () => { events.push('marker') }, gate: () => { events.push('gate') }, fresh: () => { events.push('fresh'); return { serverUrl: 'http://127.0.0.1:9876/core' } }, start: async (_fresh: { serverUrl: string }) => { events.push('start'); return { close: async () => { closes++ } } }, add: async (_close: () => Promise<void>) => { events.push('add') } }
  return { events, ports, closes: () => closes }
}
function lifetime() {
  const events: string[] = [], stopped = deferred()
  let tick = () => {}, error = () => {}, failed = 0, sweep: () => Promise<void> = async () => { events.push('sweep') }
  const ports: CoreHttpOwnershipPorts = {
    listen: async () => { events.push('listen') },
    stopAccept: () => { events.push('stopAccept'); return stopped.promise },
    closeConnections: () => { events.push('closeConnections'); stopped.resolve() },
    onError: handler => { error = handler },
    startSweep: handler => { tick = handler; return () => { events.push('stopSweep') } },
    sweep: () => sweep(), shutdown: async () => { events.push('shutdown') }, failed: () => { failed++ }
  }
  return { ports, events, tick: () => tick(), error: () => error(), failed: () => failed, sweep: (fn: typeof sweep) => { sweep = fn } }
}

test('HTTP default80 is stable; zero invalid and valid explicit ports are shared by parser/listener helper', () => {
  for (const url of ['http://127.0.0.1/core', 'http://127.0.0.1:80/core']) assert.equal(coreAdapterPort(coreAdapterUrl(url)), 80)
  assert.equal(coreAdapterPort(coreAdapterUrl('http://[::1]:65535/core')), 65535)
  for (const url of ['http://127.0.0.1:0/core', 'http://127.0.0.1:65536/core', 'http://localhost:9876/core', 'https://127.0.0.1/core']) assert.throws(() => coreAdapterUrl(url), /authentication_required/)
})

test('up marker ENOENT skips; other errors and gate refusal stop before fresh private input or start', async () => {
  const absent = assembly(); absent.ports.marker = async () => { throw Object.assign(Error(), { code: 'ENOENT' }) }; await assembleUpCoreHttp([], absent.ports)
  assert.deepEqual(absent.events, ['check', 'check'])
  const bad = assembly(); bad.ports.marker = async () => { throw Object.assign(Error(), { code: 'EACCES' }) }; await assert.rejects(assembleUpCoreHttp([], bad.ports), /policy_denied/); assert.equal(bad.events.includes('fresh'), false)
  const gated = assembly(); gated.ports.gate = () => { throw Error('credential_feature_incomplete') }; await assert.rejects(assembleUpCoreHttp([], gated.ports), /credential_feature_incomplete/); assert.equal(gated.events.includes('fresh'), false); assert.equal(gated.events.includes('start'), false)
})

test('up assembly checks admission and owns runtime immediately; shared legacy port refuses regardless of path', async () => {
  const f = assembly(); await assembleUpCoreHttp([8787, 4173], f.ports)
  assert.deepEqual(f.events, ['check', 'marker', 'check', 'gate', 'fresh', 'check', 'check', 'start', 'add', 'check'])
  const conflict = assembly(); conflict.ports.fresh = () => ({ serverUrl: 'http://127.0.0.1:8787/other-path' }); await assert.rejects(assembleUpCoreHttp([8787, 4173], conflict.ports), /policy_denied/); assert.equal(conflict.events.includes('start'), false)
  const defaultConflict = assembly(); defaultConflict.ports.fresh = () => ({ serverUrl: 'http://127.0.0.1/core' }); await assert.rejects(assembleUpCoreHttp([80], defaultConflict.ports), /policy_denied/)
})

test('actual admission setup closes a runtime returned after startup ownership was lost', async () => {
  // SQLite here exercises generic resource ownership only, not credential auth.
  const setup = admissionSetup(undefined, '/synthetic', 'sqlite'), f = assembly()
  f.ports.check = setup.check; f.ports.add = close => setup.add(close)
  f.ports.start = async () => { await setup.close(); return { close: async () => { f.events.push('lateClose') } } }
  await assert.rejects(assembleUpCoreHttp([], f.ports), /core_auth_admission_lost/)
  assert.ok(f.events.includes('lateClose'))
})

test('rejecting SDK connect closes its owned server and preserves original error', async () => {
  const original = Error('synthetic_connect_failure'); let closed = 0
  await assert.rejects(connectOwnedCoreSdk({ connect: async () => { throw original }, close: async () => { closed++; throw Error('cleanup') } }, {}), error => error === original)
  assert.equal(closed, 1)
})

test('late session at shutdown is closed instead of published; open host still publishes', async () => {
  let closed = 0, published = 0
  await assert.rejects(publishOwnedCoreSession(() => true, { close: async () => { closed++ } }, () => { published++; return 'session' }), /authentication_required/)
  assert.equal(closed, 1); assert.equal(published, 0)
  assert.equal(await publishOwnedCoreSession(() => false, { close: async () => { closed++ } }, () => { published++; return 'session' }), 'session')
  assert.equal(published, 1)
})

test('runtime stops accept first, awaits in-flight sweep and closes streams before completing close', async () => {
  const f = lifetime(), sweep = deferred(); f.sweep(() => { f.events.push('sweep'); return sweep.promise })
  const runtime = await ownCoreHttpRuntime(f.ports); f.tick(); await Promise.resolve()
  const closing = runtime.close(); assert.deepEqual(f.events.slice(-2), ['stopSweep', 'stopAccept']); assert.equal(f.events.includes('shutdown'), false)
  sweep.resolve(); await closing
  assert.deepEqual(f.events, ['listen', 'sweep', 'stopSweep', 'stopAccept', 'shutdown', 'closeConnections'])
  await runtime.close(); assert.equal(f.events.filter(e => e === 'stopAccept').length, 1)
})

test('listen failure cleans owned host and connections without arming a timer', async () => {
  const f = lifetime(); f.ports.listen = async () => { throw Error('private_route') }
  await assert.rejects(ownCoreHttpRuntime(f.ports), /core_http_runtime_start_unverified/)
  assert.deepEqual(f.events, ['stopAccept', 'shutdown', 'closeConnections'])
})

test('persistent server errors close once and sweep rejection is caught without rebind', async () => {
  const f = lifetime(); f.sweep(async () => { throw Error('sweep_failure') })
  const runtime = await ownCoreHttpRuntime(f.ports); f.tick(); f.error(); assert.equal(f.failed(), 1); await runtime.close(); await Promise.resolve(); await Promise.resolve()
  assert.equal(f.events.filter(e => e === 'listen').length, 1); assert.equal(f.events.filter(e => e === 'shutdown').length, 1)
  assert.equal(f.failed(), 1)
})
