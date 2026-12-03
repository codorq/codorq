import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { resolveTaskIdCandidatesAsync } from '../src/core/task-graph-records.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task 5433b877: a copied/typed task ID is a navigation intent that must resolve across every
// list/workspace in the namespace, not just the currently loaded one -- and an ambiguous prefix
// must surface its candidates rather than silently pick one (unlike getTaskDetailAsync's
// LIMIT 1, which resolveTaskIdCandidates(Async) exists specifically to not do).
async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  service.upsertWorkspace({ id: 'ws-a', title: 'WS A', paths: ['/tmp/ws-a'] })
  service.upsertWorkspace({ id: 'ws-b', title: 'WS B', paths: ['/tmp/ws-b'] })
  return { db, service }
}

test('a full UUID resolves the exact task regardless of which list it lives in', async () => {
  const { db, service } = await setup()
  try {
    const task = service.createTask({
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      listId: 'work::workspace-ws-b',
      title: 'Task in the other workspace',
      status: 'draft',
      metadata: { workspaceId: 'ws-b' }
    })
    const candidates = await service.resolveTaskIdCandidatesAsync(task.id)
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].id, task.id)
    assert.equal(candidates[0].listId, 'work::workspace-ws-b')
    assert.equal(candidates[0].title, 'Task in the other workspace')
  } finally {
    await db.close()
  }
})

test('a unique prefix resolves the same task a full UUID would', async () => {
  const { db, service } = await setup()
  try {
    const task = service.createTask({
      id: 'bbbbbbbb-2222-4222-8222-222222222222',
      listId: 'work::workspace-ws-a',
      title: 'Uniquely prefixed task',
      status: 'draft',
      metadata: { workspaceId: 'ws-a' }
    })
    const candidates = await service.resolveTaskIdCandidatesAsync('bbbbbbbb')
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].id, task.id)
    const uppercaseCandidates = await service.resolveTaskIdCandidatesAsync('BBBBBBBB')
    assert.equal(uppercaseCandidates.length, 1)
    assert.equal(uppercaseCandidates[0].id, task.id)
  } finally {
    await db.close()
  }
})

test('the PostgreSQL lookup path matches uppercase prefixes case-insensitively', async () => {
  let observedSql = ''
  let observedParams: unknown[] = []
  const candidates = await resolveTaskIdCandidatesAsync({
    namespace: 'work',
    adapter: {
      engine: 'postgres',
      requirePostgres: () => ({
        query: async (sql: string, params: unknown[]) => {
          observedSql = sql
          observedParams = params
          return {
            rows: [{
              id: 'aabbccdd-7777-4777-8777-777777777777',
              listId: 'work::workspace-ws-a',
              title: 'PostgreSQL uppercase match',
              status: 'draft',
              priority: 2,
              metadataJson: JSON.stringify({ namespace: 'work' })
            }]
          }
        }
      })
    }
  } as any, 'AABBCCDD')

  assert.match(observedSql, /\bILIKE\b/, 'PostgreSQL must not use case-sensitive LIKE for an uppercase-compatible public query')
  assert.deepEqual(observedParams, ['AABBCCDD', 80])
  assert.deepEqual(candidates.map((candidate) => candidate.id), ['aabbccdd-7777-4777-8777-777777777777'])
})

test('an ambiguous prefix shared by two tasks in different workspaces returns both as candidates, not one guess', async () => {
  const { db, service } = await setup()
  try {
    const inA = service.createTask({
      id: 'ccccdddd-3333-4333-8333-333333333333',
      listId: 'work::workspace-ws-a',
      title: 'First task sharing the prefix',
      status: 'ready',
      metadata: { workspaceId: 'ws-a', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const inB = service.createTask({
      id: 'ccccdddd-4444-4444-8444-444444444444',
      listId: 'work::workspace-ws-b',
      title: 'Second task sharing the prefix',
      status: 'draft',
      metadata: { workspaceId: 'ws-b' }
    })
    const candidates = await service.resolveTaskIdCandidatesAsync('ccccdddd')
    assert.equal(candidates.length, 2)
    const ids = candidates.map((candidate) => candidate.id).sort()
    assert.deepEqual(ids, [inA.id, inB.id].sort())
    const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
    assert.equal(byId.get(inA.id)?.title, 'First task sharing the prefix')
    assert.equal(byId.get(inA.id)?.listId, 'work::workspace-ws-a')
    assert.equal(byId.get(inA.id)?.status, 'ready')
    assert.equal(byId.get(inB.id)?.title, 'Second task sharing the prefix')
    assert.equal(byId.get(inB.id)?.listId, 'work::workspace-ws-b')
    assert.equal(byId.get(inB.id)?.status, 'draft')
  } finally {
    await db.close()
  }
})

test('a prefix matching no task returns no candidates instead of throwing', async () => {
  const { db, service } = await setup()
  try {
    service.createTask({
      id: 'eeeeeeee-5555-4555-8555-555555555555',
      listId: 'work::workspace-ws-a',
      title: 'Unrelated task',
      status: 'draft',
      metadata: { workspaceId: 'ws-a' }
    })
    const candidates = await service.resolveTaskIdCandidatesAsync('02611e30')
    assert.deepEqual(candidates, [])
  } finally {
    await db.close()
  }
})

test('a task in a different namespace is not returned by lookup', async () => {
  const { db, service } = await setup()
  try {
    const otherNamespaceService = new MemoryService(db, { namespace: 'other' } as any)
    const task = otherNamespaceService.createTask({
      id: 'ffffffff-6666-4666-8666-666666666666',
      listId: 'other::workspace-ws-a',
      title: 'Task in a different namespace',
      status: 'draft',
      metadata: { workspaceId: 'ws-a' }
    })
    const candidates = await service.resolveTaskIdCandidatesAsync(task.id)
    assert.deepEqual(candidates, [])
  } finally {
    await db.close()
  }
})

test('the sync and async lookup paths agree', async () => {
  const { db, service } = await setup()
  try {
    const task = service.createTask({
      id: 'aabbccdd-7777-4777-8777-777777777777',
      listId: 'work::workspace-ws-a',
      title: 'Sync/async parity task',
      status: 'draft',
      metadata: { workspaceId: 'ws-a' }
    })
    const sync = service.resolveTaskIdCandidates('aabbccdd')
    const async_ = await service.resolveTaskIdCandidatesAsync('aabbccdd')
    assert.deepEqual(sync, async_)
    assert.equal(sync.length, 1)
    assert.equal(sync[0].id, task.id)
  } finally {
    await db.close()
  }
})
