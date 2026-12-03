import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  createReviewFinding,
  createReviewFindingAsync,
  updateReviewFinding,
  updateReviewFindingAsync,
  listReviewFindings,
  listReviewFindingsAsync,
  addQaResult,
  addQaResultAsync,
  listQaResults,
  listQaResultsAsync,
  listLatestQaResultsForTasksAsync,
  type FindingsDeps
} from '../src/core/findings.js'

async function setup() {
  const db = await createTestMemoryDb()
  const adapter = db.getAdapter()
  const sqlite = adapter.requireSqlite()
  const now = new Date().toISOString()

  sqlite.prepare(`INSERT INTO workspaces (id, title, namespace, primary_path, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('ws1', 'Test WS', 'work', '/test', 'active', now, now)
  sqlite.prepare(`INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`).run('work::workspace-ws1', 'Default', now, now)
  sqlite.prepare(`INSERT INTO tasks (id, list_id, title, status, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('task1', 'work::workspace-ws1', 'Task 1', 'in_progress', JSON.stringify({ workspaceId: 'ws1' }), now, now)
  sqlite.prepare(`INSERT INTO tasks (id, list_id, title, status, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('task2', 'work::workspace-ws1', 'Task 2', 'in_progress', JSON.stringify({ workspaceId: 'ws1' }), now, now)

  const deps: FindingsDeps = {
    adapter,
    namespace: 'work',
    getWorkspaceById: (_id) => ({ id: _id }),
    getWorkspaceByIdAsync: async (_id) => ({ id: _id }),
    getTaskById: (_id) => ({ listId: `work::workspace-ws1`, status: 'in_progress', metadata: { workspaceId: 'ws1' } }),
    getTaskByIdAsync: async (_id) => ({ listId: `work::workspace-ws1`, status: 'in_progress', metadata: { workspaceId: 'ws1' } }),
    getAgentInstanceById: (_id) => ({ workspaceId: 'ws1' }),
    getAgentInstanceByIdAsync: async (_id) => ({ workspaceId: 'ws1' }),
    recordTaskExecutionEvidence: () => {},
    recordTaskExecutionEvidenceAsync: async () => {},
    invalidateCaches: () => {},
    publishLiveEvent: () => {},
    logEvent: () => {}
  }

  return { db, deps }
}

const baseInput = {
  workspaceId: 'ws1',
  taskId: 'task1',
  authorAgentId: 'agent1',
  severity: 'medium' as const,
  category: 'bug' as const,
  title: 'Test finding',
  detail: 'Some detail'
}

test('createReviewFinding creates a finding', async () => {
  const { db, deps } = await setup()
  const finding = createReviewFinding(deps, baseInput)
  assert.ok(finding.id)
  assert.equal(finding.workspaceId, 'ws1')
  assert.equal(finding.taskId, 'task1')
  assert.equal(finding.severity, 'medium')
  assert.equal(finding.status, 'open')
  await db.close()
})

test('createReviewFinding deduplicates by title (same id, updated detail)', async () => {
  const { db, deps } = await setup()
  const f1 = createReviewFinding(deps, baseInput)
  const f2 = createReviewFinding(deps, { ...baseInput, detail: 'Updated detail' })
  assert.equal(f1.id, f2.id)
  assert.equal(f2.detail, 'Updated detail')
  await db.close()
})

test('createReviewFinding allows same author and title on different tasks (per-task dedup)', async () => {
  const { db, deps } = await setup()
  const f1 = createReviewFinding(deps, baseInput)
  const f2 = createReviewFinding(deps, { ...baseInput, taskId: 'task2' })
  assert.notEqual(f1.id, f2.id)
  assert.equal(f1.taskId, 'task1')
  assert.equal(f2.taskId, 'task2')
  const list = listReviewFindings(deps, 'ws1')
  assert.equal(list.length, 2)
  await db.close()
})

test('createReviewFindingAsync allows same author and title on different tasks (per-task dedup)', async () => {
  const { db, deps } = await setup()
  const f1 = await createReviewFindingAsync(deps, baseInput)
  const f2 = await createReviewFindingAsync(deps, { ...baseInput, taskId: 'task2' })
  assert.notEqual(f1.id, f2.id)
  assert.equal(f1.taskId, 'task1')
  assert.equal(f2.taskId, 'task2')
  await db.close()
})

test('createReviewFindingAsync creates a finding on sqlite', async () => {
  const { db, deps } = await setup()
  const finding = await createReviewFindingAsync(deps, baseInput)
  assert.ok(finding.id)
  assert.equal(finding.status, 'open')
  await db.close()
})

test('updateReviewFinding updates status and detail', async () => {
  const { db, deps } = await setup()
  const f = createReviewFinding(deps, baseInput)
  const updated = updateReviewFinding(deps, { id: f.id, status: 'accepted', detail: 'New detail' })
  assert.equal(updated.id, f.id)
  assert.equal(updated.status, 'accepted')
  assert.equal(updated.detail, 'New detail')
  await db.close()
})

test('updateReviewFindingAsync updates on sqlite', async () => {
  const { db, deps } = await setup()
  const f = createReviewFinding(deps, baseInput)
  const updated = await updateReviewFindingAsync(deps, { id: f.id, status: 'fixed' })
  assert.equal(updated.status, 'fixed')
  await db.close()
})

test('listReviewFindings returns all findings for workspace', async () => {
  const { db, deps } = await setup()
  createReviewFinding(deps, baseInput)
  createReviewFinding(deps, { ...baseInput, title: 'Second finding' })
  const list = listReviewFindings(deps, 'ws1')
  assert.equal(list.length, 2)
  await db.close()
})

test('listReviewFindings filters by taskId', async () => {
  const { db, deps } = await setup()
  createReviewFinding(deps, baseInput)
  createReviewFinding(deps, { ...baseInput, taskId: 'task2', title: 'Other task finding' })
  const list = listReviewFindings(deps, 'ws1', { taskId: 'task1' })
  assert.equal(list.length, 1)
  assert.equal(list[0].taskId, 'task1')
  await db.close()
})

test('listReviewFindings filters by status', async () => {
  const { db, deps } = await setup()
  const f = createReviewFinding(deps, baseInput)
  createReviewFinding(deps, { ...baseInput, title: 'Second finding' })
  updateReviewFinding(deps, { id: f.id, status: 'accepted' })
  const list = listReviewFindings(deps, 'ws1', { status: 'open' })
  assert.equal(list.length, 1)
  await db.close()
})

test('listReviewFindingsAsync returns findings on sqlite', async () => {
  const { db, deps } = await setup()
  createReviewFinding(deps, baseInput)
  const list = await listReviewFindingsAsync(deps, 'ws1')
  assert.equal(list.length, 1)
  await db.close()
})

const baseQaInput = {
  workspaceId: 'ws1',
  taskId: 'task1',
  agentId: 'agent1',
  outcome: 'pass' as const,
  executedChecks: ['npm test', 'npx tsc --noEmit']
}

test('addQaResult creates a result', async () => {
  const { db, deps } = await setup()
  const result = addQaResult(deps, baseQaInput)
  assert.ok(result.id)
  assert.equal(result.outcome, 'pass')
  assert.deepEqual(result.executedChecks, ['npm test', 'npx tsc --noEmit'])
  await db.close()
})

test('addQaResult with failingChecks', async () => {
  const { db, deps } = await setup()
  const result = addQaResult(deps, { ...baseQaInput, outcome: 'fail', failingChecks: ['npm test'] })
  assert.equal(result.outcome, 'fail')
  assert.deepEqual(result.failingChecks, ['npm test'])
  await db.close()
})

test('addQaResultAsync creates a result on sqlite', async () => {
  const { db, deps } = await setup()
  const result = await addQaResultAsync(deps, baseQaInput)
  assert.ok(result.id)
  assert.equal(result.outcome, 'pass')
  await db.close()
})

test('listQaResults returns results for workspace', async () => {
  const { db, deps } = await setup()
  addQaResult(deps, baseQaInput)
  addQaResult(deps, { ...baseQaInput, taskId: 'task2' })
  const list = listQaResults(deps, 'ws1')
  assert.equal(list.length, 2)
  await db.close()
})

test('listQaResults filters by taskId', async () => {
  const { db, deps } = await setup()
  addQaResult(deps, baseQaInput)
  addQaResult(deps, { ...baseQaInput, taskId: 'task2' })
  const list = listQaResults(deps, 'ws1', { taskId: 'task1' })
  assert.equal(list.length, 1)
  assert.equal(list[0].taskId, 'task1')
  await db.close()
})

test('listQaResultsAsync returns results on sqlite', async () => {
  const { db, deps } = await setup()
  addQaResult(deps, baseQaInput)
  const list = await listQaResultsAsync(deps, 'ws1')
  assert.equal(list.length, 1)
  await db.close()
})

test('listLatestQaResultsForTasksAsync returns latest per task', async () => {
  const { db, deps } = await setup()
  addQaResult(deps, { ...baseQaInput, outcome: 'fail' })
  addQaResult(deps, { ...baseQaInput, outcome: 'pass' })
  const map = await listLatestQaResultsForTasksAsync(deps, 'ws1')
  assert.equal(map.size, 1)
  const latest = map.get('task1')
  assert.ok(latest)
  assert.equal(latest.outcome, 'pass')
  await db.close()
})

test('Review finding dedup and upserted flag', async () => {
  const { db, deps } = await setup()

  // 1. Create a finding
  const f1 = createReviewFinding(deps, baseInput)
  assert.equal(f1.upserted, true, 'First creation should have upserted=true')
  assert.ok(f1.dedupKey, 'Should have a dedupKey')

  // 2. Create the same finding again
  const f2 = createReviewFinding(deps, baseInput)
  assert.equal(f2.id, f1.id, 'Should deduplicate to same ID')
  assert.equal(f2.upserted, false, 'Deduplicated creation should have upserted=false')

  // 3. Update title and check if it still deduplicates or creates a new one
  // If we update the title of f1
  updateReviewFinding(deps, { id: f1.id, title: 'New Title' })

  // Now if we try to create a finding with 'New Title'
  const f3 = createReviewFinding(deps, { ...baseInput, title: 'New Title' })

  // If the dedupKey was NOT updated in updateReviewFinding, this might create a duplicate
  // because the existing record still has the dedupKey for 'Initial Title'.
  assert.equal(f3.id, f1.id, 'Should deduplicate even after title update (if dedupKey is updated)')
  assert.equal(f3.upserted, false, 'Should be an update (upserted=false)')

  await db.close()
})

test('updateReviewFinding returns upserted=false', async () => {
  const { db, deps } = await setup()
  const f = createReviewFinding(deps, baseInput)
  const updated = updateReviewFinding(deps, { id: f.id, detail: 'New detail' })
  assert.equal(updated.upserted, false, 'Direct update should have upserted=false')
  await db.close()
})

test('updateReviewFinding throws on conflicting title update', async () => {
  const { db, deps } = await setup()
  createReviewFinding(deps, baseInput) // Uses baseInput.title ('Test finding')
  const f2 = createReviewFinding(deps, { ...baseInput, title: 'Second Title' })

  // Trying to update 'Second Title' to 'Test finding' should fail due to unique index on dedupKey
  assert.throws(() => {
    updateReviewFinding(deps, { id: f2.id, title: baseInput.title })
  }, /UNIQUE constraint failed/)

  await db.close()
})
