import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: metric history includes old starts and creation, excludes scheduler churn and respects namespace/asOf`, async () => {
    const db = await createTestMemoryDb({ dbEngine: engine })
    const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 } })
    try {
      const workspaceId = `metrics-${engine}`
      await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Metrics fixture', paths: ['/fixture/metrics'] })
      const listId = `work::workspace-${workspaceId}`
      const task = await service.createTaskAsync({ listId, title: 'Lifecycle fixture', status: 'ready', metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['Count only durable transitions'], testPlan: ['Read complete lifecycle history'] } })
      const adapter = db.getAdapter()
      const insert = async (from: string, to: string, at: string) => {
        const payload = JSON.stringify({ status: { from, to }, scheduler: { notes: 'not work evidence' } })
        if (engine === 'sqlite') db.raw().prepare("INSERT INTO task_events (list_id, task_id, event_type, payload_json, created_at) VALUES (?, ?, 'task_updated', ?, ?)").run(listId, task.id, payload, at)
        else await adapter.requirePostgres().query("INSERT INTO task_events (list_id, task_id, event_type, payload_json, created_at) VALUES ($1, $2, 'task_updated', $3, $4)", [listId, task.id, payload, at])
      }
      const past = new Date(Date.now() - 10 * 86400000).toISOString()
      await insert('ready', 'in_progress', past)
      const asOf = new Date(Date.now() + 1000).toISOString()
      for (let i = 0; i < 160; i++) await insert('in_progress', 'in_progress', new Date().toISOString())
      await insert('in_progress', 'done', new Date(Date.now() + 60000).toISOString())
      const recent = await service.listTaskEventsAsync(listId, 150)
      assert.ok(!recent.some(event => event.createdAt === past), 'bounded event feed cannot establish cycle start')
      const complete = await service.listTaskMetricEventsAsync(listId, asOf)
      assert.equal(complete.length, 2)
      assert.ok(complete.some(event => event.eventType === 'task_created'))
      assert.ok(complete.some(event => event.payload?.status && typeof event.payload.status === 'object' && (event.payload.status as Record<string, unknown>).to === 'in_progress'))
      assert.ok(complete.every(event => !('scheduler' in (event.payload ?? {}))), 'compact metric source drops unrelated metadata')
      const summaries = await service.getWorkspaceSummariesAsync()
      assert.equal(summaries.find(row => row.workspace.id === workspaceId)?.metrics.executing, 0, 'ready is queued, not executing')
      const foreign = new MemoryService(db, { namespace: 'personal', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 } })
      await assert.rejects(() => foreign.listTaskMetricEventsAsync(listId, asOf), /namespace|not found|mismatch/i)
    } finally { await db.close() }
  })
}
