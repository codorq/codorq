import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
  })
  return { db, service }
}

test('bootstrap and consistency share one consistency run within the cache TTL, and standalone consistency returns array-valued checks', async () => {
  const { db, service } = await setup()
  const workspaceId = 'ws-consistency-cache-' + Math.random().toString(36).slice(2, 8)
  await service.upsertWorkspaceAsync({
    id: workspaceId,
    title: 'Consistency Cache Workspace',
    namespace: 'work',
    paths: ['/tmp/' + workspaceId],
    primaryPath: '/tmp/' + workspaceId
  })

  const original = MemoryService.prototype.memoryConsistencyChecks
  let callCount = 0
  MemoryService.prototype.memoryConsistencyChecks = async function (...args: any[]) {
    callCount++
    return original.apply(this, args as any)
  }

  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  const base = 'http://' + runtime.host + ':' + runtime.port

  try {
    const bootstrapA = await fetch(base + '/api/workspaces/bootstrap?workspaceId=' + encodeURIComponent(workspaceId))
    assert.equal(bootstrapA.status, 200)
    const bodyA = await bootstrapA.json() as any
    assert.equal(bodyA.ok, true)
    assert.ok(Array.isArray(bodyA.bootstrap?.consistencyChecks), 'bootstrap response carries consistencyChecks array')

    const bootstrapB = await fetch(base + '/api/workspaces/bootstrap?workspaceId=' + encodeURIComponent(workspaceId))
    assert.equal(bootstrapB.status, 200)

    const consistencyRes = await fetch(base + '/api/workspaces/consistency?workspaceId=' + encodeURIComponent(workspaceId))
    assert.equal(consistencyRes.status, 200)
    const consistencyBody = await consistencyRes.json() as any
    assert.equal(consistencyBody.ok, true)
    assert.ok(Array.isArray(consistencyBody.checks), 'standalone /api/workspaces/consistency returns array-valued checks (regression: d19d4d0e)')
    assert.ok(Array.isArray(consistencyBody.rebalanceRecommendations), 'standalone /api/workspaces/consistency exposes rebalanceRecommendations as an array')
    for (const check of consistencyBody.checks) {
      assert.equal(typeof check, 'object', 'each check is an object, not a wrapped envelope')
      assert.ok(!('checks' in check), 'no nested checks.checks envelope (regression: d19d4d0e)')
    }

    assert.equal(callCount, 1, 'memoryConsistencyChecks runs exactly once across repeated bootstrap + standalone consistency hits within TTL (regression: 97bc5ec0)')
  } finally {
    MemoryService.prototype.memoryConsistencyChecks = original
    await runtime.close()
    await db.close()
  }
})
