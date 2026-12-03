import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { ReleaseError } from '../src/core/releases.js'
import { applyPendingMigrations, MIGRATIONS } from '../src/db/migrations.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
const WS = 'release-pg-ws'
const LIST = `work::workspace-${WS}`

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
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

async function createTask(service: MemoryService, title: string, metadata: Record<string, unknown> = {}, status: 'draft' | 'ready' = 'ready') {
  return service.createTaskAsync({
    listId: LIST,
    title,
    status,
    metadata: { workspaceId: WS, acceptanceCriteria: ['ok'], testPlan: ['ok'], requiredRoles: ['dev'], ...metadata }
  })
}

test('postgres: two overlapping bulk moves — exactly one commits, the other conflicts, no partial subtree', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  const options = { ...buildTestMemoryConfig(), schedulerDisabled: true }
  const first = new MemoryService(db, options)
  const second = new MemoryService(db, options)
  const pool = db.getAdapter().requirePostgres()
  try {
    await first.upsertWorkspaceAsync({ id: WS, title: 'Release PG', paths: ['/tmp/release-pg'] })
    const summary = await createTask(first, 'Summary S', { isSummaryTask: true }, 'draft')
    const t1 = await createTask(first, 'T1', { summaryTaskId: summary.id })
    const nested = await createTask(first, 'Nested S2', { parentSummaryTaskId: summary.id, isSummaryTask: true }, 'draft')
    const t2 = await createTask(first, 'T2', { summaryTaskId: nested.id })
    const u = await createTask(first, 'U standalone')
    const r1 = await first.createReleaseAsync({ workspaceId: WS, name: 'R1' })

    const results = await Promise.allSettled([
      first.moveTasksToReleaseAsync({
        workspaceId: WS, targetReleaseId: r1.id,
        items: [{ taskId: summary.id, expectedUpdatedAt: summary.updatedAt }, { taskId: u.id, expectedUpdatedAt: u.updatedAt }]
      }),
      second.moveTasksToReleaseAsync({
        workspaceId: WS, targetReleaseId: null,
        items: [{ taskId: u.id, expectedUpdatedAt: u.updatedAt }]
      })
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
    assert.equal(fulfilled.length, 1, 'exactly one overlapping writer may succeed')
    assert.equal(rejected.length, 1)
    assert.ok(rejected[0].reason instanceof ReleaseError)
    assert.equal(rejected[0].reason.code, 'RELEASE_MEMBERSHIP_CONFLICT')

    const rows = await pool.query('SELECT id, release_id FROM tasks WHERE list_id = $1', [LIST])
    const byId = new Map(rows.rows.map((row) => [row.id, row.release_id]))
    const winnerWasFirst = results[0].status === 'fulfilled'
    if (winnerWasFirst) {
      for (const id of [summary.id, t1.id, nested.id, t2.id, u.id]) assert.equal(byId.get(id), r1.id, `${id} in R1`)
    } else {
      for (const id of [summary.id, t1.id, nested.id, t2.id, u.id]) assert.equal(byId.get(id), null, `${id} untouched`)
    }
    const subtreeStates = new Set([summary.id, t1.id, nested.id, t2.id].map((id) => byId.get(id)))
    assert.equal(subtreeStates.size, 1, 'the subtree never ends up partially moved')

    const events = await pool.query("SELECT count(*)::int AS n FROM task_events WHERE event_type = 'task_release_moved'")
    assert.equal(events.rows[0].n, winnerWasFirst ? 5 : 0, 'the rejected writer emits no membership events')
  } finally {
    await db.close()
  }
})

test('postgres: migration 20260906_releases_v1 upgrades a pre-release schema and preserves tasks', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  const pool = db.getAdapter().requirePostgres()
  try {
    await service.upsertWorkspaceAsync({ id: WS, title: 'Release PG', paths: ['/tmp/release-pg'] })
    await createTask(service, 'Legacy A', { isSummaryTask: true }, 'draft')
    await createTask(service, 'Legacy B')
    // simulate a database created before the release slice
    await pool.query('DROP INDEX IF EXISTS idx_tasks_release_id')
    await pool.query('ALTER TABLE tasks DROP COLUMN IF EXISTS release_id')
    await pool.query('DROP TABLE IF EXISTS release_events')
    await pool.query('DROP TABLE IF EXISTS releases CASCADE')
    await pool.query("DELETE FROM schema_migrations WHERE id = '20260906_releases_v1'")
    const before = await pool.query('SELECT count(*)::int AS n FROM tasks')
    const missing = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'tasks' AND column_name = 'release_id' AND table_schema = current_schema()")
    assert.equal(missing.rowCount, 0)

    // The release slice now spans two migrations: the v1 tables plus the execution-policy columns
    // the service reads. They are applied together here because that is how an upgrade runs.
    await pool.query("DELETE FROM schema_migrations WHERE id = '20260920_release_execution_policy'")
    const releaseMigrationIds = ['20260906_releases_v1', '20260920_release_execution_policy']
    const migrations = releaseMigrationIds.map((id) => MIGRATIONS.find((m) => m.id === id)!)
    const first = await applyPendingMigrations('postgres', pool, migrations)
    assert.deepEqual(first.applied, releaseMigrationIds)
    const second = await applyPendingMigrations('postgres', pool, migrations)
    assert.deepEqual(second.applied, [])

    const column = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'tasks' AND column_name = 'release_id' AND table_schema = current_schema()")
    assert.equal(column.rowCount, 1)
    const tables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('releases', 'release_events') ORDER BY table_name")
    assert.deepEqual(tables.rows.map((r) => r.table_name), ['release_events', 'releases'])
    const indexes = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname IN ('idx_releases_workspace_rank', 'idx_releases_workspace_name', 'idx_tasks_release_id')")
    assert.equal(indexes.rowCount, 3)
    const after = await pool.query('SELECT count(*)::int AS n FROM tasks')
    assert.equal(after.rows[0].n, before.rows[0].n)
    const backlog = await pool.query('SELECT count(*)::int AS n FROM tasks WHERE release_id IS NULL')
    assert.equal(backlog.rows[0].n, before.rows[0].n, 'no backfill: every existing task stays in Backlog')

    // the upgraded schema is fully usable
    const r1 = await service.createReleaseAsync({ workspaceId: WS, name: 'After upgrade' })
    assert.equal(r1.rank, 1)
  } finally {
    await db.close()
  }
})
