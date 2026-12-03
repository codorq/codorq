import test from 'node:test'
import assert from 'node:assert/strict'
import { runSetup, type SetupWorkerPorts } from '../src/setup/install-worker.js'
import type { WorkerEvent } from '../src/setup/contracts.js'

function fixture(options: { mode?: 'fresh' | 'resume' | 'existing'; fail?: string; cancelAt?: string } = {}) {
  const calls: string[] = []
  const events: WorkerEvent[] = []
  let cancelled = false
  let created = options.mode === 'resume'
  let initialized = false
  let migrationVerified = false
  const configured = new Set<string>()
  let recorded = false
  const action = (name: string) => {
    calls.push(name)
    if (options.fail === name) throw new Error('fake-secret-driver-output')
    if (options.cancelAt === name) cancelled = true
  }
  const target: Awaited<ReturnType<SetupWorkerPorts['openTarget']>> = {
    mode: options.mode ?? 'fresh', installedVersion: options.mode === 'existing' ? '0.5.0' : null,
    async recheck() { action('recheck'); return created ? 'resume' : 'fresh' },
    async create() { action('database'); created = true },
    async initialize() { assert.equal(created, true); action('initialize'); initialized = true },
    async verifyMigrations() { assert.equal(initialized, true); action('migrations'); migrationVerified = true },
    async verifyCompleted() { action('completed-readback') },
    async finish() {
      assert.equal(migrationVerified, true)
      action('record'); recorded = true
    },
    async close() { action('close') }
  }
  const ports: SetupWorkerPorts = {
    postgresConfig: () => ({ host: '127.0.0.1', port: 1, database: 'fixture', schema: 'public' }),
    async openTarget(_config, _dir, locked) { action(locked ? 'locked-target' : 'read-target'); return target },
    async inspectClient(_root, family, verified) {
      action(`${family}-${verified ? 'readback' : 'inputs'}`)
      if (verified && !configured.has(family)) throw new Error('fixture drift')
    },
    async configureClient(_root, family) { action(`${family}-configure`); configured.add(family) }
  }
  return { calls, events, get recorded() { return recorded }, run: (mode: 'check' | 'install', families: ('codex' | 'claude' | 'antigravity' | 'opencode')[] = []) =>
    runSetup(mode, families, { rootDir: '/owned/source', dataDir: '/owned/private', version: '0.5.0' }, event => events.push(event), () => cancelled, ports) }
}

test('explicit check is read-only; only selected client inputs are inspected', async () => {
  const f = fixture()
  await f.run('check', ['claude'])
  assert.deepEqual(f.calls, ['read-target', 'claude-inputs', 'close'])
  assert.equal(f.recorded, false)
  assert.equal(f.events.find(e => e.type === 'snapshot')?.snapshot.installAvailable, true)
})
test('install performs a new locked preflight and independent readbacks, with record last', async () => {
  const f = fixture()
  await f.run('install', ['codex'])
  assert.deepEqual(f.calls, ['locked-target', 'codex-inputs', 'recheck', 'database', 'initialize', 'migrations',
    'recheck', 'codex-readback', 'codex-configure', 'codex-readback', 'recheck', 'codex-readback', 'record', 'close'])
  assert.equal(f.recorded, true)
  assert.deepEqual(f.events.filter((e): e is Extract<WorkerEvent, { type: 'step' }> => e.type === 'step' && e.verified).map(e => e.step),
    ['preflight', 'database', 'initialize', 'migrations', 'codex', 'record'])
})
test('selected unsupported client blocks all writes; unselected clients do not block core setup', async () => {
  const blocked = fixture(); await blocked.run('install', ['opencode'])
  assert.deepEqual(blocked.calls, ['locked-target', 'close'])
  assert.deepEqual(blocked.events.at(-1), { type: 'end', phase: 'failed' })
  const core = fixture(); await core.run('install')
  assert.equal(core.recorded, true)
  assert.equal(core.calls.some(c => c.includes('inputs')), false)
})
for (const failure of ['locked-target', 'database', 'initialize', 'migrations', 'codex-configure', 'record']) {
  test(`failure at ${failure} preserves verified progress and never leaks a raw error`, async () => {
    const f = fixture({ fail: failure }); await f.run('install', ['codex'])
    assert.equal(f.recorded, false)
    assert.deepEqual(f.events.at(-1), { type: 'end', phase: 'failed' })
    assert.equal(JSON.stringify(f.events).includes('fake-secret'), false)
    assert.equal(f.events.some(e => e.type === 'step' && e.step === failure && e.verified), false)
  })
}
test('cancel waits for the current verified step and does not record or claim rollback', async () => {
  const f = fixture({ cancelAt: 'initialize' }); await f.run('install')
  assert.ok(f.events.some(e => e.type === 'step' && e.step === 'initialize' && e.verified))
  assert.equal(f.calls.includes('migrations'), false)
  assert.equal(f.recorded, false)
  assert.deepEqual(f.events.at(-1), { type: 'end', phase: 'cancelled' })
})
test('resume repeats live initialization/readback; existing state cannot be reconfigured', async () => {
  const partial = fixture({ mode: 'resume' }); await partial.run('install')
  assert.equal(partial.recorded, true)
  const existing = fixture({ mode: 'existing' }); await existing.run('install')
  assert.deepEqual(existing.calls, ['locked-target', 'completed-readback', 'completed-readback', 'close'])
  assert.equal(existing.recorded, false)
})
