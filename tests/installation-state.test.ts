import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import pg from 'pg'
import { MemoryDb } from '../src/db/index.js'
import { buildTestMemoryConfig } from './support/memory-db.js'
import {
  compareVersions,
  computeInstallationState,
  inferVersionCandidatesFromMigrations,
  inferVersionFromMigrations,
  parseReleaseHistory
} from '../src/core/installation-state.js'
import {
  classifyPostgresProbeError,
  getInstallationState,
  installationRecordPath,
  readInstallationRecord,
  recordInstalledVersionAfterVerifiedSetup,
  recordInstalledVersionAfterVerification
} from '../src/core/installation-state-runtime.js'

const repoRoot = join(import.meta.dirname, '..')
const releaseHistory = readFileSync(join(repoRoot, 'docs', 'release', 'RELEASE_HISTORY.md'), 'utf8')
const migrations = [
  { id: '20260531_terminal_bindings_replaced_by', description: 'Add replacement binding support' },
  { id: '20260601_terminal_bindings_unique_live_index', description: 'Constrain active bindings' },
  { id: '20260724_terminal_bindings_context_usage', description: 'Record context usage' }
]

function baseInput(overrides: Partial<Parameters<typeof computeInstallationState>[0]> = {}) {
  return {
    targetVersion: '0.5.0',
    record: null,
    recordReadable: true,
    probe: { reachable: true, existingSchema: false, appliedMigrationIds: [] },
    migrationRegistry: migrations,
    releaseHistory,
    ...overrides
  }
}

test('release history parser reads the shipped target and historical sections', () => {
  const sections = parseReleaseHistory(releaseHistory)
  assert.ok(sections.some((section) => section.version === '0.5.0'))
  assert.ok(sections.some((section) => section.version === '0.4.2'))
  assert.ok(sections.some((section) => section.version === '0.4.1'))
  assert.match(sections.find((section) => section.version === '0.4.1')?.changes ?? '', /bounded\s+release planning/)
  assert.ok(sections.find((section) => section.version === '0.4.1')?.requiredAction?.includes('new directory'))
  assert.ok(sections.find((section) => section.version === '0.4.1')?.compatibility?.includes('PostgreSQL 16+'))
})

test('release versions sort numerically and prereleases before final releases', () => {
  assert.ok(compareVersions('0.10.0', '0.9.0') > 0)
  assert.ok(compareVersions('0.3.0-r5', '0.3.0') < 0)
  assert.equal(compareVersions('0.4.2', '0.4.2'), 0)
})

test('missing release history is stated explicitly instead of implying no upgrade steps', () => {
  const state = computeInstallationState(baseInput({
    record: { version: '0.4.0', recordedAt: '2026-10-01T00:00:00.000Z' },
    releaseHistory: ''
  }))
  assert.deepEqual(state.upgradePlan.releases, [])
  assert.match(state.upgradePlan.releaseHistoryNote ?? '', /Release history is unavailable/)
  assert.equal(state.upgradePlan.backupRequired, true)
  assert.equal(state.upgradePlan.restartRequired, true)
})

test('pre-record migration baselines infer only a complete evidenced release', () => {
  assert.equal(inferVersionFromMigrations([
    '20260531_terminal_bindings_replaced_by',
    '20260601_terminal_bindings_unique_live_index'
  ]), '0.1.0')
  assert.equal(inferVersionFromMigrations(['unrecognized_migration']), null)
})

test('identical 0.4.1 and 0.4.2 migration baselines remain explicitly ambiguous', () => {
  const applied = [
    '20260531_terminal_bindings_replaced_by',
    '20260601_terminal_bindings_unique_live_index',
    '20260724_terminal_bindings_context_usage',
    '20260725_agent_checkpoint',
    '20260730_sessions_mcp_transport_session_id',
    '20260803_task_metadata_bounded_state',
    '20260816_review_findings_blocking',
    '20260818_review_findings_blocking_drop_not_null',
    '20260902_terminal_bindings_tmux_pane_id',
    '20260903_conversation_messages_lineage_key',
    '20260906_releases_v1'
  ]
  assert.deepEqual(inferVersionCandidatesFromMigrations(applied), ['0.4.1', '0.4.2'])
  const state = computeInstallationState(baseInput({
    probe: { reachable: true, existingSchema: true, appliedMigrationIds: applied }
  }))
  assert.equal(state.status, 'existing')
  assert.equal(state.installedVersion, null)
  assert.deepEqual(state.possibleInstalledVersions, ['0.4.1', '0.4.2'])
  assert.deepEqual(state.upgradePlan.releases.map((section) => [section.version, section.applicability]), [
    ['0.4.2', 'possible_already_installed'],
    ['0.5.0', 'required']
  ])
  assert.ok(state.upgradePlan.releaseHistoryNote?.includes('multiple package baselines'))
})

test('a fresh state requires a reachable database with no schema and a readable absent record', () => {
  const state = computeInstallationState(baseInput())
  assert.equal(state.status, 'fresh')
  assert.equal(state.installedVersion, null)
  assert.equal(state.pendingMigrations?.length, migrations.length)
  assert.equal(state.upgradePlan.backupRequired, false)
})

test('an existing pre-record schema is not fresh and receives an inferred version and release plan', () => {
  const state = computeInstallationState(baseInput({
    probe: {
      reachable: true,
      existingSchema: true,
      appliedMigrationIds: [
        '20260531_terminal_bindings_replaced_by',
        '20260601_terminal_bindings_unique_live_index',
        '20260724_terminal_bindings_context_usage',
        '20260725_agent_checkpoint',
        '20260730_sessions_mcp_transport_session_id',
        '20260803_task_metadata_bounded_state',
        '20260816_review_findings_blocking',
        '20260818_review_findings_blocking_drop_not_null'
      ]
    }
  }))
  assert.equal(state.status, 'existing')
  assert.equal(state.installedVersion, '0.3.0')
  assert.equal(state.installedVersionSource, 'schema_migrations')
  assert.deepEqual(state.upgradePlan.releases.map((section) => section.version), ['0.4.0', '0.4.1', '0.4.2', '0.5.0'])
  assert.equal(state.upgradePlan.backupRequired, true)
  assert.equal(state.upgradePlan.restartRequired, true)
})

test('unknown existing versions with pending migrations still require backup and restart', () => {
  const unknownVersion = computeInstallationState(baseInput({
    probe: { reachable: true, existingSchema: true, appliedMigrationIds: ['unrecognized_applied_migration'] },
    migrationVersionBaselines: { '0.1.0': ['known_baseline_migration'] }
  }))
  assert.equal(unknownVersion.status, 'existing')
  assert.equal(unknownVersion.installedVersion, null)
  assert.ok((unknownVersion.pendingMigrations?.length ?? 0) > 0)
  assert.equal(unknownVersion.upgradePlan.backupRequired, true)
  assert.equal(unknownVersion.upgradePlan.restartRequired, true)

  const recordedTargetWithPending = computeInstallationState(baseInput({
    record: { version: '0.5.0', recordedAt: '2026-10-01T00:00:00.000Z' },
    probe: { reachable: true, existingSchema: true, appliedMigrationIds: [] }
  }))
  assert.equal(recordedTargetWithPending.upgradePlan.backupRequired, true)
  assert.equal(recordedTargetWithPending.upgradePlan.restartRequired, true)
})

test('unknown version with an unavailable database gets conservative backup and restart guidance', () => {
  const state = computeInstallationState(baseInput({
    probe: { reachable: false, existingSchema: null, appliedMigrationIds: [], error: 'unreachable' }
  }))
  assert.equal(state.status, 'unknown')
  assert.equal(state.pendingMigrations, null)
  assert.equal(state.upgradePlan.backupRequired, true)
  assert.equal(state.upgradePlan.restartRequired, true)
})

test('a recorded version stays existing when PostgreSQL is unreachable; pending work stays unknown', () => {
  const state = computeInstallationState(baseInput({
    record: { version: '0.4.2', recordedAt: '2026-10-01T00:00:00.000Z' },
    probe: {
      reachable: false,
      existingSchema: null,
      appliedMigrationIds: [],
      error: 'authentication',
      message: 'PostgreSQL rejected the configured credentials.'
    }
  }))
  assert.equal(state.status, 'existing')
  assert.equal(state.installedVersion, '0.4.2')
  assert.equal(state.pendingMigrations, null)
  assert.equal(state.database.schemaFound, null)
  assert.ok(state.database.message?.includes('credentials'))
})

test('a same-version installation with no pending migrations does not request backup or restart', () => {
  const state = computeInstallationState(baseInput({
    targetVersion: '0.4.2',
    record: { version: '0.4.2', recordedAt: '2026-10-01T00:00:00.000Z' },
    probe: { reachable: true, existingSchema: true, appliedMigrationIds: migrations.map(({ id }) => id) }
  }))
  assert.equal(state.status, 'existing')
  assert.equal(state.installedVersion, state.targetVersion)
  assert.equal(state.upgradePlan.restartRequired, false)
  assert.equal(state.upgradePlan.backupRequired, false)
  assert.deepEqual(state.upgradePlan.releases, [])
})

test('an unreadable record or unreachable database is unknown, never fresh', () => {
  assert.equal(computeInstallationState(baseInput({ recordReadable: false })).status, 'unknown')
  assert.equal(computeInstallationState(baseInput({
    probe: { reachable: false, existingSchema: null, appliedMigrationIds: [] }
  })).status, 'unknown')
})

test('Postgres authentication diagnostics do not repeat secret-bearing driver messages', () => {
  const result = classifyPostgresProbeError({ code: '28P01', message: 'password=sensitive-value rejected' })
  assert.equal(result.error, 'authentication')
  assert.ok(result.message?.includes('Check CODORQ_PG_*'))
  assert.ok(!JSON.stringify(result).includes('sensitive-value'))
})

test('an actual unreachable PostgreSQL probe is non-throwing and respects an existing record', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-installation-unreachable-'))
  const names = ['CODORQ_DB_ENGINE', 'CODORQ_DIR', 'CODORQ_PG_HOST', 'CODORQ_PG_PORT', 'CODORQ_PG_DATABASE', 'CODORQ_PG_URL', 'CODORQ_PG_SSL', 'HOME', 'NODE_ENV']
  const original = new Map(names.map((name) => [name, process.env[name]]))
  try {
    process.env.CODORQ_DB_ENGINE = 'postgres'
    process.env.CODORQ_DIR = join(root, 'data')
    process.env.CODORQ_PG_HOST = '127.0.0.1'
    process.env.CODORQ_PG_PORT = '1'
    process.env.CODORQ_PG_DATABASE = 'codorq-test'
    delete process.env.CODORQ_PG_URL
    process.env.CODORQ_PG_SSL = 'false'
    process.env.HOME = root
    process.env.NODE_ENV = 'production'
    mkdirSync(process.env.CODORQ_DIR, { recursive: true })
    writeFileSync(installationRecordPath(process.env.CODORQ_DIR), JSON.stringify({
      version: '0.4.2', recordedAt: '2026-10-01T00:00:00.000Z'
    }))

    const state = await getInstallationState({ repoRoot })
    assert.equal(state.status, 'existing')
    assert.equal(state.installedVersion, '0.4.2')
    assert.equal(state.database.reachable, false)
    assert.equal(state.pendingMigrations, null)
    assert.ok(state.database.message?.includes('unreachable'))

    process.env.CODORQ_DIR = join(root, 'no-record')
    const unknown = await getInstallationState({ repoRoot })
    assert.equal(unknown.status, 'unknown')
    assert.equal(unknown.pendingMigrations, null)
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('packaged layout reads root release history and reports missing drift sources as unknown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-installation-packaged-'))
  const names = ['CODORQ_DB_ENGINE', 'CODORQ_DIR', 'HOME', 'NODE_ENV']
  const original = new Map(names.map((name) => [name, process.env[name]]))
  try {
    const dataDir = join(root, 'data')
    mkdirSync(dataDir)
    writeFileSync(installationRecordPath(dataDir), JSON.stringify({
      version: '0.4.0', recordedAt: '2026-10-01T00:00:00.000Z'
    }))
    writeFileSync(join(root, 'RELEASE_HISTORY.md'), releaseHistory)
    process.env.CODORQ_DB_ENGINE = 'sqlite'
    process.env.CODORQ_DIR = dataDir
    process.env.HOME = root
    process.env.NODE_ENV = 'test'

    const state = await getInstallationState({ repoRoot: root })
    assert.equal(state.status, 'existing')
    assert.deepEqual(state.upgradePlan.releases.map((section) => section.version), ['0.4.1', '0.4.2', '0.5.0', '0.5.1', '1.0.0', '1.0.1', '1.0.2', '1.0.3'])
    assert.equal(state.upgradePlan.releaseHistoryNote, null)
    assert.equal(state.upgradePlan.skills.driftCount, null)
    assert.match(state.upgradePlan.skills.summary[0] ?? '', /templates\/skills/)
    assert.equal(state.upgradePlan.hooks.ok, null)
    assert.match(state.upgradePlan.hooks.summary[0] ?? '', /scripts\/hooks/)

    writeFileSync(installationRecordPath(dataDir), JSON.stringify({
      version: '0.5.1', recordedAt: '2026-11-05T00:00:00.000Z'
    }))
    const upgrade = await getInstallationState({ repoRoot: root })
    assert.equal(upgrade.installedVersion, '0.5.1')
    assert.deepEqual(upgrade.upgradePlan.releases.map((section) => section.version), ['1.0.0', '1.0.1', '1.0.2', '1.0.3'])
    assert.match(upgrade.upgradePlan.releases[0]?.compatibility ?? '', /source release/)
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('SQLite inspection covers fresh and pre-record existing fixture schemas without creating state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-installation-state-'))
  const original = {
    engine: process.env.CODORQ_DB_ENGINE,
    dir: process.env.CODORQ_DIR,
    home: process.env.HOME,
    nodeEnv: process.env.NODE_ENV
  }
  try {
    const freshDir = join(root, 'fresh-data')
    process.env.CODORQ_DB_ENGINE = 'sqlite'
    process.env.CODORQ_DIR = freshDir
    process.env.HOME = root
    process.env.NODE_ENV = 'test'
    const fresh = await getInstallationState({ repoRoot })
    assert.equal(fresh.status, 'fresh')
    assert.equal(fresh.installedVersion, null)
    assert.equal(statSync(root).isDirectory(), true)
    assert.throws(() => statSync(freshDir), { code: 'ENOENT' }, 'planning must not create CODORQ_DIR')

    const existingDir = join(root, 'existing-data')
    mkdirSync(existingDir)
    const db = new Database(join(existingDir, 'memory.db'))
    db.exec('CREATE TABLE workspaces (id TEXT PRIMARY KEY); CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, description TEXT, applied_at TEXT);')
    db.prepare('INSERT INTO schema_migrations (id, description, applied_at) VALUES (?, ?, ?)').run(
      '20260531_terminal_bindings_replaced_by', 'first migration', '2026-05-31'
    )
    db.prepare('INSERT INTO schema_migrations (id, description, applied_at) VALUES (?, ?, ?)').run(
      '20260601_terminal_bindings_unique_live_index', 'second migration', '2026-06-01'
    )
    db.close()
    process.env.CODORQ_DIR = existingDir
    const existing = await getInstallationState({ repoRoot })
    assert.equal(existing.status, 'existing')
    assert.equal(existing.installedVersion, '0.1.0')
    assert.equal(existing.installedVersionSource, 'schema_migrations')
    assert.equal(exists(join(existingDir, 'installation-state.json')), false)
  } finally {
    if (original.engine === undefined) delete process.env.CODORQ_DB_ENGINE
    else process.env.CODORQ_DB_ENGINE = original.engine
    if (original.dir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = original.dir
    if (original.home === undefined) delete process.env.HOME
    else process.env.HOME = original.home
    if (original.nodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = original.nodeEnv
    rmSync(root, { recursive: true, force: true })
  }
})

// A pane's CODORQ_PG_HOST/PORT/DATABASE/URL select the serving runtime database, so the fixture
// never reads them; only credentials may come from the environment, as in CI.
const ISOLATED_POSTGRES = { host: 'localhost', port: 5432, database: 'codorq-test' } as const

async function assertIsolatedTestDatabase(postgres: Pick<pg.Pool, 'query'>): Promise<void> {
  const result = await postgres.query<{ name: string }>('SELECT current_database() AS name')
  const name = result.rows[0]?.name
  if (name !== ISOLATED_POSTGRES.database) {
    throw new Error(`refusing installation-state fixture writes outside ${ISOLATED_POSTGRES.database}: connected to ${name ?? 'unknown'}`)
  }
}

test('Postgres fixture refuses before any write when the connection is not the isolated test database', async () => {
  const statements: string[] = []
  const stub = {
    query: async (sql: string) => {
      statements.push(sql)
      return { rows: [{ name: 'codorq' }] }
    }
  } as unknown as Pick<pg.Pool, 'query'>
  await assert.rejects(assertIsolatedTestDatabase(stub), /refusing installation-state fixture writes outside codorq-test: connected to codorq/)
  assert.deepEqual(statements, ['SELECT current_database() AS name'])

  statements.length = 0
  const isolated = {
    query: async (sql: string) => {
      statements.push(sql)
      return { rows: [{ name: 'codorq-test' }] }
    }
  } as unknown as Pick<pg.Pool, 'query'>
  await assertIsolatedTestDatabase(isolated)
  assert.deepEqual(statements, ['SELECT current_database() AS name'])
})

test('Postgres fixture schemas cover fresh, pre-record existing and recorded installations', async (context) => {
  const postgres = new pg.Pool({
    ...ISOLATED_POSTGRES,
    user: process.env.CODORQ_PG_USER,
    password: process.env.CODORQ_PG_PASSWORD,
    ssl: false,
    connectionTimeoutMillis: 1500
  })
  try {
    await postgres.query('SELECT 1')
  } catch {
    context.skip('isolated codorq-test PostgreSQL is unavailable')
    await postgres.end()
    return
  }
  try {
    await assertIsolatedTestDatabase(postgres)
  } catch (error) {
    await postgres.end()
    throw error
  }

  const suffix = randomUUID().replaceAll('-', '')
  const freshSchema = `codorq_install_fresh_${suffix}`
  const existingSchema = `codorq_install_existing_${suffix}`
  const root = mkdtempSync(join(tmpdir(), 'codorq-installation-postgres-'))
  const original = {
    engine: process.env.CODORQ_DB_ENGINE,
    dir: process.env.CODORQ_DIR,
    schema: process.env.CODORQ_PG_SCHEMA,
    database: process.env.CODORQ_PG_DATABASE,
    host: process.env.CODORQ_PG_HOST,
    port: process.env.CODORQ_PG_PORT,
    url: process.env.CODORQ_PG_URL,
    ssl: process.env.CODORQ_PG_SSL,
    home: process.env.HOME,
    nodeEnv: process.env.NODE_ENV
  }
  try {
    await postgres.query(`CREATE SCHEMA ${freshSchema}`)
    await postgres.query(`CREATE SCHEMA ${existingSchema}`)
    await postgres.query(`CREATE TABLE ${existingSchema}.workspaces (id TEXT PRIMARY KEY)`)
    await postgres.query(`CREATE TABLE ${existingSchema}.schema_migrations (id TEXT PRIMARY KEY, description TEXT, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`)
    await postgres.query(
      `INSERT INTO ${existingSchema}.schema_migrations (id, description) VALUES ($1, $2), ($3, $4)`,
      [
        '20260531_terminal_bindings_replaced_by', 'first migration',
        '20260601_terminal_bindings_unique_live_index', 'second migration'
      ]
    )
    process.env.CODORQ_DB_ENGINE = 'postgres'
    delete process.env.CODORQ_PG_URL
    process.env.CODORQ_PG_HOST = ISOLATED_POSTGRES.host
    process.env.CODORQ_PG_PORT = String(ISOLATED_POSTGRES.port)
    process.env.CODORQ_PG_DATABASE = ISOLATED_POSTGRES.database
    process.env.CODORQ_PG_SSL = 'false'
    process.env.CODORQ_DIR = join(root, 'fresh')
    process.env.HOME = root
    process.env.NODE_ENV = 'test'
    process.env.CODORQ_PG_SCHEMA = freshSchema
    const fresh = await getInstallationState({ repoRoot })
    assert.equal(fresh.status, 'fresh')

    process.env.CODORQ_PG_SCHEMA = existingSchema
    process.env.CODORQ_DIR = join(root, 'existing')
    const existing = await getInstallationState({ repoRoot })
    assert.equal(existing.status, 'existing')
    assert.equal(existing.installedVersion, '0.1.0')
    assert.equal(existing.installedVersionSource, 'schema_migrations')
    await postgres.query(`DELETE FROM ${existingSchema}.schema_migrations`)
    process.env.CODORQ_DIR = join(root, 'empty-existing')
    const emptyExisting = await getInstallationState({ repoRoot })
    assert.equal(emptyExisting.status, 'existing')
    assert.equal(emptyExisting.installedVersion, null)

    mkdirSync(join(root, 'recorded'))
    writeFileSync(installationRecordPath(join(root, 'recorded')), JSON.stringify({
      version: '0.4.2', recordedAt: '2026-10-01T00:00:00.000Z'
    }))
    process.env.CODORQ_DIR = join(root, 'recorded')
    const recorded = await getInstallationState({ repoRoot })
    assert.equal(recorded.status, 'existing')
    assert.equal(recorded.installedVersion, '0.4.2')
    assert.equal(recorded.installedVersionSource, 'installation_record')
  } finally {
    await postgres.query(`DROP SCHEMA IF EXISTS ${freshSchema} CASCADE`)
    await postgres.query(`DROP SCHEMA IF EXISTS ${existingSchema} CASCADE`)
    await postgres.end()
    if (original.engine === undefined) delete process.env.CODORQ_DB_ENGINE
    else process.env.CODORQ_DB_ENGINE = original.engine
    if (original.dir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = original.dir
    if (original.schema === undefined) delete process.env.CODORQ_PG_SCHEMA
    else process.env.CODORQ_PG_SCHEMA = original.schema
    if (original.database === undefined) delete process.env.CODORQ_PG_DATABASE
    else process.env.CODORQ_PG_DATABASE = original.database
    if (original.host === undefined) delete process.env.CODORQ_PG_HOST
    else process.env.CODORQ_PG_HOST = original.host
    if (original.port === undefined) delete process.env.CODORQ_PG_PORT
    else process.env.CODORQ_PG_PORT = original.port
    if (original.url === undefined) delete process.env.CODORQ_PG_URL
    else process.env.CODORQ_PG_URL = original.url
    if (original.ssl === undefined) delete process.env.CODORQ_PG_SSL
    else process.env.CODORQ_PG_SSL = original.ssl
    if (original.home === undefined) delete process.env.HOME
    else process.env.HOME = original.home
    if (original.nodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = original.nodeEnv
    rmSync(root, { recursive: true, force: true })
  }
})

test('installation record is written only after successful setup and database verification', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-installation-record-'))
  try {
    assert.throws(() => recordInstalledVersionAfterVerification(root, '0.5.0', {
      setupVerified: false as true,
      databaseVerified: true
    }))
    assert.throws(() => statSync(installationRecordPath(root)), { code: 'ENOENT' })
    recordInstalledVersionAfterVerification(root, '0.5.0', { setupVerified: true, databaseVerified: true })
    assert.equal(JSON.parse(readFileSync(installationRecordPath(root), 'utf8')).version, '0.5.0')
    assert.equal(statSync(installationRecordPath(root)).mode & 0o777, 0o600)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verified database setup records the target version only when every migration is applied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-verified-installation-record-'))
  const incompleteDb = new Database(':memory:')
  try {
    incompleteDb.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, description TEXT, applied_at TEXT)')
    await assert.rejects(
      recordInstalledVersionAfterVerifiedSetup(root, '0.5.0', 'sqlite', incompleteDb),
      /remain pending/
    )
    assert.throws(() => statSync(installationRecordPath(root)), { code: 'ENOENT' })

    const db = new MemoryDb(buildTestMemoryConfig({ dataDir: root, dbPath: ':memory:' }))
    try {
      await db.init()
      const record = await recordInstalledVersionAfterVerifiedSetup(
        root,
        '0.5.0',
        db.getEngine(),
        db.getAdapter().requireSqlite()
      )
      assert.equal(record.version, '0.5.0')
      assert.equal(JSON.parse(readFileSync(installationRecordPath(root), 'utf8')).version, '0.5.0')
      assert.equal(statSync(installationRecordPath(root)).mode & 0o777, 0o600)
    } finally {
      await db.close()
    }
  } finally {
    incompleteDb.close()
    rmSync(root, { recursive: true, force: true })
  }
})

function exists(path: string): boolean {
  try { statSync(path); return true } catch { return false }
}

for (const inaccessible of ['directory', 'record'] as const) {
  test(`inaccessible installation ${inaccessible} is unknown rather than fresh`, async (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      t.skip('requires POSIX permissions under a non-root user')
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'codorq-installation-permission-'))
    const dataDir = join(root, 'existing')
    mkdirSync(dataDir)
    const recordPath = installationRecordPath(dataDir)
    writeFileSync(recordPath, JSON.stringify({ version: '0.4.2', recordedAt: '2026-10-01T00:00:00.000Z' }))
    if (inaccessible === 'directory') {
      const db = new Database(join(dataDir, 'memory.db'))
      db.exec('CREATE TABLE workspaces (id TEXT PRIMARY KEY)')
      db.close()
    }
    const envKeys = ['CODORQ_DIR', 'CODORQ_DB_ENGINE'] as const
    const original = envKeys.map((key) => process.env[key])
    const hiddenPath = inaccessible === 'directory' ? dataDir : recordPath
    try {
      process.env.CODORQ_DIR = dataDir
      process.env.CODORQ_DB_ENGINE = 'sqlite'
      chmodSync(hiddenPath, 0)
      assert.equal(readInstallationRecord(dataDir).readable, false)
      const state = await getInstallationState({ repoRoot })
      assert.equal(state.status, 'unknown')
      if (inaccessible === 'directory') {
        assert.equal(state.database.reachable, false)
        assert.match(state.database.message ?? '', /could not be inspected/)
      }
      assert.equal(statSync(hiddenPath).mode & 0o777, 0, 'inspection does not change permissions')
    } finally {
      chmodSync(hiddenPath, inaccessible === 'directory' ? 0o700 : 0o600)
      envKeys.forEach((key, i) => {
        if (original[i] === undefined) delete process.env[key]
        else process.env[key] = original[i]
      })
      rmSync(root, { recursive: true, force: true })
    }
  })
}
