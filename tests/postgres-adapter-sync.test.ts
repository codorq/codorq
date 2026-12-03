
import test from 'node:test'
import assert from 'node:assert/strict'
import type pg from 'pg'
import { PostgresAdapter } from '../src/db/adapters/postgres.js'
import { buildPostgresSchemaSql } from '../src/db/postgres_schema.js'
import { MIGRATIONS } from '../src/db/migrations.js'
import { RUNTIME_COLUMN_DEFS } from '../src/db/runtime_columns.js'
import type { PostgresConfig } from '../src/config.js'
import { partialRecord } from './support/partial-shape.js'

function seedExistingRuntimeColumns(schemaPresence: Map<string, boolean>): void {
  for (const def of RUNTIME_COLUMN_DEFS) {
    schemaPresence.set(`${def.table}.${def.column}`, true)
  }
}

test('Postgres schema review_findings includes dedup_key column and registers runtime-column migration', () => {
  const sql = buildPostgresSchemaSql()

  assert.match(sql, /CREATE TABLE IF NOT EXISTS review_findings[\s\S]*?dedup_key TEXT,[\s\S]*?\);/)
  assert.doesNotMatch(
    sql,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_review_findings_dedup_key/,
    'The dedup_key unique index must NOT live in the static schema SQL: on existing deployments it would run before ensureColumn adds the column. It belongs in PostgresAdapter.init() after the runtime-column migration.'
  )

  const reviewDedupColumn = RUNTIME_COLUMN_DEFS.find(
    (def) => def.table === 'review_findings' && def.column === 'dedup_key'
  )
  assert.ok(reviewDedupColumn, 'review_findings.dedup_key must be in RUNTIME_COLUMN_DEFS for existing-deployment migration')
  assert.equal(reviewDedupColumn?.postgresDef, 'TEXT')
  assert.equal(reviewDedupColumn?.sqliteDef, 'TEXT')
})

test('every CREATE TABLE in the static Postgres schema only REFERENCES a table already created earlier (regression: dream_runs/workspaces forward-reference broke every fresh bootstrap)', () => {
  const sql = buildPostgresSchemaSql()
  const tableOrder: { name: string; pos: number }[] = []
  for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)) {
    tableOrder.push({ name: m[1], pos: m.index! })
  }
  const positionOf = new Map(tableOrder.map((t) => [t.name, t.pos]))

  const violations: string[] = []
  for (const m of sql.matchAll(/REFERENCES (\w+)\(/g)) {
    const target = m[1]
    const refPos = m.index!
    const targetPos = positionOf.get(target)
    if (targetPos !== undefined && targetPos > refPos) {
      const owner = [...tableOrder].reverse().find((t) => t.pos <= refPos)?.name
      violations.push(`${owner} references ${target} before ${target} is created`)
    }
  }
  assert.deepEqual(violations, [], violations.join('; '))
})

test('MCP transport index is created by its migration, not the static schema', async () => {
  const sql = buildPostgresSchemaSql()
  assert.match(sql, /CREATE TABLE IF NOT EXISTS sessions[\s\S]*?mcp_transport_session_id TEXT[\s\S]*?\);/)
  assert.doesNotMatch(
    sql,
    /CREATE INDEX IF NOT EXISTS idx_sessions_mcp_transport_session_id/,
    'Existing databases apply the static schema before migrations, so the index must not reference the new column yet.'
  )

  const migration = MIGRATIONS.find((entry) => entry.id === '20260730_sessions_mcp_transport_session_id')
  assert.ok(migration)

  const statements: string[] = []
  const pool = {
    query: async (statement: string) => {
      statements.push(statement)
      return { rows: [], rowCount: 0 }
    }
  }
  await migration!.up(pool as any, 'postgres')

  assert.deepEqual(statements, [
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mcp_transport_session_id TEXT',
    'CREATE INDEX IF NOT EXISTS idx_sessions_mcp_transport_session_id ON sessions(mcp_transport_session_id)'
  ])
})

test('PostgresAdapter.init creates the review_findings dedup_key unique index AFTER ensureColumn migrates the column (regression: 9af93105)', async () => {
  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  const schemaPresence = new Map<string, boolean>()
  const appliedMigrations = new Set<string>()

  const handleQuery = async (text: string, params: readonly unknown[] = []) => {
    queries.push({ text, params })

    if (text.indexOf('SELECT id, applied_at::text FROM schema_migrations') !== -1) {
      return { rows: [...appliedMigrations].map((id) => ({ id, applied_at: new Date().toISOString() })), rowCount: appliedMigrations.size }
    }

    if (text.indexOf('INSERT INTO schema_migrations') !== -1) {
      appliedMigrations.add(String(params[0]))
      return { rows: [], rowCount: 1 }
    }

    if (text.indexOf('information_schema.columns') !== -1) {
      const key = params[0] + '.' + params[1]
      const exists = schemaPresence.get(key) || false
      return { rows: exists ? [{ 1: 1 }] : [], rowCount: exists ? 1 : 0 }
    }

    if (text.indexOf('ALTER TABLE') !== -1) {
      const match = text.match(/ALTER TABLE (\w+) ADD COLUMN(?: IF NOT EXISTS)? (\w+)/)
      if (match) {
        schemaPresence.set(match[1] + '.' + match[2], true)
      }
      return { rows: [], rowCount: 1 }
    }

    if (text.indexOf('CREATE UNIQUE INDEX') !== -1 && text.indexOf('review_findings(workspace_id, dedup_key)') !== -1) {
      if (!schemaPresence.get('review_findings.dedup_key')) {
        throw new Error('column "dedup_key" does not exist')
      }
      return { rows: [], rowCount: 1 }
    }

    if (text.indexOf('SELECT COUNT(*) as n FROM agent_capabilities') !== -1) {
      return { rows: [{ n: '1' }], rowCount: 1 }
    }

    return { rows: [], rowCount: 1 }
  }

  const fakePool = {
    query: handleQuery,
    connect: async () => ({ query: handleQuery, release: () => {} })
  } as unknown as pg.Pool

  const adapter = new PostgresAdapter({ url: 'postgres://localhost/test' } as any)
  ;(adapter as any).pool = fakePool

  await adapter.init()

  const alterIdx = queries.findIndex((q) => q.text.indexOf('ALTER TABLE review_findings ADD COLUMN dedup_key') !== -1)
  const uniqueIdxIdx = queries.findIndex((q) => q.text.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS idx_review_findings_dedup_key') !== -1)

  assert.ok(alterIdx >= 0, 'ALTER TABLE review_findings ADD COLUMN dedup_key must be issued')
  assert.ok(uniqueIdxIdx >= 0, 'CREATE UNIQUE INDEX idx_review_findings_dedup_key must be issued')
  assert.ok(alterIdx < uniqueIdxIdx, 'ALTER TABLE for dedup_key must run before the unique index')
})

test('Postgres schema includes approvals table used by approval cleanup reaper', () => {
  const sql = buildPostgresSchemaSql()

  assert.match(sql, /CREATE TABLE IF NOT EXISTS approvals/)
  assert.match(sql, /workspace_id TEXT NOT NULL REFERENCES workspaces\(id\) ON DELETE CASCADE/)
  assert.match(sql, /session_id TEXT NOT NULL REFERENCES sessions\(id\) ON DELETE CASCADE/)
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_approvals_workspace_id ON approvals\(workspace_id\)/)
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_approvals_session_id ON approvals\(session_id\)/)
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals\(status\)/)
})

test('PostgresAdapter.init handles missing runtime columns (regression: 08c95b08)', async () => {
  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  const schemaPresence = new Map<string, boolean>()
  const appliedMigrations = new Set<string>()

  const handleQuery2 = async (text: string, params: readonly unknown[] = []) => {
    queries.push({ text, params })

    if (text.indexOf('SELECT id, applied_at::text FROM schema_migrations') !== -1) {
      return { rows: [...appliedMigrations].map((id) => ({ id, applied_at: new Date().toISOString() })), rowCount: appliedMigrations.size }
    }

    if (text.indexOf('INSERT INTO schema_migrations') !== -1) {
      appliedMigrations.add(String(params[0]))
      return { rows: [], rowCount: 1 }
    }

    if (text.indexOf('information_schema.columns') !== -1) {
      const key = params[0] + '.' + params[1]
      const exists = schemaPresence.get(key) || false
      return { rows: exists ? [{ 1: 1 }] : [], rowCount: exists ? 1 : 0 }
    }

    if (text.indexOf('ALTER TABLE') !== -1) {
      const match = text.match(/ALTER TABLE (\w+) ADD COLUMN(?: IF NOT EXISTS)? (\w+)/)
      if (match) {
        schemaPresence.set(match[1] + '.' + match[2], true)
      }
      return { rows: [], rowCount: 1 }
    }

    if (text.indexOf('SELECT COUNT(*) as n FROM agent_capabilities') !== -1) {
      return { rows: [{ n: '1' }], rowCount: 1 }
    }

    return { rows: [], rowCount: 1 }
  }

  const fakePool = {
    query: handleQuery2,
    connect: async () => ({ query: handleQuery2, release: () => {} })
  } as unknown as pg.Pool

  const adapter = new PostgresAdapter(partialRecord<PostgresConfig>({ url: 'postgres://localhost/test' }))
  ;(adapter as any).pool = fakePool

  // 1. Initial run: simulate columns being missing initially
  await adapter.init()

  // Verify ensureColumn was called and issued ALTER TABLE
  const alterQueries = queries.filter(q => q.text.indexOf('ALTER TABLE') !== -1)
  assert.ok(alterQueries.length > 0, 'Expected ALTER TABLE queries for missing columns')

  // Specifically check for the 6 incident columns from task 08c95b08
  const missingColumns = [
    'lessons.dream_run_id',
    'lessons.evidence_refs_json',
    'lessons.generation',
    'memory_docs.dream_run_id',
    'memory_docs.evidence_refs_json',
    'memory_docs.generation'
  ]
  for (const col of missingColumns) {
    const [table, column] = col.split('.')
    const hasAlter = alterQueries.some(q => q.text.includes(`ALTER TABLE ${table} ADD COLUMN ${column}`))
    assert.ok(hasAlter, `Expected ALTER TABLE for missing column ${col}`)
  }

  // Verify all info schema queries used current_schema()
  const infoSchemaQueries = queries.filter(q => q.text.indexOf('information_schema.columns') !== -1)
  for (const q of infoSchemaQueries) {
    assert.ok(q.text.indexOf('table_schema = current_schema()') !== -1, 'Query must be scoped to current_schema()')
  }

  // 2. Second run: simulate columns already existing
  queries.length = 0
  seedExistingRuntimeColumns(schemaPresence)
  await adapter.init()
  const alterQueries2 = queries.filter(q => q.text.indexOf('ALTER TABLE') !== -1)
  assert.strictEqual(alterQueries2.length, 0, 'Should not issue ALTER TABLE if columns already exist')
})

test('PostgresAdapter.init fails fast if integrity check fails post-sync', async () => {
  const handleFailQuery = async (text: string) => {
    if (text.indexOf('information_schema.columns') !== -1) {
      return { rows: [], rowCount: 0 }
    }
    if (text.indexOf('SELECT COUNT(*) as n FROM agent_capabilities') !== -1) {
      return { rows: [{ n: '1' }], rowCount: 1 }
    }
    return { rows: [], rowCount: 1 }
  }

  const fakePool = {
    query: handleFailQuery,
    connect: async () => ({ query: handleFailQuery, release: () => {} })
  } as unknown as pg.Pool

  const adapter = new PostgresAdapter(partialRecord<PostgresConfig>({ url: 'postgres://localhost/test' }))
  ;(adapter as any).pool = fakePool

  await assert.rejects(
    adapter.init(),
    /Critical: Required column .* is missing after init()/
  )
})
