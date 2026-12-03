import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { releaseHeldQaClaimAsync, type HeldQaReleaseDeps } from '../src/core/held-qa-release.js'

function fixture() {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, release_execution TEXT, updated_at TEXT, metadata_json TEXT, list_id TEXT)')
  db.exec("CREATE TABLE qa_results (id TEXT PRIMARY KEY, task_id TEXT, outcome TEXT); INSERT INTO qa_results VALUES ('prior', 'task', 'partial')")
  const metadata = { workspaceId: 'ws', assignedAgentId: 'qa', qaAssignedAgentId: 'qa', lastQaAgentId: 'qa', reviewedCandidate: { commit: 'candidate' }, evidence: { path: 'receipt' }, routing: { assignedAgentId: 'qa', qaAssignedAgentId: 'qa', implementationAssignedAgentId: 'dev' } }
  const task = { id: 'task', listId: 'work::workspace-ws', title: 'held', status: 'qa_in_progress', releaseExecution: 'hold', createdAt: 'created', updatedAt: 'version', priority: 0, complexity: 1, metadata }
  db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?)').run(task.id, task.status, task.releaseExecution, task.updatedAt, JSON.stringify(metadata), task.listId)
  const events: any[] = []
  const deps: HeldQaReleaseDeps = {
    adapter: { engine: 'sqlite', requireSqlite: () => db } as any, namespace: 'work', verifiedActorAgentId: 'qa',
    getTaskByIdAsync: async () => task as any,
    getAgentInstanceByIdAsync: async () => ({ id: 'qa', workspaceId: 'ws', status: 'active', roles: ['qa'], family: 'codex' }) as any,
    insertTaskEvent: (...args) => { events.push(args) },
    insertTaskEventAsync: async () => { throw new Error('wrong engine') }, invalidateCaches: () => {}, publishTaskUpdated: () => {}
  }
  return { db, task, deps, events }
}
const input = { taskId: 'task', workspaceId: 'ws', expectedVersion: 'version', reason: 'Execution admission is pending', actorAgentId: 'qa' }

test('owner releases held QA without altering evidence or recording a QA verdict', async () => {
  const { db, deps, events } = fixture()
  try {
    const receipt = await releaseHeldQaClaimAsync(deps, input)
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get('task') as any
    const metadata = JSON.parse(row.metadata_json)
    assert.equal(receipt.status, 'ready_for_qa')
    assert.equal(row.release_execution, 'hold')
    assert.equal(metadata.assignedAgentId, undefined)
    assert.equal(metadata.routing.qaAssignedAgentId, undefined)
    assert.equal(metadata.lastQaAgentId, 'qa')
    assert.deepEqual(metadata.reviewedCandidate, { commit: 'candidate' })
    assert.deepEqual(metadata.evidence, { path: 'receipt' })
    assert.deepEqual(db.prepare('SELECT id, outcome FROM qa_results WHERE task_id = ?').all('task'), [{ id: 'prior', outcome: 'partial' }])
    assert.equal(events.length, 1)
    assert.equal(events[0][2], 'task_updated')
    assert.equal(events[0][4].heldQaClaimRelease.reason, input.reason)
    await assert.rejects(releaseHeldQaClaimAsync(deps, input), /HELD_QA_RELEASE_STATE_CONFLICT/)
  } finally { db.close() }
})

test('refuses spoofed, unheld, cross-workspace, stale and other-owner requests', async () => {
  for (const scenario of ['unbound', 'unheld', 'workspace', 'version', 'other-owner', 'empty-reason']) {
    const { db, task, deps, events } = fixture()
    try {
      if (scenario === 'unbound') deps.verifiedActorAgentId = 'other'
      if (scenario === 'unheld') task.releaseExecution = 'inherit'
      if (scenario === 'other-owner') task.metadata.assignedAgentId = 'peer'
      const request = { ...input, ...(scenario === 'workspace' ? { workspaceId: 'other' } : {}), ...(scenario === 'version' ? { expectedVersion: 'old' } : {}), ...(scenario === 'empty-reason' ? { reason: ' ' } : {}) }
      await assert.rejects(releaseHeldQaClaimAsync(deps, request))
      assert.equal((db.prepare('SELECT status FROM tasks WHERE id = ?').get('task') as any).status, 'qa_in_progress')
      assert.equal(events.length, 0)
    } finally { db.close() }
  }
})

test('audit failure rolls the claim release back', async () => {
  const { db, deps } = fixture()
  try {
    deps.insertTaskEvent = () => { throw new Error('audit unavailable') }
    await assert.rejects(releaseHeldQaClaimAsync(deps, input), /audit unavailable/)
    const row = db.prepare('SELECT status, release_execution, metadata_json FROM tasks WHERE id = ?').get('task') as any
    assert.equal(row.status, 'qa_in_progress')
    assert.equal(row.release_execution, 'hold')
    assert.equal(JSON.parse(row.metadata_json).assignedAgentId, 'qa')
  } finally { db.close() }
})
