import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { postgresConnectionForContext } from '../src/db/postgres-transaction-context.js'
import {
  withFindingStatePostgres,
  withFindingStateSqlite
} from '../src/core/finding-state-transaction.js'

test('SQLite finding and generation changes commit and roll back together', () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, finding_generation INTEGER NOT NULL DEFAULT 0); CREATE TABLE findings (id TEXT PRIMARY KEY)')
    db.prepare('INSERT INTO tasks (id) VALUES (?)').run('t')
    withFindingStateSqlite(db, 't', (connection, generation, advance) => {
      assert.equal(generation, '0')
      connection.prepare('INSERT INTO findings VALUES (?)').run('one')
      advance()
    })
    assert.throws(() => withFindingStateSqlite(db, 't', (connection, generation, advance) => {
      assert.equal(generation, '1')
      connection.prepare('INSERT INTO findings VALUES (?)').run('two')
      advance()
      throw new Error('abort')
    }), /abort/)
    assert.deepEqual(db.prepare('SELECT id FROM findings').all(), [{ id: 'one' }])
    assert.equal((db.prepare('SELECT finding_generation FROM tasks WHERE id = ?').get('t') as any).finding_generation, 1)
  } finally {
    db.close()
  }
})

test('PostgreSQL locks before operation and rolls back failures on the checked-out client', async () => {
  const calls: string[] = []
  const client = {
    query: async (sql: string) => {
      calls.push(sql)
      return { rows: sql.includes('FOR UPDATE') ? [{ generation: '9007199254740993' }] : [], rowCount: 1 }
    },
    release: (discard: boolean) => { calls.push(`release:${discard}`) }
  }
  const pool = { connect: async () => client } as any
  await assert.rejects(withFindingStatePostgres(pool, 't', async (connection, generation) => {
    assert.notEqual(connection, client)
    assert.equal(generation, '9007199254740993')
    await connection.query('UPDATE review_findings SET status = $1', ['fixed'])
    throw new Error('abort')
  }), /abort/)
  assert.equal(calls[0], 'BEGIN')
  assert.match(calls[1], /FOR UPDATE/)
  assert.match(calls[2], /UPDATE review_findings/)
  assert.deepEqual(calls.slice(3), ['ROLLBACK', 'release:false'])
})

test('PostgreSQL callback pool queries use the locked client and caught failures abort the transaction', async () => {
  const calls: string[] = []
  const client = {
    query: async (sql: string) => {
      calls.push(sql)
      if (sql === 'SELECT failing') throw new Error('reader failed')
      return { rows: sql.includes('FOR UPDATE') ? [{ generation: '0' }] : [], rowCount: 1 }
    },
    release: (discard: boolean) => { calls.push(`release:${discard}`) }
  }
  const raw = { connect: async () => client, query: async () => { throw new Error('unexpected pool query') } } as any
  const pool = postgresConnectionForContext(raw)
  await assert.rejects(withFindingStatePostgres(pool, 't', async () => {
    try { await pool.query('SELECT failing') } catch { /* The transaction must still refuse commit. */ }
  }), /core_auth_transaction_query_failed/)
  assert.ok(calls.includes('SELECT failing'))
  assert.ok(calls.includes('ROLLBACK'))
  assert.ok(!calls.includes('COMMIT'))
})

test('SQLite refuses generation overflow without committing the finding', () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, finding_generation INTEGER NOT NULL); CREATE TABLE findings (id TEXT PRIMARY KEY)')
    db.exec("INSERT INTO tasks VALUES ('t', 9223372036854775807)")
    assert.throws(() => withFindingStateSqlite(db, 't', (connection, generation, advance) => {
      assert.equal(generation, '9223372036854775807')
      connection.prepare('INSERT INTO findings VALUES (?)').run('uncommitted')
      advance()
    }), /finding_state_generation_advance_refused/)
    assert.deepEqual(db.prepare('SELECT id FROM findings').all(), [])
  } finally {
    db.close()
  }
})

test('the SQLite generation advance cannot be reused after its task transaction', () => {
  const db = new Database(':memory:')
  try {
    db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, finding_generation INTEGER NOT NULL DEFAULT 0); INSERT INTO tasks (id) VALUES ('t')")
    let savedAdvance: (() => void) | undefined
    withFindingStateSqlite(db, 't', (_connection, _generation, advance) => { savedAdvance = advance })
    assert.throws(() => savedAdvance?.(), /finding_state_transaction_closed/)
  } finally {
    db.close()
  }
})

test('a declared async SQLite callback is refused before its body runs', () => {
  const db = new Database(':memory:')
  try {
    db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, finding_generation INTEGER NOT NULL DEFAULT 0); INSERT INTO tasks (id) VALUES ('t')")
    let entered = false
    assert.throws(() => withFindingStateSqlite(db, 't', async () => { entered = true }), /finding_state_async_sqlite_operation_refused/)
    assert.equal(entered, false)
  } finally { db.close() }
})
