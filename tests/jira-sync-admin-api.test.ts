import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { startWebServer } from '../src/web/server.js'
import { partialMemoryConfig } from './support/memory-db.js'
import { JIRA_IN_PROGRESS_SYNC_ENV_VAR } from '../src/config.js'
import type { RuntimeConfigChange } from '../src/web/server.js'

async function withServer(
  run: (base: string, changes: RuntimeConfigChange[]) => Promise<void>
) {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const changes: RuntimeConfigChange[] = []
  const runtime = await startWebServer({
    host: '127.0.0.1',
    port: 0,
    db,
    applyRuntimeConfigChange: (change) => { changes.push(change) }
  })
  try {
    await run(`http://${runtime.host}:${runtime.port}`, changes)
  } finally {
    await runtime.close()
    await db.close()
  }
}

test('GET /api/admin/config exposes the Jira sync setting, off by default', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/admin/config`)
    assert.equal(res.status, 200)
    const body = await res.json() as any
    assert.equal(body.ok, true)
    assert.equal(body.config.jiraInProgressSync.enabled, false)
    assert.equal(body.config.jiraInProgressSync.envVar, JIRA_IN_PROGRESS_SYNC_ENV_VAR)
    assert.equal(body.config.jiraInProgressSync.applyMode, 'immediate-runtime')
    assert.ok(['default', 'env', 'runtime'].includes(body.config.jiraInProgressSync.source))
    // No secret or token surface may appear anywhere in the payload.
    assert.equal(JSON.stringify(body).toLowerCase().includes('jiratoken'), false)
    assert.equal(JSON.stringify(body).toLowerCase().includes('jirapassword'), false)
  })
})

test('POST /api/admin/config toggles the setting immediately and reports how to persist it', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jiraInProgressSyncEnabled: true })
    })
    assert.equal(res.status, 200)
    const body = await res.json() as any
    assert.equal(body.ok, true)
    assert.equal(body.config.jiraInProgressSync.enabled, true)
    assert.equal(body.config.jiraInProgressSync.source, 'runtime')
    assert.match(body.config.message, new RegExp(JIRA_IN_PROGRESS_SYNC_ENV_VAR))

    // The change is visible to the next read without a restart.
    const after = await (await fetch(`${base}/api/admin/config`)).json() as any
    assert.equal(after.config.jiraInProgressSync.enabled, true)

    const off = await (await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jiraInProgressSyncEnabled: false })
    })).json() as any
    assert.equal(off.config.jiraInProgressSync.enabled, false)
  })
})

test('POST /api/admin/config rejects a non-boolean Jira setting', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jiraInProgressSyncEnabled: 'yes' })
    })
    assert.equal(res.status, 400)
    const body = await res.json() as any
    assert.equal(body.ok, false)
    assert.match(body.error, /must be a boolean/)
  })
})

// The heartbeat control shares this endpoint and must keep working unchanged.
test('POST /api/admin/config still validates the heartbeat field it already owned', async () => {
  await withServer(async (base) => {
    const ok = await (await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentHeartbeatTtlMinutes: 15 })
    })).json() as any
    assert.equal(ok.ok, true)
    assert.equal(ok.config.agentHeartbeatTtlMinutes, 15)

    const bad = await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    })
    assert.equal(bad.status, 400)
  })
})

// Finding c20f5dd6: the dispatcher used to handle the Jira field only when the heartbeat field was
// absent, so a combined request returned 200 while silently ignoring the Jira setting.
test('a combined request applies both settings', async () => {
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentHeartbeatTtlMinutes: 12, jiraInProgressSyncEnabled: true })
    })).json() as any

    assert.equal(body.ok, true)
    assert.equal(body.config.agentHeartbeatTtlMinutes, 12)
    assert.equal(body.config.jiraInProgressSync.enabled, true, 'the Jira field must not be dropped')

    const after = await (await fetch(`${base}/api/admin/config`)).json() as any
    assert.equal(after.config.jiraInProgressSync.enabled, true)
    assert.equal(after.config.agentHeartbeatTtlMinutes, 12)
  })
})

test('a combined request with an invalid Jira value is rejected and applies nothing', async () => {
  await withServer(async (base) => {
    const before = await (await fetch(`${base}/api/admin/config`)).json() as any
    const originalMinutes = before.config.agentHeartbeatTtlMinutes

    const res = await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentHeartbeatTtlMinutes: 12, jiraInProgressSyncEnabled: 'yes' })
    })
    assert.equal(res.status, 400)
    assert.match((await res.json() as any).error, /must be a boolean/)

    // Validation happens before anything is applied, so the valid half must not have landed either.
    const after = await (await fetch(`${base}/api/admin/config`)).json() as any
    assert.equal(after.config.agentHeartbeatTtlMinutes, originalMinutes, 'a rejected request applies nothing')
    assert.equal(after.config.jiraInProgressSync.enabled, false)
  })
})

// Finding b0fc035a: the `up` topology runs MCP on a different service instance, so the toggle has
// to be handed to components this server does not own.
test('an applied change is handed to the runtime this server does not own', async () => {
  await withServer(async (base, changes) => {
    await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jiraInProgressSyncEnabled: true })
    })
    assert.deepEqual(changes, [{ jiraInProgressSyncEnabled: true }])

    await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentHeartbeatTtlMinutes: 20 })
    })
    assert.deepEqual(changes[1], { agentHeartbeatTtlMs: 20 * 60_000 })
  })
})

test('a rejected request hands nothing to the wider runtime', async () => {
  await withServer(async (base, changes) => {
    await fetch(`${base}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jiraInProgressSyncEnabled: 'yes' })
    })
    assert.deepEqual(changes, [])
  })
})
