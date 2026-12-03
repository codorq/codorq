import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }

async function postgresDb(t: TestContext) {
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return null
    }
    throw error
  } finally {
    await probe.end()
  }
  // Once connectivity is established, initialization/schema/test errors must fail, never skip.
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

test('postgres task updates reject stale snapshots and commit audit events atomically', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  const options = { ...buildTestMemoryConfig(), schedulerDisabled: true, mcpSessionId: 'test:task-write-conflict' }
  const first = new MemoryService(db, options)
  const second = new MemoryService(db, options)
  const pool = db.getAdapter().requirePostgres()
  const create = () => first.createTaskAsync({
    listId: 'work::concurrent-updates', title: 'Original title', description: 'Original description', status: 'draft',
    metadata: { acceptanceCriteria: ['Keep edits'], testPlan: ['Test edits'] }
  })

  // Only gate the initial reads, as in the independent audit. Database operations remain real.
  async function collide(taskId: string, a: Record<string, unknown>, b: Record<string, unknown>) {
    let readers = 0
    let release!: () => void
    const ready = new Promise<void>((resolve) => { release = resolve })
    const originals = [first.getTaskByIdAsync.bind(first), second.getTaskByIdAsync.bind(second)]
    for (const [index, service] of [first, second].entries()) {
      service.getTaskByIdAsync = async (id) => {
        const snapshot = await originals[index](id)
        if (id === taskId && readers < 2) {
          readers++
          if (readers === 2) release()
          await ready
        }
        return snapshot
      }
    }
    try {
      const results = await Promise.allSettled([
        first.updateTaskAsync({ id: taskId, actorAgent: 'human', ...a }),
        second.updateTaskAsync({ id: taskId, actorAgent: 'human', ...b })
      ])
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'only one stale-snapshot writer may succeed')
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
      assert.equal(rejected.reason.code, 'TASK_UPDATE_CONFLICT')
      assert.equal(rejected.reason.taskId, taskId)
      const events = await pool.query("SELECT * FROM task_events WHERE task_id = $1 AND event_type = 'task_updated'", [taskId])
      assert.equal(events.rowCount, 1, 'the rejected writer must not emit a mutation event')
      return results
    } finally {
      first.getTaskByIdAsync = originals[0]
      second.getTaskByIdAsync = originals[1]
    }
  }

  try {
    await t.test('caller expectedVersion is checked before internal read and again at guarded write', async () => {
      const task = await create()
      await assert.rejects(first.updateTaskAsync({ id: task.id, expectedVersion: 'stale', title: 'Refused' }), { code: 'TASK_UPDATE_CONFLICT' })
      const original = first.getTaskByIdAsync.bind(first)
      let changed = false
      first.getTaskByIdAsync = async id => {
        const snapshot = await original(id)
        if (id === task.id && !changed) {
          changed = true
          // xmin must still refuse this write even when the timestamp is deliberately unchanged.
          await pool.query('UPDATE tasks SET description = $1 WHERE id = $2', ['New data', id])
        }
        return snapshot
      }
      try {
        await assert.rejects(first.updateTaskAsync({ id: task.id, expectedVersion: task.updatedAt, title: 'Stale overwrite' }), { code: 'TASK_UPDATE_CONFLICT' })
        assert.equal((await original(task.id))?.title, task.title)
        assert.equal((await original(task.id))?.description, 'New data')
      } finally { first.getTaskByIdAsync = original }
      const current = await original(task.id)
      assert.ok(current)
      assert.equal((await first.updateTaskAsync({ id: task.id, expectedVersion: current.updatedAt, title: 'Versioned' })).title, 'Versioned')
    })

    await t.test('disjoint title and description edits cannot both falsely succeed', async () => {
      const task = await create()
      const patches = [{ title: 'Updated title' }, { description: 'Updated description' }]
      const results = await collide(task.id, patches[0], patches[1])
      const final = await first.getTaskByIdAsync(task.id)
      assert.equal(final?.title, results[0].status === 'fulfilled' ? 'Updated title' : 'Original title')
      assert.equal(final?.description, results[1].status === 'fulfilled' ? 'Updated description' : 'Original description')
      // An explicit caller resubmission re-reads and revalidates the current state.
      await first.updateTaskAsync({ id: task.id, ...patches[results.findIndex((r) => r.status === 'rejected')] })
      const reconciled = await first.getTaskByIdAsync(task.id)
      assert.equal(reconciled?.title, 'Updated title')
      assert.equal(reconciled?.description, 'Updated description')
    })

    await t.test('disjoint bounded metadata keys cannot erase one another', async () => {
      const task = await create()
      const patches = [{ metadata: { evidence: { commit: 'accepted-commit' } } }, { metadata: { handoff: 'accepted-handoff' } }]
      const results = await collide(task.id, patches[0], patches[1])
      await first.updateTaskAsync({ id: task.id, ...patches[results.findIndex((r) => r.status === 'rejected')] })
      const final = await first.getTaskByIdAsync(task.id)
      assert.deepEqual(final?.metadata?.evidence, { commit: 'accepted-commit' })
      assert.equal(final?.metadata?.handoff, 'accepted-handoff')
    })

    await t.test('priority and status/routing edits conflict instead of restoring a stale status', async () => {
      const task = await create()
      const results = await collide(task.id, { priority: 0 }, { status: 'cancelled', metadata: { requiredRoles: ['qa'] } })
      const final = await first.getTaskByIdAsync(task.id)
      assert.equal(final?.status, results[1].status === 'fulfilled' ? 'cancelled' : 'draft')
      assert.equal(final?.priority, results[0].status === 'fulfilled' ? 0 : task.priority)
      if (results[1].status === 'fulfilled') assert.deepEqual(final?.metadata?.requiredRoles, ['qa'])
    })

    await t.test('a write preserving updated_at still invalidates the snapshot', async () => {
      const task = await create()
      const original = first.getTaskByIdAsync.bind(first)
      let intercepted = false
      first.getTaskByIdAsync = async (id) => {
        const snapshot = await original(id)
        if (id === task.id && !intercepted) {
          intercepted = true
          await pool.query('UPDATE tasks SET priority = 0 WHERE id = $1', [id])
        }
        return snapshot
      }
      try {
        await assert.rejects(first.updateTaskAsync({ id: task.id, title: 'Stale title' }), { code: 'TASK_UPDATE_CONFLICT', taskId: task.id })
        const final = await original(task.id)
        assert.equal(final?.priority, 0)
        assert.equal(final?.title, task.title)
        assert.equal(final?.updatedAt, task.updatedAt)
      } finally {
        first.getTaskByIdAsync = original
      }
    })

    await t.test('an active-stage claim and an ordinary edit cannot overwrite each other', async () => {
      const task = await first.createTaskAsync({
        listId: 'work::concurrent-updates', title: 'Ready to claim', status: 'ready',
        metadata: { acceptanceCriteria: ['Keep claim'], testPlan: ['Race claim'], requiredRoles: ['dev'] }
      })
      const results = await collide(task.id, { status: 'in_progress' }, { priority: 0 })
      const final = await first.getTaskByIdAsync(task.id)
      assert.equal(final?.status, results[0].status === 'fulfilled' ? 'in_progress' : 'ready')
      assert.equal(final?.priority, results[1].status === 'fulfilled' ? 0 : task.priority)
    })

    await t.test('deletion after the initial read cannot report a successful update', async () => {
      const task = await create()
      const original = first.getTaskByIdAsync.bind(first)
      first.getTaskByIdAsync = async (id) => {
        const snapshot = await original(id)
        if (id === task.id) await pool.query('DELETE FROM tasks WHERE id = $1', [id])
        return snapshot
      }
      try {
        await assert.rejects(first.updateTaskAsync({ id: task.id, description: 'Deleted task edit' }), { code: 'TASK_UPDATE_CONFLICT', taskId: task.id })
        assert.equal(await original(task.id), null)
      } finally {
        first.getTaskByIdAsync = original
      }
    })

    for (const eventType of ['task_updated', 'task_metadata_history']) {
      await t.test(`${eventType} insert failure rolls back the row and all mutation events`, async () => {
        const task = await create()
        await pool.query(`CREATE OR REPLACE FUNCTION reject_test_task_event() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.event_type = '${eventType}' THEN RAISE EXCEPTION 'injected task event failure'; END IF; RETURN NEW; END $$`)
        await pool.query('CREATE TRIGGER reject_test_event BEFORE INSERT ON task_events FOR EACH ROW EXECUTE FUNCTION reject_test_task_event()')
        try {
          await assert.rejects(first.updateTaskAsync({ id: task.id, title: 'Must roll back', metadata: { arbitraryArchivedKey: 'history' } }), /injected task event failure/)
          const final = await first.getTaskByIdAsync(task.id)
          assert.deepEqual(final, task)
          const events = await pool.query("SELECT * FROM task_events WHERE task_id = $1 AND event_type <> 'task_created'", [task.id])
          assert.equal(events.rowCount, 0)
        } finally {
          await pool.query('DROP TRIGGER reject_test_event ON task_events')
          await pool.query('DROP FUNCTION reject_test_task_event()')
        }
      })
    }
  } finally {
    await db.close()
  }
})

test('postgres task audit does not borrow another connection while holding its transaction', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  const pool = db.getAdapter().requirePostgres()
  pool.options.max = 1
  pool.options.connectionTimeoutMillis = 1000
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  const original = pool.query.bind(pool)
  let borrowedWhileHeld = 0
  try {
    const task = await service.createTaskAsync({ listId: 'work::single-slot', title: 'One connection', status: 'draft' })
    assert.equal(pool.totalCount, 1)
    // Observe the actual pool boundary; the SQL and commit/rollback still execute in PostgreSQL.
    pool.query = ((sql: string, values?: unknown[]) => {
      if (pool.idleCount === 0) borrowedWhileHeld++
      return original(sql, values)
    }) as typeof pool.query
    await service.updateTaskAsync({ id: task.id, title: 'Committed', actorAgentId: 'test-liveness-actor' })
    assert.equal(borrowedWhileHeld, 0, 'liveness must run after releasing the transaction client')
    assert.equal((await service.getTaskByIdAsync(task.id))?.title, 'Committed')
  } finally {
    pool.query = original
    await db.close()
  }
})
