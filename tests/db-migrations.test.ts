import test from 'node:test'
import assert from 'node:assert/strict'
import { applyPendingMigrations, getMigrationStatus, MIGRATIONS, type Migration } from '../src/db/migrations.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { MemoryDb } from '../src/db/index.js'

async function openDb() {
  const db = await createTestMemoryDb()
  return db
}

test('fresh install: no migrations recorded when registry is empty', async () => {
  const db = await openDb()
  try {
    const result = await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), [])
    assert.deepEqual(result, { applied: [], skipped: [] })
    const status = await getMigrationStatus('sqlite', db.getAdapter().requireSqlite(), [])
    assert.deepEqual(status, [])
  } finally {
    await db.close()
  }
})

test('applying a migration records it in schema_migrations', async () => {
  const db = await openDb()
  try {
    const applied: string[] = []
    const migrations: Migration[] = [
      {
        id: '001',
        description: 'test migration alpha',
        up(rawDb) {
          applied.push('001')
          ;(rawDb as import('better-sqlite3').Database).exec(
            'CREATE TABLE IF NOT EXISTS _test_mig_alpha (id TEXT PRIMARY KEY)'
          )
        }
      }
    ]

    const result = await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), migrations)
    assert.deepEqual(result.applied, ['001'])
    assert.deepEqual(result.skipped, [])
    assert.deepEqual(applied, ['001'])

    const status = await getMigrationStatus('sqlite', db.getAdapter().requireSqlite(), migrations)
    assert.equal(status.length, 1)
    assert.equal(status[0].id, '001')
    assert.equal(status[0].status, 'applied')
    assert.ok(status[0].appliedAt, 'appliedAt should be set')
  } finally {
    await db.close()
  }
})

test('applying same migrations twice is idempotent', async () => {
  const db = await openDb()
  try {
    let runCount = 0
    const migrations: Migration[] = [
      {
        id: '001',
        description: 'idempotent test',
        up() {
          runCount++
        }
      }
    ]

    await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), migrations)
    await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), migrations)

    assert.equal(runCount, 1, 'migration should only run once')

    const result2 = await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), migrations)
    assert.deepEqual(result2.applied, [])
    assert.deepEqual(result2.skipped, ['001'])
  } finally {
    await db.close()
  }
})

test('migrations run in order', async () => {
  const db = await openDb()
  try {
    const order: string[] = []
    const migrations: Migration[] = [
      { id: '001', description: 'first', up() { order.push('001') } },
      { id: '002', description: 'second', up() { order.push('002') } },
      { id: '003', description: 'third', up() { order.push('003') } }
    ]

    await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), migrations)
    assert.deepEqual(order, ['001', '002', '003'])
  } finally {
    await db.close()
  }
})

test('failed migration is not recorded and does not affect subsequent runs', async () => {
  const db = await openDb()
  try {
    const migrations: Migration[] = [
      {
        id: '001',
        description: 'will fail',
        up() {
          throw new Error('migration failure')
        }
      }
    ]

    await assert.rejects(
      () => applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), migrations),
      /migration failure/
    )

    // Retry: migration should run again since it was never recorded
    let ranOnRetry = false
    const fixed: Migration[] = [
      { id: '001', description: 'now fixed', up() { ranOnRetry = true } }
    ]
    const result = await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), fixed)
    assert.deepEqual(result.applied, ['001'])
    assert.ok(ranOnRetry)
  } finally {
    await db.close()
  }
})

test('getMigrationStatus shows both applied and pending', async () => {
  const db = await openDb()
  try {
    const migrations: Migration[] = [
      { id: '001', description: 'applied one', up() {} },
      { id: '002', description: 'pending two', up() {} }
    ]

    // Only apply the first
    await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite(), migrations.slice(0, 1))

    const status = await getMigrationStatus('sqlite', db.getAdapter().requireSqlite(), migrations)
    assert.equal(status[0].id, '001')
    assert.equal(status[0].status, 'applied')
    assert.equal(status[1].id, '002')
    assert.equal(status[1].status, 'pending')
  } finally {
    await db.close()
  }
})

test('schema_meta is populated after init', async () => {
  const db = await openDb()
  try {
    const row = db.getAdapter().requireSqlite().prepare('SELECT key, value FROM schema_meta WHERE key = ?').get('last_init_at') as { key: string; value: string } | undefined
    assert.ok(row, 'schema_meta should have last_init_at after init')
    assert.ok(row.value, 'last_init_at value should be non-empty')
  } finally {
    await db.close()
  }
})

test('review_findings.blocking DROP NOT NULL migration issues the expected statement on postgres and is a no-op on sqlite (regression: bfa395d2)', async () => {
  const migration = MIGRATIONS.find((m) => m.id === '20260818_review_findings_blocking_drop_not_null')
  assert.ok(migration, 'migration must be registered')

  const queries: string[] = []
  const fakePool = { query: async (sql: string) => { queries.push(sql) } } as any
  await migration!.up(fakePool, 'postgres')
  assert.equal(queries.length, 1)
  assert.match(queries[0], /ALTER TABLE review_findings ALTER COLUMN blocking DROP NOT NULL/i)

  // sqlite never had the NOT NULL constraint (declared nullable since it was
  // first added), so the migration must not touch sqlite at all.
  let sqliteTouched = false
  const fakeSqlite = {
    pragma: () => { sqliteTouched = true; return [] },
    prepare: () => { sqliteTouched = true; return { run: () => {} } },
    exec: () => { sqliteTouched = true }
  } as any
  await migration!.up(fakeSqlite, 'sqlite')
  assert.equal(sqliteTouched, false, 'sqlite path must be untouched')
})

test('skipMigrations: true does not execute migration bodies (regression: db-status/dry-run side-effect)', async () => {
  const db = new MemoryDb(buildTestMemoryConfig())
  await db.init({ skipMigrations: true })
  try {
    let bodyRan = false
    const migrations: Migration[] = [
      {
        id: '001',
        description: 'must not run during inspection init',
        up() { bodyRan = true }
      }
    ]

    const status = await getMigrationStatus('sqlite', db.getAdapter().requireSqlite(), migrations)
    assert.equal(status.length, 1)
    assert.equal(status[0].status, 'pending', 'migration must show as pending when skipMigrations: true')
    assert.ok(!bodyRan, 'migration body must not execute when skipMigrations: true')
  } finally {
    await db.close()
  }
})

test('the lineage migration backfills, de-duplicates a rotation, and then enforces uniqueness', async () => {
  const db = await openDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    // A database created before the lineage key: keyed by the backend agent id, which is what let a
    // rotation store the same transcript entry twice (finding 87560ad4).
    sqlite.exec('DROP TABLE IF EXISTS conversation_messages')
    sqlite.exec(`CREATE TABLE conversation_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      display_name TEXT,
      session_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('operator', 'agent')),
      content TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      source_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (workspace_id, agent_id, source_id)
    )`)
    // conversation_messages references workspaces(id), and the rebuilt table keeps that FK, so the
    // parent row has to exist exactly as it does in a real database.
    sqlite.prepare(
      `INSERT OR IGNORE INTO workspaces (id, title, namespace, status, created_at, updated_at)
       VALUES (?, ?, 'work', 'active', ?, ?)`
    ).run('ws-mig', 'ws-mig', new Date().toISOString(), new Date().toISOString())
    const insert = sqlite.prepare(
      `INSERT INTO conversation_messages
         (workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, created_at)
       VALUES (?, ?, ?, 'sess', 'operator', ?, ?, ?, ?)`
    )
    const now = new Date().toISOString()
    insert.run('ws-mig', 'agent-old', 'cl-gamma', 'shared turn', now, 'src-1', now)
    insert.run('ws-mig', 'agent-new', 'cl-gamma', 'shared turn', now, 'src-1', now)
    insert.run('ws-mig', 'agent-new', 'cl-gamma', 'only under the new id', now, 'src-2', now)
    // A row that never carried a callsign must still get a lineage of its own.
    insert.run('ws-mig', 'agent-solo', null, 'no callsign', now, 'src-3', now)

    const lineageMigration = MIGRATIONS.filter((m) => m.id === '20260903_conversation_messages_lineage_key')
    assert.equal(lineageMigration.length, 1, 'the lineage migration must be registered')
    // A fresh test database has already run every migration during init, so the recorded row is
    // cleared to put this one back in the state a pre-existing installation is actually in.
    sqlite.prepare('DELETE FROM schema_migrations WHERE id = ?').run('20260903_conversation_messages_lineage_key')
    const result = await applyPendingMigrations('sqlite', sqlite, lineageMigration)
    assert.deepEqual(result.applied, ['20260903_conversation_messages_lineage_key'])

    const rows = sqlite
      .prepare('SELECT agent_id, lineage_key, content, source_id FROM conversation_messages ORDER BY id')
      .all() as { agent_id: string; lineage_key: string; content: string; source_id: string }[]
    assert.deepEqual(
      rows.map((row) => [row.lineage_key, row.source_id]),
      [['cl-gamma', 'src-1'], ['cl-gamma', 'src-2'], ['agent-solo', 'src-3']],
      'the duplicate across the rotation is collapsed and every row carries a lineage'
    )
    assert.equal(rows[0].agent_id, 'agent-new', 'the surviving copy is the one written by the current identity')

    // The rebuilt table is structurally identical to a fresh one: the lineage is mandatory, so a
    // writer cannot slip past the unique index by leaving it NULL.
    assert.throws(
      () => insert.run('ws-mig', 'agent-third', 'cl-gamma', 'shared turn again', now, 'src-1', now),
      /NOT NULL/,
      'a migrated table must reject a row with no lineage, exactly as a fresh one does'
    )
    const withLineage = sqlite.prepare(
      `INSERT INTO conversation_messages
         (workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, created_at, lineage_key)
       VALUES (?, ?, 'cl-gamma', 'sess', 'operator', ?, ?, ?, ?, 'cl-gamma')`
    )
    assert.throws(
      () => withLineage.run('ws-mig', 'agent-third', 'shared turn again', now, 'src-1', now),
      /UNIQUE/,
      'after the migration a third identity cannot re-store the same entry for the same lineage'
    )
    // The superseded agent-keyed constraint is gone, so two identities in one lineage remain free
    // to hold genuinely different entries.
    withLineage.run('ws-mig', 'agent-third', 'a new turn', now, 'src-4', now)
  } finally {
    await db.close()
  }
})
