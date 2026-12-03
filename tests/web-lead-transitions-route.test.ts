import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'

// Task 6d5c5e94: lead history and bootstrap for an unknown or out-of-namespace workspace are a 404,
// not a 500 or another namespace's data.

test('lead-transitions and bootstrap answer 404 for unknown and out-of-namespace workspaces', async () => {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  await new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
    .upsertWorkspaceAsync({ id: 'ws-work', title: 'ws-work', paths: ['/tmp/ws-lead-transitions-work'] })
  await new MemoryService(db, partialServiceOptions({ namespace: 'other' }))
    .upsertWorkspaceAsync({ id: 'ws-other', title: 'ws-other', namespace: 'other', paths: ['/tmp/ws-lead-transitions-other'] })

  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
  const get = (workspaceId: string, route = 'lead-transitions') =>
    fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/${route}?namespace=work&workspaceId=${workspaceId}&limit=20`)
  try {
    for (const workspaceId of ['does-not-exist', 'ws-other']) {
      const response = await get(workspaceId)
      assert.equal(response.status, 404, `${workspaceId} is not a workspace in this namespace`)
      assert.deepEqual(await response.json(), { ok: false, error: 'Workspace not found.' })
    }
    for (const workspaceId of ['does-not-exist', 'ws-other']) {
      const response = await get(workspaceId, 'bootstrap')
      assert.equal(response.status, 404, `bootstrap does not serve ${workspaceId} to the work namespace`)
      assert.deepEqual(await response.json(), { ok: false, error: 'Workspace not found.' })
    }
    assert.equal((await get('ws-work', 'bootstrap')).status, 200)
    const known = await get('ws-work')
    assert.equal(known.status, 200)
    assert.deepEqual((await known.json() as { transitions: unknown[] }).transitions, [])
  } finally {
    await runtime.close()
    await db.close()
  }
})
