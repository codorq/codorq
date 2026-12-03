import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { MemoryService } from '../src/core/service.js'
import type { ProcessAdmission } from '../src/core/credentials/process-admission.js'
import { createPrivateDirectory, writePrivateCredential } from '../src/core/credentials/private-files.js'
import { productionUpCoreHttpPorts, startUpCoreHttp } from '../src/core/credentials/up-core-http-composition.js'

// `up` composes the existing core HTTP assembly before any legacy listener. These cases drive the
// production ports against private temp files and a service that must not be touched, and the
// ownership wrapper against fake runtimes and a fake admission owner. No listener, PostgreSQL or
// credential is created.

const LEGACY_PORTS = [8787, 4173]

function installation() {
  const root = mkdtempSync(join(tmpdir(), 'up-core-http-'))
  const dataDir = join(root, 'data')
  createPrivateDirectory(dataDir)
  const touched: string[] = []
  const service = { getAdapter: () => { touched.push('service'); throw new Error('service_touched') } } as unknown as MemoryService
  const config = { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') }
  return { root, dataDir, service, touched, ports: productionUpCoreHttpPorts(config, service) }
}

function writeMarker(dataDir: string, marker: Record<string, unknown>): string {
  createPrivateDirectory(join(dataDir, 'core-auth'))
  const file = join(dataDir, 'core-auth', 'reader.json')
  writePrivateCredential(file, marker)
  return file
}

const start = (fixture: ReturnType<typeof installation>, ports = fixture.ports) =>
  startUpCoreHttp(LEGACY_PORTS, { dataDir: fixture.dataDir, engine: 'sqlite', owner: undefined, ports })

test('without a reader marker up starts no core runtime and reads no private host state', async () => {
  const fixture = installation()
  const core = await start(fixture)
  assert.equal(core.coexistence, false, 'legacy MCP stays on its unchanged transport')
  await core.close()
  await core.close()
  assert.deepEqual(fixture.touched, [])
})

test('a coexistence or required marker refuses at the disabled gate before any private config or service use', async () => {
  for (const marker of [
    { format: 1, minimumReader: 1, requireCredentials: false, installationId: 'installation-up', hostFenceFile: '/nonexistent/generation.json' },
    { format: 1, minimumReader: 1, requireCredentials: true }
  ]) {
    const fixture = installation()
    writeMarker(fixture.dataDir, marker)
    await assert.rejects(start(fixture), /credential_feature_incomplete/)
    assert.deepEqual(fixture.touched, [], 'the gate runs before host policy, operator config or the database')
  }
})

test('an unsafe or symlinked marker is denied, never treated as absent', async () => {
  const unsafe = installation()
  chmodSync(writeMarker(unsafe.dataDir, { format: 1, minimumReader: 1, requireCredentials: false }), 0o644)
  await assert.rejects(start(unsafe), /policy_denied/)

  const symlinked = installation()
  createPrivateDirectory(join(symlinked.dataDir, 'core-auth'))
  const target = join(symlinked.root, 'elsewhere.json')
  writeFileSync(target, JSON.stringify({ format: 1, minimumReader: 1, requireCredentials: false }), { mode: 0o600 })
  symlinkSync(target, join(symlinked.dataDir, 'core-auth', 'reader.json'))
  await assert.rejects(start(symlinked), /policy_denied/)
  assert.deepEqual([...unsafe.touched, ...symlinked.touched], [])
})

test('even past the gate, missing host configuration refuses before the database or a listener', async () => {
  const fixture = installation()
  writeMarker(fixture.dataDir, { format: 1, minimumReader: 1, requireCredentials: false })
  let started = 0
  const ports = { ...fixture.ports, gate: () => {}, start: async () => { started++; return { close: async () => {} } } }
  await assert.rejects(start(fixture, ports), /enrollment_denied/)
  assert.equal(started, 0)
  assert.deepEqual(fixture.touched, [])
})

function fakePorts() {
  const events: string[] = []
  let closes = 0
  return {
    events,
    closes: () => closes,
    ports: {
      marker: () => { events.push('marker') },
      gate: () => { events.push('gate') },
      fresh: () => { events.push('fresh'); return { serverUrl: 'http://127.0.0.1:9876/core' } },
      start: async (_fresh: { serverUrl: string }) => { events.push('start'); return { close: async () => { closes++ } } }
    }
  }
}

function fakeOwner() {
  let lost = false
  const handlers = new Set<() => void>()
  const owner = {
    onLost: (handler: () => void) => { handlers.add(handler); return () => { handlers.delete(handler) } },
    require: () => { if (lost) throw new Error('core_auth_admission_lost') }
  } as unknown as ProcessAdmission
  return { owner, lose: () => { lost = true; for (const handler of [...handlers]) handler() } }
}

test('a started core runtime is owned once: close releases it and a second close is a no-op', async () => {
  const f = fakePorts()
  const core = await startUpCoreHttp(LEGACY_PORTS, { dataDir: '/synthetic', engine: 'sqlite', owner: undefined, ports: f.ports })
  assert.deepEqual(f.events, ['marker', 'gate', 'fresh', 'start'])
  assert.equal(core.coexistence, true, 'a started core runtime puts legacy MCP on the fenced transport')
  await core.close()
  await core.close()
  assert.equal(f.closes(), 1)
})

test('explicit core shutdown reports a failed close without attempting it twice', async () => {
  const failure = new Error('synthetic_close_failure')
  const f = fakePorts()
  let closeCalls = 0
  f.ports.start = async () => ({
    close: async () => {
      closeCalls++
      throw failure
    }
  })
  const core = await startUpCoreHttp(LEGACY_PORTS, { dataDir: '/synthetic', engine: 'sqlite', owner: undefined, ports: f.ports })
  const containsFailure = (error: unknown) => error instanceof AggregateError && error.errors.includes(failure)
  await assert.rejects(core.close(), containsFailure)
  await assert.rejects(core.close(), containsFailure)
  assert.equal(closeCalls, 1)
})

test('a core endpoint on a legacy port refuses before start', async () => {
  const f = fakePorts()
  f.ports.fresh = () => ({ serverUrl: 'http://127.0.0.1:4173/core' })
  await assert.rejects(startUpCoreHttp(LEGACY_PORTS, { dataDir: '/synthetic', engine: 'sqlite', owner: undefined, ports: f.ports }), /policy_denied/)
  assert.equal(f.events.includes('start'), false)
})

test('a failed start reports the original error and leaves nothing owned', async () => {
  const f = fakePorts()
  const original = new Error('synthetic_start_failure')
  f.ports.start = async () => { throw original }
  await assert.rejects(startUpCoreHttp(LEGACY_PORTS, { dataDir: '/synthetic', engine: 'sqlite', owner: undefined, ports: f.ports }), error => error === original)
  assert.equal(f.closes(), 0)
})

test('admission lost during start closes the late runtime and refuses; loss after start closes it once', async () => {
  const during = fakePorts(), duringOwner = fakeOwner()
  const start = during.ports.start
  during.ports.start = async fresh => { const runtime = await start(fresh); duringOwner.lose(); return runtime }
  await assert.rejects(startUpCoreHttp(LEGACY_PORTS, { dataDir: '/synthetic', engine: 'postgres', owner: duringOwner.owner, ports: during.ports }), /core_auth_admission_lost/)
  assert.equal(during.closes(), 1)

  const after = fakePorts(), afterOwner = fakeOwner()
  const core = await startUpCoreHttp(LEGACY_PORTS, { dataDir: '/synthetic', engine: 'postgres', owner: afterOwner.owner, ports: after.ports })
  afterOwner.lose()
  await core.close()
  assert.equal(after.closes(), 1)
})

test('up composes the core assembly before its first listener and releases it with the other runtimes', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const up = source.slice(source.indexOf(".command('up')"), source.indexOf('.command(', source.indexOf(".command('up')") + 1))
  const at = (call: string) => { const index = up.indexOf(call); assert.ok(index > 0, call); return index }
  const core = at('await startUpCoreHttp(')
  assert.ok(core > at('await openAppContext('), 'after admission and the reader guard')
  for (const listener of ['await startChannelServer(', 'await startWebServer(', 'await startMcpHttpServer(']) assert.ok(core < at(listener), listener)
  assert.match(up, /productionUpCoreHttpPorts\(config, service\)/)
  assert.match(up, /legacyCoexistence: coreHttp\.coexistence \? \{ adapter: service\.getAdapter\(\) \} : undefined/, 'only a started core assembly opts legacy MCP into coexistence')
  const tryAt = up.lastIndexOf('    try {', core)
  const catchAt = up.indexOf('\n    } catch (error) {', core)
  assert.ok(tryAt > 0 && tryAt < core && catchAt > core, 'the core assembly starts inside the rollback span')
  for (const listener of ['await startChannelServer(', 'await startWebServer(', 'await startMcpHttpServer(']) {
    assert.ok(at(listener) < catchAt, `${listener} starts inside the rollback span`)
  }

  const rollback = up.slice(catchAt, at('const memoryTelemetry'))
  assert.match(rollback, /await createRuntimeShutdown\(\{[\s\S]*?\}\)\(\)/, 'startup failure awaits the shutdown owner')
  assert.match(rollback, /await channelServer\?\.close\(\)/)
  assert.match(rollback, /closeWeb: \(\) => webRuntime\?\.close\(\)/)
  assert.match(rollback, /closeCoreHttp: \(\) => coreHttp\?\.close\(\)/)
  assert.match(rollback, /throw error/, 'startup failure rethrows the original error')

  const shutdownAt = at('const closeAll = createRuntimeShutdown(')
  const signalAt = at('installShutdownSignals(process, closeAll,')
  assert.ok(shutdownAt > catchAt && signalAt > shutdownAt, 'signals use the shutdown owner after startup')
  const shutdown = up.slice(shutdownAt, signalAt)
  assert.match(shutdown, /closeCoreHttp: \(\) => startedCoreHttp\.close\(\)/, 'signal shutdown owns the core assembly')
})
