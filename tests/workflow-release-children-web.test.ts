import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'

// Task e342a021, finding 8c0fe053: the operator UI's release execution releases the summary's
// planned children too, exactly like summary_workflow_release.

test('POST /api/workflows/release-execution releases planned children and keeps held ones', async () => {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  const wsId = 'ws-web-release-children'
  const listId = `work::workspace-${wsId}`
  await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: ['/tmp/ws-web-release-children'] })
  const base = { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ok'], testPlan: ['ok'] }
  const create = (title: string, metadata: Record<string, unknown>) => service.createTask({
    listId, title, status: 'ready', actorAgent: 'claude', metadata: { ...base, ...metadata }
  }).id
  const summary = create('Delivery summary', { isSummaryTask: true, workflow: 'delivery', phase: 'planning', planStatus: 'approved' })
  const planned = create('Planned child', { parentSummaryTaskId: summary })
  const held = create('Held child', { parentSummaryTaskId: summary, executionReady: false })

  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  try {
    const res = await fetch(`http://${runtime.host}:${runtime.port}/api/workflows/release-execution?namespace=work`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: wsId, summaryTaskId: summary })
    })
    assert.equal(res.status, 200)
    const body = await res.json() as any
    assert.equal(body.ok, true)
    assert.deepEqual(body.summaryTask.releasedChildTaskIds, [planned])
    assert.deepEqual(body.summaryTask.refusedChildReleases, [])
    assert.equal((await service.getTaskByIdAsync(planned))?.metadata?.executionReady, true)
    assert.equal((await service.getTaskByIdAsync(held))?.metadata?.executionReady, false, 'an explicit hold is kept')
  } finally {
    await runtime.close()
    await db.close()
  }
})
