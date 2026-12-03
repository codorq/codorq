import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getTaskById,
  insertTaskEvent,
  listCapabilityMatrix,
  listTasksByStatus,
  upsertCapabilityEntry,
  upsertTaskList,
  type TasksServiceDeps
} from '../src/core/tasks-service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { insertWorkspaceRowForList } from './support/workspace-rows.js'

function createDeps(db: Awaited<ReturnType<typeof createTestMemoryDb>>): TasksServiceDeps {
  return {
    getAdapter: () => db.getAdapter(),
    namespace: 'work',
    withNamespace: (metadata, namespace) => ({ ...(metadata || {}), namespace }),
    namespaceFromMetadata: (metadata, fallback) =>
      typeof metadata?.namespace === 'string' ? metadata.namespace : fallback,
    toSummaryTaskWorkflowRecord: () => {
      throw new Error('workflow mapper should not run for ordinary tasks')
    },
    logEvent: () => undefined
  }
}

test('task service upserts task lists and records namespaced events', async () => {
  const db = await createTestMemoryDb()
  try {
    const deps = createDeps(db)
    const list = upsertTaskList(deps, {
      id: 'work::workspace-ws-1',
      title: 'Workspace tasks',
      tags: ['delivery']
    })
    assert.equal(list.title, 'Workspace tasks')
    assert.deepEqual(list.tags, ['delivery'])
    assert.equal(list.metadata?.namespace, 'work')

    const event = db.raw().prepare(`
      SELECT event_type as eventType, payload_json as payloadJson
      FROM task_events
      WHERE list_id = ?
    `).get(list.id) as { eventType: string; payloadJson: string }
    assert.equal(event.eventType, 'task_list_upsert')
    assert.equal(JSON.parse(event.payloadJson).namespace, 'work')

    db.raw().prepare(`
      UPDATE task_lists SET metadata_json = ? WHERE id = ?
    `).run(JSON.stringify({ namespace: 'foreign' }), list.id)
    assert.throws(
      () => upsertTaskList(deps, { id: list.id, title: 'Wrong namespace' }),
      /Task list namespace mismatch/
    )
  } finally {
    await db.close()
  }
})

test('task service reads tasks and returns bounded status pages', async () => {
  const db = await createTestMemoryDb()
  try {
    const deps = createDeps(db)
    const listId = 'work::workspace-ws-2'
    insertWorkspaceRowForList(db, listId)
    upsertTaskList(deps, { id: listId })
    const insert = db.raw().prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, created_at, updated_at, metadata_json
      ) VALUES (?, ?, ?, 'ready', ?, 1, ?, ?, ?)
    `)
    insert.run(
      'task-alpha-full-id',
      listId,
      'Alpha',
      1,
      '2026-07-21T10:00:00.000Z',
      '2026-07-21T10:00:00.000Z',
      JSON.stringify({ kind: 'dev', assignedAgentId: 'agent-1' })
    )
    insert.run(
      'task-beta-full-id',
      listId,
      'Beta',
      2,
      '2026-07-21T11:00:00.000Z',
      '2026-07-21T11:00:00.000Z',
      JSON.stringify({ kind: 'dev', assignedAgentId: 'agent-1' })
    )

    assert.equal(getTaskById(deps, 'task-alpha')?.id, 'task-alpha-full-id')
    const page = await listTasksByStatus(deps, listId, 'ready', {
      assignedAgentId: 'agent-1',
      limit: 1
    })
    assert.equal(page.truncated, true)
    assert.deepEqual(page.items.map((item) => item.id), ['task-beta-full-id'])
    assert.equal(page.items[0].assignedAgentId, 'agent-1')

    insertTaskEvent(deps, listId, 'task-alpha-full-id', 'task_checked', 'tester')
    const eventCount = db.raw().prepare(`
      SELECT count(*) as total FROM task_events WHERE event_type = 'task_checked'
    `).get() as { total: number }
    assert.equal(eventCount.total, 1)
  } finally {
    await db.close()
  }
})

test('task service owns capability matrix persistence', async () => {
  const db = await createTestMemoryDb()
  try {
    const deps = createDeps(db)
    const row = upsertCapabilityEntry(deps, {
      family: 'codex',
      model: 'gpt-test',
      capabilityTier: 5,
      notes: 'fixture'
    })
    assert.equal(row.capabilityTier, 5)
    assert.equal(
      listCapabilityMatrix(deps).find((candidate) => candidate.model === 'gpt-test')?.notes,
      'fixture'
    )
  } finally {
    await db.close()
  }
})
