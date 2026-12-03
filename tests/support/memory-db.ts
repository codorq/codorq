import { randomUUID } from 'node:crypto'
import { after } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { MemoryDb } from '../../src/db/index.js'
import type { MemoryConfig, PostgresConfig } from '../../src/config.js'
import { testFixturePath, testFixtureRoot } from './fixture-paths.js'
import type { PartialShape } from './partial-shape.js'

// Fixtures that construct MemoryDb/MemoryConfig directly pass only the fields they care about.
// See partial-shape.ts for why the shape is not completed here.
export const partialMemoryConfig = (config: PartialShape<MemoryConfig>): MemoryConfig =>
  config as MemoryConfig

const DEFAULT_POSTGRES: MemoryConfig['postgres'] = {
  host: 'localhost',
  port: 5432,
  database: 'codorq-test'
}

const postgresSchemasByConfig = new WeakMap<object, string>()
const postgresSchemasToDrop = new Map<string, PostgresConfig>()

function postgresPoolConfig(config: PostgresConfig): pg.PoolConfig {
  return {
    connectionString: config.url,
    host: config.url ? undefined : config.host,
    port: config.url ? undefined : config.port,
    user: config.url ? undefined : config.user,
    password: config.url ? undefined : config.password,
    database: config.url ? undefined : config.database,
    ssl: config.ssl
      ? { rejectUnauthorized: config.sslRejectUnauthorized !== false }
      : false
  }
}

function schemaForConfig(configKey: object): string {
  const existing = postgresSchemasByConfig.get(configKey)
  if (existing) return existing
  const schema = `codorq_test_${process.pid}_${randomUUID().replaceAll('-', '')}`
  postgresSchemasByConfig.set(configKey, schema)
  return schema
}

async function ensurePostgresSchema(config: PostgresConfig): Promise<void> {
  if (!config.schema) throw new Error('Postgres test schema is required')
  const pool = new pg.Pool(postgresPoolConfig(config))
  try {
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${config.schema}`)
  } finally {
    await pool.end()
  }
  postgresSchemasToDrop.set(config.schema, config)
}

after(async () => {
  for (const [schema, config] of postgresSchemasToDrop) {
    const pool = new pg.Pool(postgresPoolConfig(config))
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    } finally {
      await pool.end()
    }
  }
})

export function buildTestMemoryConfig(overrides: Partial<MemoryConfig> = {}): MemoryConfig {
  const fixturePort = process.env.CODORQ_TEST_DEFAULT_PG_PORT
  const port = fixturePort === undefined ? DEFAULT_POSTGRES.port : Number(fixturePort)
  if (fixturePort !== undefined) {
    assert.match(fixturePort, /^\d+$/, 'Default test PostgreSQL port must be numeric')
    assert.ok(port > 0 && port <= 65535, 'Default test PostgreSQL port is out of range')
  }
  return partialMemoryConfig({
    dataDir: testFixtureRoot(),
    dbPath: ':memory:',
    dbEngine: 'sqlite',
    postgres: { ...DEFAULT_POSTGRES, port },
    memoryDir: testFixturePath('memory'),
    longTermMemoryPath: testFixturePath('MEMORY.md'),
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    profile: 'default',
    retentionPolicy: 'forever',
    redactSensitive: false,
    ttlDays: 0,
    agentHeartbeatTtlMs: 10 * 60 * 1000,
    watcher: { enabled: false, debounceMs: 250, pollMs: 1000 },
    semantic: {
      enabled: false,
      provider: 'local-hash',
      model: 'local-hash-v1',
      dims: 384,
      minScore: 0.22,
      maxCandidates: 400,
      scoreWeight: 2,
      commandTimeoutMs: 8000
    },
    events: { enabled: false, dir: testFixturePath('events') },
    logging: { enabled: false, dir: testFixturePath('logs'), console: false, minLevel: 'info' },
    scheduler: {
      disabled: false,
      idleWakeIntervalMs: 120000,
      leadWakeDebounceMs: 2000,
      leadWakeCooldownMs: 0,
      wakeAckTimeoutMs: 30000
    },
    snapshots: { dir: testFixturePath('snapshots') },
    ...overrides
  })
}

export async function createTestMemoryDb(overrides: Partial<MemoryConfig> = {}): Promise<MemoryDb> {
  return (await createTestMemoryDbWithConfig(overrides)).db
}

// Test-only fixture owners need the exact generated private schema when opening
// a fresh pool against a schema whose real migrations have already completed.
function safeRealpath(target: string): string {
  try { return realpathSync(target) } catch { return resolve(target) }
}

export function ensureIsolatedTestCodorqDir(): string {
  const realCodorqDir = safeRealpath(join(homedir(), '.codorq'))
  const tempRoot = safeRealpath(tmpdir())
  const current = process.env.CODORQ_DIR ? safeRealpath(process.env.CODORQ_DIR) : ''
  const inTemp = Boolean(current && (current.startsWith(`${tempRoot}/`) || current === tempRoot))
  const isolated = !current || current === realCodorqDir || !inTemp ? safeRealpath(testFixtureRoot()) : current
  process.env.CODORQ_DIR = isolated
  process.env.CODORQ_DATA_DIR = isolated
  if (process.env.CODORQ_CHANNEL_STATE_DIR) {
    const currentChannelDir = safeRealpath(process.env.CODORQ_CHANNEL_STATE_DIR)
    const channelInTemp = currentChannelDir.startsWith(`${tempRoot}/`) || currentChannelDir === tempRoot
    const channelInRealHome = currentChannelDir === realCodorqDir || currentChannelDir.startsWith(`${realCodorqDir}/`)
    if (!channelInTemp || channelInRealHome) {
      delete process.env.CODORQ_CHANNEL_STATE_DIR
    }
  }
  return isolated
}

export async function createTestMemoryDbWithConfig(overrides: Partial<MemoryConfig> = {}): Promise<{ db: MemoryDb; config: MemoryConfig }> {
  ensureIsolatedTestCodorqDir()
  const config = buildTestMemoryConfig(overrides)
  if (config.dbEngine === 'postgres') {
    config.postgres = {
      ...config.postgres,
      schema: schemaForConfig(overrides)
    }
    await ensurePostgresSchema(config.postgres)
  }
  const db = new MemoryDb(config)
  try {
    await db.init()
  } catch (error) {
    // The caller never receives this instance when initialization fails, so it
    // cannot close the application pool. Schema cleanup still belongs to after().
    try {
      await db.close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Test database initialization and close failed')
    }
    throw error
  }
  return { db, config }
}

// Opt-in for suites whose PostgreSQL cases are serialized. Reuse one real
// migrated schema only after checking its full table inventory and resetting
// every table to its migrated baseline after each case.
export function createSequentialPostgresTestFixture() {
  const seededTables = new Set(['schema_meta', 'schema_migrations', 'agent_capabilities'])
  let initialized: Promise<{ config: MemoryConfig; tables: string[]; baseline: Record<string, string> }> | undefined
  let queue = Promise.resolve()
  let poisoned = false
  let schema = ''

  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
  const literal = (name: string) => `'${name.replaceAll("'", "''")}'`
  const tableList = async (db: MemoryDb) => {
    const result = await db.getAdapter().requirePostgres().query<{ name: string; kind: string }>(
      `SELECT c.relname AS name, c.relkind AS kind FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname`, [schema])
    if (result.rows.length === 0 || result.rows.some(row => row.kind !== 'r')) {
      throw new Error('PostgreSQL fixture has no tables or contains an unsupported relation kind')
    }
    return result.rows.map(row => row.name)
  }
  const snapshot = async (db: MemoryDb, tables: string[]) => {
    const sql = tables.map(name => `SELECT ${literal(name)} AS name,
      COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb)::text AS rows
      FROM ${quote(schema)}.${quote(name)} t`).join(' UNION ALL ')
    const result = await db.getAdapter().requirePostgres().query<{ name: string; rows: string }>(sql)
    return Object.fromEntries(result.rows.map(row => [row.name, row.rows]))
  }
  const initialize = async () => {
    const started = performance.now()
    const fixture = await createTestMemoryDbWithConfig({ dbEngine: 'postgres' })
    try {
      schema = fixture.config.postgres.schema!
      if (!new RegExp(`^codorq_test_${process.pid}_[a-f0-9]+$`).test(schema)) {
        throw new Error(`Unexpected PostgreSQL fixture schema: ${schema}`)
      }
      const current = await fixture.db.getAdapter().requirePostgres().query<{ schema: string }>('SELECT current_schema() AS schema')
      if (current.rows[0]?.schema !== schema) throw new Error('PostgreSQL fixture is not connected to its owned schema')
      const tables = await tableList(fixture.db)
      const baseline = await snapshot(fixture.db, tables)
      for (const [name, rows] of Object.entries(baseline)) {
        assert.ok(rows === '[]' || seededTables.has(name), `unexpected migrated seed in ${name}; review fixture reset support`)
      }
      if (process.env.CODORQ_TEST_FIXTURE_TIMINGS === '1') {
        process.stderr.write(JSON.stringify({ fixture: 'sequential-postgres', phase: 'migrate-and-baseline', ms: performance.now() - started, tables: tables.length }) + '\n')
      }
      return { config: fixture.config, tables, baseline }
    } finally {
      await fixture.db.close()
    }
  }
  const reset = async (db: MemoryDb, tables: string[], baseline: Record<string, string>) => {
    assert.deepEqual(await tableList(db), tables, 'PostgreSQL fixture table inventory changed; refusing reset')
    const current = await db.getAdapter().requirePostgres().query<{ schema: string }>('SELECT current_schema() AS schema')
    assert.equal(current.rows[0]?.schema, schema, 'never reset another schema')
    const client = await db.getAdapter().requirePostgres().connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL lock_timeout = '5s'`)
      await client.query(`SET LOCAL statement_timeout = '5s'`)
      await client.query(`TRUNCATE ${tables.map(name => `${quote(schema)}.${quote(name)}`).join(', ')} RESTART IDENTITY`)
      for (const [name, rows] of Object.entries(baseline)) {
        if (rows !== '[]') {
          await client.query(`INSERT INTO ${quote(schema)}.${quote(name)}
            SELECT * FROM jsonb_populate_recordset(NULL::${quote(schema)}.${quote(name)}, $1::jsonb)`, [rows])
        }
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    const actual = await snapshot(db, tables)
    assert.deepEqual(actual, baseline, 'PostgreSQL fixture reset did not restore the complete migrated baseline')
  }

  return async <T>(operation: (db: MemoryDb) => Promise<T>): Promise<T> => {
    const previous = queue
    let release!: () => void
    queue = new Promise<void>(resolve => { release = resolve })
    await previous
    let db: MemoryDb | undefined
    try {
      if (poisoned) throw new Error('PostgreSQL fixture reset previously failed; refusing reuse')
      const fixture = await (initialized ??= initialize())
      db = new MemoryDb(fixture.config)
      const current = await db.getAdapter().requirePostgres().query<{ schema: string }>('SELECT current_schema() AS schema')
      assert.equal(current.rows[0]?.schema, schema, 'case connection is not using its owned schema')
      const verificationStarted = performance.now()
      const before = await snapshot(db, fixture.tables)
      assert.deepEqual(before, fixture.baseline, 'PostgreSQL fixture contains rows from a prior case')
      if (process.env.CODORQ_TEST_FIXTURE_TIMINGS === '1') {
        process.stderr.write(JSON.stringify({ fixture: 'sequential-postgres', phase: 'baseline-verify', ms: performance.now() - verificationStarted }) + '\n')
      }
      return await operation(db)
    } finally {
      try {
        if (db) await db.close()
        db = undefined
        if (initialized) {
          const fixture = await initialized
          const resetDb = new MemoryDb(fixture.config)
          try {
          const resetStarted = performance.now()
          await reset(resetDb, fixture.tables, fixture.baseline)
          if (process.env.CODORQ_TEST_FIXTURE_TIMINGS === '1') {
            process.stderr.write(JSON.stringify({ fixture: 'sequential-postgres', phase: 'reset', ms: performance.now() - resetStarted }) + '\n')
          }
          } finally {
            await resetDb.close()
          }
        }
      } catch (error) {
        poisoned = true
        throw error
      } finally {
        release()
      }
    }
  }
}
