import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function makeService(memDb?: any) {
  const db = memDb ?? (await createTestMemoryDb())
  const service = new MemoryService(db as any, {
    redactSensitive: true,
    namespace: 'work',
    agentHeartbeatTtlMs: 2000,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  } as any)
  return { service, memDb: db }
}

test('runReaperTick is single-flight: overlapping ticks coalesce', async () => {
  const { service } = (await makeService()) as any
  let inFlight = 0
  let peak = 0
  let calls = 0
  service.expireAllStaleAgents = async () => {
    calls += 1
    inFlight += 1
    peak = Math.max(peak, inFlight)
    await new Promise((r) => setTimeout(r, 30))
    inFlight -= 1
    return 0
  }

  await Promise.all([
    service.runReaperTick(),
    service.runReaperTick(),
    service.runReaperTick(),
    service.runReaperTick()
  ])

  assert.equal(peak, 1, 'expected only one concurrent reaper sweep')
  assert.equal(calls, 1, 'overlapping ticks should be dropped, not queued')
})

test('runReaperTick retries pg deadlock then succeeds', async () => {
  const { service } = (await makeService()) as any
  let attempts = 0
  service.expireAllStaleAgents = async () => {
    attempts += 1
    if (attempts < 3) {
      const err: any = new Error('deadlock detected')
      err.code = '40P01'
      throw err
    }
    return 0
  }

  const warnings: any[] = []
  ;(service as any).options.runtimeLogger = {
    info: () => {},
    warn: (..._args: any[]) => warnings.push(_args)
  }

  await service.runReaperTick()
  assert.equal(attempts, 3, 'should retry deadlock-class errors up to max attempts')
  assert.equal(warnings.length, 0, 'recovered ticks must not log warnings')
})

test('logReaperTickError dedups identical errors inside suppression window', async () => {
  const { service } = (await makeService()) as any
  const warnings: any[] = []
  ;(service as any).options.runtimeLogger = {
    info: () => {},
    warn: (...args: any[]) => warnings.push(args)
  }

  const err = Object.assign(new Error('deadlock detected'), { code: '40P01' })
  ;(service as any).logReaperTickError(err)
  ;(service as any).logReaperTickError(err)
  ;(service as any).logReaperTickError(err)

  assert.equal(warnings.length, 1, 'identical errors should be deduped within the suppression window')
  const payload = warnings[0][2]
  assert.equal(payload.consecutiveErrors, 1)
})

test('single-flight guard is shared across MemoryService instances on the same MemoryDb', async () => {
  const { service: serviceA, memDb } = (await makeService()) as any
  const { service: serviceB } = (await makeService(memDb)) as any

  let inFlight = 0
  let peak = 0
  let calls = 0
  const sweep = async () => {
    calls += 1
    inFlight += 1
    peak = Math.max(peak, inFlight)
    await new Promise((r) => setTimeout(r, 30))
    inFlight -= 1
    return 0
  }
  serviceA.expireAllStaleAgents = sweep
  serviceB.expireAllStaleAgents = sweep

  await Promise.all([
    serviceA.runReaperTick(),
    serviceB.runReaperTick(),
    serviceA.runReaperTick(),
    serviceB.runReaperTick()
  ])

  assert.equal(peak, 1, 'shared single-flight guard should keep concurrent sweeps across instances at 1')
  assert.equal(calls, 1, 'overlapping ticks across instances must coalesce to a single sweep')
})
