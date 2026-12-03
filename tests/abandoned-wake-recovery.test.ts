process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function fixture(state = 'abandoned', overrides: Record<string, unknown> = {}) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 } })
  const ws = 'ws-abandoned-recovery'
  service.upsertWorkspace({ id: ws, title: 'Wake recovery', paths: ['/fixture'] })
  const reviewer = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['reviewer'], sessionId: 'review-session' })
  const oldAt = new Date(Date.now() - 600_000).toISOString()
  const wake = { state, agentId: 'old-dev', bindingId: 'old-binding', fingerprint: 'old-wake', insertedAt: oldAt, verifiedAt: oldAt, abandonedAt: oldAt, prompt: 'fixture', taskStatus: 'ready_for_review' }
  const created = service.createTask({ listId: `work::workspace-${ws}`, title: 'Review candidate', status: 'ready', actorAgent: 'human', metadata: { workspaceId: ws, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
  const metadata = { workspaceId: ws, requiredRoles: ['reviewer'], assignedAgentId: 'old-dev', routing: { assignedAgentId: 'old-dev' }, wakeSubmission: wake, ...overrides }
  db.raw().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run('ready_for_review', JSON.stringify(metadata), created.id)
  const task = (await service.getTaskByIdAsync(created.id))!
  const internal = service as any
  internal.emitAssignedNotClaimedLeadAttentionAsync = async () => {}
  internal.getDispatchableAgentsAsync = async () => ({ dispatchable: [reviewer], diagnostics: [] })
  const fold = () => internal.foldWakeSubmissionEvidenceAsync(ws, { tasks: [task], dependencies: [], list: null })
  return { db, service, internal, ws, task, reviewer, fold, wake }
}

test('abandoned wake is a no-op across repeated scheduler folds and preserves reviewer assignment', async () => {
  const f = await fixture()
  try {
    const before = await f.service.getTaskByIdAsync(f.task.id)
    for (let i = 0; i < 3; i++) await f.fold()
    assert.deepEqual(await f.service.getTaskByIdAsync(f.task.id), before)
  } finally { await f.db.close() }
})

for (const state of ['verified', 'redriven']) test(`${state} old DEV wake cannot clear a later reviewer owner`, async () => {
  const f = await fixture(state, { assignedAgentId: 'new-reviewer', routing: { assignedAgentId: 'new-reviewer' } })
  try {
    const before = await f.service.getTaskByIdAsync(f.task.id)
    await f.fold()
    assert.deepEqual(await f.service.getTaskByIdAsync(f.task.id), before)
  } finally { await f.db.close() }
})

test('old stage wake cannot clear a new stage assignment even for the same agent', async () => {
  const f = await fixture('verified')
  try {
    f.task.metadata!.wakeSubmission = { ...f.wake, taskStatus: 'ready' }
    f.db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.task.id)
    const before = await f.service.getTaskByIdAsync(f.task.id)
    await f.fold()
    assert.deepEqual(await f.service.getTaskByIdAsync(f.task.id), before)
  } finally { await f.db.close() }
})

test('genuine recovery refreshes graph version and permits same-tick reviewer CAS assignment once', async () => {
  const f = await fixture('verified')
  try {
    await f.fold()
    const recovered = (await f.service.getTaskByIdAsync(f.task.id))!
    assert.equal(recovered.metadata?.assignedAgentId, undefined)
    assert.notEqual(f.task.updatedAt, recovered.updatedAt, 'the stale graph snapshot is not advanced in place')
    const assigned = await f.internal.assignTaskForIdleWakeAsync(f.ws, recovered, f.reviewer, 'fixture reviewer')
    assert.ok(assigned, 'same-tick assignment must win against its own refreshed version')
    const before = await f.service.getTaskByIdAsync(f.task.id)
    for (let i = 0; i < 3; i++) await f.fold()
    assert.deepEqual(await f.service.getTaskByIdAsync(f.task.id), before)
  } finally { await f.db.close() }
})

test('concurrent newer metadata still defeats stale recovery CAS', async () => {
  const f = await fixture('verified')
  try {
    const updatedAt = new Date(Date.parse(f.task.updatedAt) + 50).toISOString()
    const metadata = { ...f.task.metadata, assignedAgentId: 'concurrent-reviewer', routing: { assignedAgentId: 'concurrent-reviewer' } }
    f.db.raw().prepare('UPDATE tasks SET updated_at = ?, metadata_json = ? WHERE id = ?').run(updatedAt, JSON.stringify(metadata), f.task.id)
    await f.fold()
    const after = (await f.service.getTaskByIdAsync(f.task.id))!
    assert.equal(after.metadata?.assignedAgentId, 'concurrent-reviewer')
    assert.equal(after.updatedAt, updatedAt)
    assert.notEqual(f.task.updatedAt, updatedAt, 'failed CAS cannot claim refreshed graph ownership')
  } finally { await f.db.close() }
})

test('legacy wake with a completed stage transition cannot reclaim that assignment', async () => {
  const f = await fixture('verified')
  try {
    const wake = { ...f.wake, taskStatus: undefined }
    f.task.metadata = { ...f.task.metadata, wakeSubmission: wake, execution: { lastTransition: { from: 'in_progress', to: 'ready_for_review', at: new Date().toISOString() } } }
    f.db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.task.id)
    const before = await f.service.getTaskByIdAsync(f.task.id)
    await f.fold()
    assert.deepEqual(await f.service.getTaskByIdAsync(f.task.id), before)
  } finally { await f.db.close() }
})

test('new same-owner assignment generation cannot be consumed by the old wake', async () => {
  const f = await fixture('verified')
  try {
    f.task.metadata = { ...f.task.metadata, routing: { assignedAgentId: 'old-dev', assignedAt: new Date().toISOString() } }
    f.db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.task.id)
    const before = await f.service.getTaskByIdAsync(f.task.id)
    await f.fold()
    assert.deepEqual(await f.service.getTaskByIdAsync(f.task.id), before)
  } finally { await f.db.close() }
})

test('failed observation CAS cannot modify the graph metadata', async () => {
  const f = await fixture('inserted')
  try {
    f.task.metadata = { ...f.task.metadata, execution: { lastActivityAt: new Date().toISOString() } }
    const before = structuredClone(f.task)
    f.db.raw().prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(new Date(Date.parse(f.task.updatedAt) + 50).toISOString(), f.task.id)
    await f.fold()
    assert.deepEqual(f.task, before)
  } finally { await f.db.close() }
})

test('successful scheduler status write leaves its stale input snapshot unchanged', async () => {
  const f = await fixture()
  try {
    const original = structuredClone(f.task)
    assert.equal(await f.internal.writeSchedulerTaskStateAsync(f.ws, f.task, { status: 'blocked', metadata: f.task.metadata, eventReason: 'fixture-status' }), true)
    assert.deepEqual(f.task, original, 'a successful write cannot refresh a shared stale snapshot in place')
    const refreshed = await f.service.getTaskByIdAsync(f.task.id)
    assert.equal(refreshed?.status, 'blocked')
    assert.notEqual(f.task.updatedAt, refreshed?.updatedAt)
    const row = f.db.raw().prepare('SELECT payload_json FROM task_events WHERE task_id = ? AND event_type = ? ORDER BY id DESC LIMIT 1').get(f.task.id, 'task_updated') as { payload_json: string }
    assert.deepEqual(JSON.parse(row.payload_json).status, { from: 'ready_for_review', to: 'blocked' })
  } finally { await f.db.close() }
})

test('held recovery cannot write or remove its current owner', async () => {
  const f = await fixture('verified')
  try {
    f.db.raw().prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', f.task.id)
    const before = await f.service.getTaskByIdAsync(f.task.id)
    await f.fold()
    assert.deepEqual(await f.service.getTaskByIdAsync(f.task.id), before)
  } finally { await f.db.close() }
})

test('an inserted wake observation persists without mutating its stale input snapshot', async () => {
  const f = await fixture('inserted')
  try {
    f.task.metadata = { ...f.task.metadata, execution: { lastActivityAt: new Date().toISOString() } }
    f.db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.task.id)
    const original = structuredClone(f.task)
    await f.fold()
    const row = (await f.service.getTaskByIdAsync(f.task.id))!
    assert.equal((row.metadata?.wakeSubmission as { state: string }).state, 'verified')
    assert.deepEqual(f.task, original, 'folding cannot advance a shared stale snapshot in place')
    assert.notEqual(f.task.updatedAt, row.updatedAt)
  } finally { await f.db.close() }
})

for (const [ready, active] of [['ready', 'in_progress'], ['ready_for_review', 'review_in_progress'], ['ready_for_qa', 'qa_in_progress']]) {
  test(`own ${ready} claim verifies insertion in ${active} without authorizing recovery`, async () => {
    const f = await fixture('inserted')
    try {
      f.task.status = active as typeof f.task.status
      f.task.metadata = { ...f.task.metadata, wakeSubmission: { ...f.wake, taskStatus: ready }, assignedClaim: { agentId: 'old-dev', status: ready }, execution: { lastTransition: { from: ready, to: active, at: new Date().toISOString() } } }
      f.db.raw().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(active, JSON.stringify(f.task.metadata), f.task.id)
      await f.fold()
      const verified = (await f.service.getTaskByIdAsync(f.task.id))!
      assert.equal((verified.metadata?.wakeSubmission as { state: string }).state, 'verified')
      await f.fold()
      assert.deepEqual(await f.service.getTaskByIdAsync(f.task.id), verified)
    } finally { await f.db.close() }
  })
}
