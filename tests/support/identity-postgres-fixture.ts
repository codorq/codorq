import assert from 'node:assert/strict'
import { after } from 'node:test'
import { performance } from 'node:perf_hooks'
import { MemoryDb } from '../../src/db/index.js'
import type { MemoryConfig } from '../../src/config.js'
import { createTestMemoryDbWithConfig } from './memory-db.js'

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
const literal = (name: string) => `'${name.replaceAll("'", "''")}'`
const SEEDED_TABLES = new Set(['schema_meta', 'schema_migrations', 'agent_capabilities'])

// Opt-in for this sequential identity suite only. Keep real migrations, indexes,
// triggers, FKs and transactions. Each case gets a new pool and MemoryService;
// only the already-migrated schema is reused, after a complete checked reset.
export function createIdentityPostgresFixture() {
  let initialized: Promise<{ db: MemoryDb; config: MemoryConfig }> | undefined
  let busy = false
  let poisoned = false
  let schema = ''
  let tables: string[] = []
  let baseline: Record<string, string> = {}
  let cases = 0

  const tableList = async (db: MemoryDb) => {
    const result = await db.getAdapter().requirePostgres().query<{ name: string; kind: string }>(
      `SELECT c.relname AS name, c.relkind AS kind FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname`, [schema])
    assert.ok(result.rows.length > 0, 'identity fixture has real migrated tables')
    assert.ok(result.rows.every(row => row.kind === 'r'), 'unsupported fixture relation kind; do not silently omit it')
    return result.rows.map(row => row.name)
  }
  const snapshot = async (db: MemoryDb): Promise<Record<string, string>> => {
    const sql = tables.map(name => `SELECT ${literal(name)} AS name,
      COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb)::text AS rows
      FROM ${quote(schema)}.${quote(name)} t`).join(' UNION ALL ')
    const result = await db.getAdapter().requirePostgres().query<{ name: string; rows: string }>(sql)
    return Object.fromEntries(result.rows.map(row => [row.name, row.rows]))
  }
  const initialize = async () => {
    const start = performance.now()
    const fixture = await createTestMemoryDbWithConfig({ dbEngine: 'postgres' })
    try {
      schema = fixture.config.postgres.schema!
      assert.match(schema, new RegExp(`^codorq_test_${process.pid}_[a-f0-9]+$`))
      const current = await fixture.db.getAdapter().requirePostgres().query<{ schema: string }>('SELECT current_schema() AS schema')
      assert.equal(current.rows[0].schema, schema, 'never reset another schema')
      tables = await tableList(fixture.db)
      baseline = await snapshot(fixture.db)
      for (const [name, rows] of Object.entries(baseline)) {
        assert.ok(rows === '[]' || SEEDED_TABLES.has(name), `unexpected migrated seed in ${name}; review reset support`)
      }
      process.stderr.write(JSON.stringify({ fixture: 'identity-postgres', phase: 'migrate-once', ms: performance.now() - start, tables: tables.length }) + '\n')
      return fixture
    } catch (error) {
      await fixture.db.close()
      throw error
    }
  }
  const reset = async (db: MemoryDb) => {
    const start = performance.now()
    assert.deepEqual(await tableList(db), tables, 'a case changed the fixture table inventory')
    const pool = db.getAdapter().requirePostgres()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL lock_timeout = '5s'`)
      await client.query(`SET LOCAL statement_timeout = '5s'`)
      // No CASCADE outside the enumerated schema, no constraint/trigger disabling.
      await client.query(`TRUNCATE ${tables.map(name => `${quote(schema)}.${quote(name)}`).join(', ')} RESTART IDENTITY`)
      for (const name of tables.filter(name => baseline[name] !== '[]')) {
        await client.query(`INSERT INTO ${quote(schema)}.${quote(name)}
          SELECT * FROM jsonb_populate_recordset(NULL::${quote(schema)}.${quote(name)}, $1::jsonb)`, [baseline[name]])
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    // Check every table, including seed/migration rows. A reset that misses a
    // table or carries one case's identity/checkpoint/log rows into another fails.
    assert.deepEqual(await snapshot(db), baseline, 'identity fixture leaked case-visible rows or changed seed data')
    process.stderr.write(JSON.stringify({ fixture: 'identity-postgres', phase: 'reset', case: cases, ms: performance.now() - start }) + '\n')
  }

  after(async () => {
    assert.equal(busy, false, 'no identity case may outlive the suite')
    if (initialized) {
      const fixture = await initialized.catch(() => undefined)
      if (fixture) await fixture.db.close()
    }
    // memory-db.ts retains its existing exact-schema after hook for DROP SCHEMA.
  })

  return async <T>(operation: (db: MemoryDb) => Promise<T>): Promise<T> => {
    assert.equal(busy, false, 'shared-schema identity cases must remain sequential')
    assert.equal(poisoned, false, 'a failed isolation reset must not be retried')
    busy = true
    let caseDb: MemoryDb | undefined
    try {
      const fixture = await (initialized ??= initialize())
      assert.deepEqual(await snapshot(fixture.db), baseline, 'previous case left data after teardown')
      cases++
      caseDb = new MemoryDb(fixture.config)
      // Do not reapply/fake migrations: the same real migrated schema and seed
      // snapshot were checked above. The fresh pool prevents old service queries
      // from writing into a later case after that pool has been closed.
      return await operation(caseDb)
    } finally {
      try {
        if (caseDb) await caseDb.close()
        if (initialized) {
          const fixture = await initialized
          // A real row outside ws-adopt is a leak canary. The reset must clear
          // it as well as all actual case data; workspace-only deletion fails.
          await fixture.db.getAdapter().requirePostgres().query(
            `INSERT INTO workspaces (id, title, namespace, created_at, updated_at)
             VALUES ('identity-fixture-leak-canary', 'leak canary', 'fixture', now(), now())`)
          await reset(fixture.db)
        }
      } catch (error) {
        poisoned = true
        throw error
      } finally {
        busy = false
      }
    }
  }
}
