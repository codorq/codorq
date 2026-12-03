import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

async function fixture() {
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  const task = service.createTask({ listId: 'work::version-fixture', title: 'Original', status: 'draft' })
  db.raw().prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', task.id)
  const current = service.getTaskDetail(task.id)!
  return { db, service, task: current }
}

test('SQLite matching version succeeds and legacy omitted version remains supported', async () => {
  const { db, service, task } = await fixture()
  try {
    const updated = service.updateTask({ id: task.id, expectedVersion: task.updatedAt, title: 'Versioned' })
    assert.equal(updated.title, 'Versioned')
    assert.equal(service.updateTask({ id: task.id, title: 'Legacy' }).title, 'Legacy')
  } finally { await db.close() }
})

test('SQLite sync and async stale-before-read requests leave task and audit unchanged', async () => {
  const { db, service, task } = await fixture()
  try {
    assert.throws(() => service.updateTask({ id: task.id, expectedVersion: 'stale', title: 'Forbidden' }), { code: 'TASK_UPDATE_CONFLICT' })
    await assert.rejects(service.updateTaskAsync({ id: task.id, expectedVersion: 'stale', title: 'Forbidden' }), { code: 'TASK_UPDATE_CONFLICT' })
    assert.deepEqual(service.getTaskDetail(task.id), task)
    assert.equal((db.raw().prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND event_type = 'task_updated'").get(task.id) as { n: number }).n, 0)
  } finally { await db.close() }
})

test('SQLite async preflight cannot authorize a newer version read by the sync writer', async () => {
  const { db, service, task } = await fixture()
  const original = service.getTaskByIdAsync.bind(service)
  let changed = false
  service.getTaskByIdAsync = async id => {
    const snapshot = await original(id)
    if (id === task.id && !changed) {
      changed = true
      db.raw().prepare('UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?').run('New assignment-era data', '2026-01-01T00:00:01.000Z', id)
    }
    return snapshot
  }
  try {
    await assert.rejects(service.updateTaskAsync({ id: task.id, expectedVersion: task.updatedAt, title: 'Stale overwrite' }), { code: 'TASK_UPDATE_CONFLICT' })
    assert.equal(service.getTaskDetail(task.id)?.title, 'New assignment-era data')
  } finally { service.getTaskByIdAsync = original; await db.close() }
})

test('SQLite versioned row and audit changes roll back together on audit failure', async () => {
  const { db, service, task } = await fixture()
  try {
    db.raw().exec("CREATE TRIGGER reject_version_audit BEFORE INSERT ON task_events WHEN NEW.event_type = 'task_updated' BEGIN SELECT RAISE(ABORT, 'fixture audit refused'); END")
    assert.throws(() => service.updateTask({ id: task.id, expectedVersion: task.updatedAt, title: 'Must roll back' }), /fixture audit refused/)
    assert.deepEqual(service.getTaskDetail(task.id), task)
  } finally { await db.close() }
})

test('SQLite atomic predicate rejects mutation after its initial version read', async () => {
  const { db, service, task } = await fixture()
  const raw = db.raw()
  const originalPrepareMethod = raw.prepare
  const originalPrepare = raw.prepare.bind(raw)
  let changed = false
  raw.prepare = new Proxy(originalPrepareMethod, {
    apply(target, thisArg, args) {
      const sql = String(args[0])
      const statement = Reflect.apply(target, thisArg, args)
      if (!sql.includes('FROM tasks t') || !sql.includes('WHERE t.id LIKE ?')) return statement
      return new Proxy(statement, {
        get(target, property) {
          if (property === 'get') return (...params: unknown[]) => {
            const snapshot = target.get(...params)
            if (params[0] === task.id && !changed) {
              changed = true
              // Inject through the same SQLite connection after the initial read, inside the
              // versioned IMMEDIATE transaction. The stale write must roll this edit back.
              originalPrepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:01.000Z', task.id)
            }
            return snapshot
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
    }
  })
  try {
    assert.throws(() => service.updateTask({ id: task.id, expectedVersion: task.updatedAt, title: 'Stale overwrite' }), { code: 'TASK_UPDATE_CONFLICT' })
    assert.ok(changed, 'fixture must inject after the version read')
    assert.deepEqual(service.getTaskDetail(task.id), task)
  } finally { raw.prepare = originalPrepareMethod; await db.close() }
})

test('timestamp-preserving writes before the central read remain a disclosed representation limit', async () => {
  const { db, service, task } = await fixture()
  try {
    db.raw().prepare('UPDATE tasks SET description = ? WHERE id = ?').run('Timestamp intentionally reused', task.id)
    const updated = service.updateTask({ id: task.id, expectedVersion: task.updatedAt, title: 'Equality still matches' })
    assert.equal(updated.description, 'Timestamp intentionally reused')
    assert.equal(updated.title, 'Equality still matches')
  } finally { await db.close() }
})
