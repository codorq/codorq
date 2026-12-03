import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadConfig, schedulerServiceOptions, type MemoryConfig } from '../src/config.js'
import { MemoryService } from '../src/core/service.js'
import { MemoryDb } from '../src/db/index.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb, partialMemoryConfig } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

// Task 8cffb07b: the production lead/worker wake floors and the lead no-op backoff cap were
// compiled in. They are now installation settings with the old values as defaults, and a value the
// runtime cannot honour stops startup instead of silently falling back.

const FLOOR_ENV = ['CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS', 'CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS', 'CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER']
const ENV_KEYS = ['CODORQ_DIR', 'CODORQ_DB_ENGINE', 'NODE_ENV', 'CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS', ...FLOOR_ENV]

function configWith(env: Record<string, string>): MemoryConfig {
  const original = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-wake-floor-config-'))
  try {
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_DB_ENGINE = 'sqlite'
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    return loadConfig()
  } finally {
    for (const key of ENV_KEYS) delete process.env[key]
    for (const [key, value] of original.entries()) {
      if (value !== undefined) process.env[key] = value
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
}

const floors = (config: MemoryConfig) => [config.scheduler.leadWakeFloorMs, config.scheduler.workerWakeFloorMs, config.scheduler.leadWakeBackoffMaxMultiplier]

test('the wake floors and backoff cap default to the former compiled values', () => {
  assert.deepEqual(floors(configWith({})), [120000, 240000, 30])
  assert.deepEqual(floors(configWith({ NODE_ENV: 'test' })), [0, 0, 30], 'tests keep their historical zero floors')
  assert.deepEqual(floors(configWith({ CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS: '' })), [120000, 240000, 30], 'an empty value means unset')
})

test('configured floors and cap are read and reach the service options', () => {
  const config = configWith({
    CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS: '60000',
    CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS: '0',
    CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER: '1'
  })
  assert.deepEqual(floors(config), [60000, 0, 1])
  const options = schedulerServiceOptions(config)
  assert.deepEqual([options.wakeLeadFloorMs, options.wakeWorkerFloorMs, options.wakeLeadBackoffMaxMultiplier], [60000, 0, 1])
  assert.deepEqual(floors(configWith({ CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS: '86400000', CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER: '1000' })).filter((_, i) => i !== 1), [86400000, 1000])
})

test('a value outside the accepted range stops startup and names the variable', () => {
  for (const name of ['CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS', 'CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS']) {
    for (const invalid of ['-1', 'soon', '1.5', '86400001', 'Infinity']) {
      assert.throws(() => configWith({ [name]: invalid }), new RegExp(`Invalid ${name}=.*0 to 86400000`), `${name}=${invalid}`)
    }
  }
  for (const invalid of ['0', '1001', '2.5', 'max']) {
    assert.throws(() => configWith({ CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER: invalid }), /Invalid CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER=.*1 to 1000/, invalid)
  }
})

// Task 88e6a549: the unacknowledged lead wake expiry is an installation setting too.
test('the lead wake pending expiry defaults to 20 minutes, accepts 0 to disable and refuses invalid values', () => {
  assert.equal(configWith({}).scheduler.leadWakePendingExpiryMs, 1_200_000)
  const config = configWith({ CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS: '0' })
  assert.equal(config.scheduler.leadWakePendingExpiryMs, 0)
  assert.equal(schedulerServiceOptions(config).wakeLeadPendingExpiryMs, 0)
  for (const invalid of ['-1', 'soon', '86400001']) {
    assert.throws(() => configWith({ CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS: invalid }), /Invalid CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS=.*0 to 86400000/, invalid)
  }
})

async function withProductionService(options: Record<string, number>, run: (service: MemoryService) => Promise<void>) {
  const db = await createTestMemoryDb()
  const originalNodeEnv = process.env.NODE_ENV
  try {
    process.env.NODE_ENV = 'production'
    await run(new MemoryService(db, partialServiceOptions({ namespace: 'work', schedulerDisabled: true, ...options })))
  } finally {
    process.env.NODE_ENV = originalNodeEnv
    await db.close()
  }
}

test('the lead cooldown uses the configured floor and backoff cap, and the old values without them', async () => {
  const cooldown = (service: MemoryService, noOps: number) => {
    ;(service as any).leadConsecutiveNoOpCount.set('ws-floor::lead', noOps)
    const { cooldownMs, multiplier } = (service as any).getLeadWakeCooldownMs({ id: 'ws-floor', metadata: { leadWakeIntervalSec: 10 } }, 'lead')
    return [cooldownMs, multiplier]
  }
  await withProductionService({}, async (service) => {
    assert.deepEqual(cooldown(service, 0), [120000, 1], 'a 10 s setting is clamped to the built-in 120 s floor')
    assert.deepEqual(cooldown(service, 10), [120000 * 30, 30], 'the built-in backoff stops at 30x')
  })
  await withProductionService({ wakeLeadFloorMs: 60000, wakeLeadBackoffMaxMultiplier: 4 }, async (service) => {
    assert.deepEqual(cooldown(service, 0), [60000, 1])
    assert.deepEqual(cooldown(service, 3), [240000, 4])
    assert.deepEqual(cooldown(service, 10), [240000, 4], 'the configured cap holds')
  })
  await withProductionService({ wakeLeadFloorMs: 0 }, async (service) => {
    assert.deepEqual(cooldown(service, 0), [10000, 1], 'a zero floor leaves the workspace setting as is')
  })
})

test('the worker scan spacing uses the configured floor', async () => {
  const scanned = async (options: Record<string, number>) => {
    let result = false
    await withProductionService(options, async (service) => {
      const wsId = 'ws-worker-floor'
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Worker floor', paths: ['/tmp/ws-worker-floor'] })
      // The workspace asks for 60 s, below either floor, so the floor decides the spacing.
      await service.updateWorkspaceSettingsAsync(wsId, { workerWakeIntervalSec: 60 })
      service.createTask({ listId: `work::workspace-${wsId}`, title: 'Queued work', status: 'ready', actorAgent: 'human',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
      const lastScan = Date.now() - 150_000
      ;(service as any).lastWorkerWakeTimes.set(wsId, lastScan)
      await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
      result = (service as any).lastWorkerWakeTimes.get(wsId) !== lastScan
    })
    return result
  }
  assert.equal(await scanned({}), false, 'a scan 150 s after the last one waits for the built-in 240 s floor')
  assert.equal(await scanned({ wakeWorkerFloorMs: 100_000 }), true, 'a 100 s floor lets it run')
})

test('the operator UI reads the running installation floors from /api/config', async () => {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const original = new Map(FLOOR_ENV.map((key) => [key, process.env[key]]))
  process.env.CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS = '90000'
  process.env.CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS = '180000'
  process.env.CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER = '8'
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  try {
    const body = await (await fetch(`http://${runtime.host}:${runtime.port}/api/config`)).json() as any
    assert.deepEqual(body.wakeFloors, { leadSec: 90, workerSec: 180, leadBackoffMaxMultiplier: 8 })
  } finally {
    await runtime.close()
    await db.close()
    for (const [key, value] of original.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
