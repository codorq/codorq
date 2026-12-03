import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { readAgentNamePool } from '../src/core/agent-name-config.js'
import { DEFAULT_AGENT_NAMES } from '../src/shared-agent-names.js'

process.env.NODE_ENV = 'test'

test('Admin name config persists across server reload and validates all fields before writes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'name-api-'))
  const before = process.env.CODORQ_DIR
  process.env.CODORQ_DIR = directory
  const db = await createTestMemoryDb()
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined
  try {
    server = await startWebServer({ db, host: '127.0.0.1', port: 0, startIdleWakeTimer: false })
    let base = `http://127.0.0.1:${server.port}`
    const get = async () => (await fetch(base + '/api/admin/config')).json() as Promise<{ config: { agentNamePool: { names: string[]; source: string }; agentHeartbeatTtlMinutes: number } }>
    const post = async (body: unknown) => fetch(base + '/api/admin/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.deepEqual((await get()).config.agentNamePool.names, [...DEFAULT_AGENT_NAMES])
    assert.equal((await post({ agentNames: ['Willow', ' Sage '] })).status, 200)
    assert.deepEqual((await get()).config.agentNamePool.names, ['willow', 'sage'])
    assert.deepEqual(readAgentNamePool(directory).names, ['willow', 'sage'])
    const ttlBefore = (await get()).config.agentHeartbeatTtlMinutes
    assert.equal((await post({ agentNames: ['same', 'SAME'], agentHeartbeatTtlMinutes: 20 })).status, 400)
    assert.equal((await get()).config.agentHeartbeatTtlMinutes, ttlBefore)
    assert.equal((await post({ agentNames: ['cedar'], agentHeartbeatTtlMinutes: 'invalid' })).status, 400)
    assert.deepEqual(readAgentNamePool(directory).names, ['willow', 'sage'])
    await server.close()
    server = await startWebServer({ db, host: '127.0.0.1', port: 0, startIdleWakeTimer: false })
    base = `http://127.0.0.1:${server.port}`
    assert.deepEqual((await get()).config.agentNamePool.names, ['willow', 'sage'])
    assert.equal((await get()).config.agentNamePool.source, 'file')
    assert.equal((await post({ agentNames: [...DEFAULT_AGENT_NAMES] })).status, 200)
    assert.deepEqual(readAgentNamePool(directory).names, [...DEFAULT_AGENT_NAMES])
    // A destination directory makes atomic rename fail reliably, independent of user permissions.
    rmSync(join(directory, 'agent-names.json'))
    mkdirSync(join(directory, 'agent-names.json'))
    const ttl = (await get()).config.agentHeartbeatTtlMinutes
    const failed = await post({ agentNames: ['cedar'], agentHeartbeatTtlMinutes: 20 })
    assert.equal(failed.status, 500)
    assert.match((await failed.json() as { error: string }).error, /No settings were applied/)
    assert.equal((await get()).config.agentHeartbeatTtlMinutes, ttl)
  } finally {
    await server?.close()
    await db.close()
    if (before === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = before
    rmSync(directory, { recursive: true, force: true })
  }
})
