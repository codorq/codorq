import Database from 'better-sqlite3'
import pg from 'pg'
import {
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PostgresConfig } from '../config.js'
import { getMigrationStatus, MIGRATIONS } from '../db/migrations.js'
import { doctorHooks } from '../hooks/wiring.js'
import { scanSkillDrift } from './skill-drift-check.js'
import { ensurePrivateDirectory, PRIVATE_FILE_MODE } from '../runtime/file-permissions.js'
import { CODORQ_VERSION } from '../version.js'
import { installationRecordPath, readInstallationRecord } from './installation-record.js'
import { computeInstallationState, type InstallationProbe, type InstallationRecord } from './installation-state.js'

const { Pool } = pg
const CODORQ_SCHEMA_TABLES = ['schema_migrations', 'schema_meta', 'workspaces', 'tasks', 'sessions']

export { installationRecordPath, readInstallationRecord, type InstallationRecordRead } from './installation-record.js'

/**
 * Setup and upgrade flows call this only after their verification phase succeeds. The explicit
 * proof object keeps plan computation read-only and makes an unverified write fail closed.
 */
export function recordInstalledVersionAfterVerification(
  dataDir: string,
  version: string,
  verification: { setupVerified: true; databaseVerified: true }
): InstallationRecord {
  if (verification.setupVerified !== true || verification.databaseVerified !== true) {
    throw new Error('Installation version can only be recorded after setup and database verification.')
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('Installation version must be a valid numeric release version.')
  }
  ensurePrivateDirectory(dataDir)
  const record: InstallationRecord = { version, recordedAt: new Date().toISOString() }
  const path = installationRecordPath(dataDir)
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: PRIVATE_FILE_MODE, flag: 'wx' })
  renameSync(temporaryPath, path)
  return record
}

/**
 * Persist the installed version only after the setup flow has initialized the database and every
 * registered migration can be read back as applied. A pending migration or a failed status probe
 * leaves the installation record untouched.
 */
export async function recordInstalledVersionAfterVerifiedSetup(
  dataDir: string,
  version: string,
  engine: 'postgres' | 'sqlite',
  db: pg.Pool | Database.Database
): Promise<InstallationRecord> {
  const status = await getMigrationStatus(engine, db)
  const pending = status.filter((migration) => migration.status === 'pending')
  if (pending.length > 0) {
    throw new Error(`Installation version cannot be recorded while ${pending.length} migration(s) remain pending.`)
  }
  const current = readInstallationRecord(dataDir)
  if (current.readable && current.record?.version === version) return current.record
  return recordInstalledVersionAfterVerification(dataDir, version, {
    setupVerified: true,
    databaseVerified: true
  })
}

export function classifyPostgresProbeError(error: unknown): Pick<InstallationProbe, 'error' | 'message'> {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : ''
  if (code === '28P01' || code === '28000') {
    return {
      error: 'authentication',
      message: 'PostgreSQL rejected the configured credentials. Check CODORQ_PG_* settings; connection values are not shown.'
    }
  }
  if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND)$/.test(code)) {
    return {
      error: 'unreachable',
      message: 'PostgreSQL is unreachable. Start it or verify the CODORQ_PG_* host, port, database and network settings.'
    }
  }
  return {
    error: 'inspection_failed',
    message: 'PostgreSQL could not be inspected. Verify the configured database and permissions; connection values are not shown.'
  }
}

function poolConfig(config: PostgresConfig): pg.PoolConfig {
  return {
    connectionString: config.url,
    host: config.url ? undefined : config.host,
    port: config.url ? undefined : config.port,
    user: config.url ? undefined : config.user,
    password: config.url ? undefined : config.password,
    database: config.url ? undefined : config.database,
    options: config.schema ? `-c search_path=${config.schema}` : undefined,
    ssl: config.ssl ? { rejectUnauthorized: config.sslRejectUnauthorized !== false } : false,
    connectionTimeoutMillis: 2500,
    query_timeout: 5000
  }
}

async function inspectPostgres(config: PostgresConfig): Promise<InstallationProbe> {
  if (config.schema && !/^[a-z_][a-z0-9_]*$/i.test(config.schema)) {
    return {
      reachable: false,
      existingSchema: null,
      appliedMigrationIds: [],
      error: 'inspection_failed',
      message: 'The configured PostgreSQL schema name is invalid. Check CODORQ_PG_SCHEMA.'
    }
  }
  const pool = new Pool(poolConfig(config))
  let client: pg.PoolClient | undefined
  try {
    client = await pool.connect()
    await client.query('BEGIN READ ONLY')
    const tables = await client.query<{ tablename: string }>(
      'SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = current_schema() AND tablename = ANY($1::text[])',
      [CODORQ_SCHEMA_TABLES]
    )
    const names = new Set(tables.rows.map((row) => row.tablename))
    const existingSchema = CODORQ_SCHEMA_TABLES.some((name) => names.has(name))
    const migrationRows = names.has('schema_migrations')
      ? await client.query<{ id: string }>('SELECT id FROM schema_migrations ORDER BY applied_at, id')
      : { rows: [] as Array<{ id: string }> }
    await client.query('COMMIT')
    return {
      reachable: true,
      existingSchema,
      appliedMigrationIds: migrationRows.rows.map((row) => row.id)
    }
  } catch (error) {
    try { await client?.query('ROLLBACK') } catch { /* preserve the safe original classification */ }
    return { reachable: false, existingSchema: null, appliedMigrationIds: [], ...classifyPostgresProbeError(error) }
  } finally {
    client?.release()
    await pool.end().catch(() => undefined)
  }
}

function inspectSqlite(path: string): InstallationProbe {
  let db: Database.Database | undefined
  try {
    statSync(path)
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 2500 })
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    const names = new Set(tables.map((row) => row.name))
    const existingSchema = CODORQ_SCHEMA_TABLES.some((name) => names.has(name))
    const rows = names.has('schema_migrations')
      ? db.prepare('SELECT id FROM schema_migrations ORDER BY applied_at, id').all() as Array<{ id: string }>
      : []
    return { reachable: true, existingSchema, appliedMigrationIds: rows.map((row) => row.id) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { reachable: true, existingSchema: false, appliedMigrationIds: [] }
    }
    return {
      reachable: false,
      existingSchema: null,
      appliedMigrationIds: [],
      error: 'inspection_failed',
      message: 'The configured SQLite database could not be inspected. Check its path and read permissions.'
    }
  } finally {
    db?.close()
  }
}

function inspectDrift(repoRoot: string): {
  skills: { driftCount: number | null; summary: string[] }
  hooks: { ok: boolean | null; driftCount: number | null; summary: string[] }
} {
  const home = process.env.HOME || homedir()
  const shippedSkillsRoot = join(repoRoot, 'templates', 'skills')
  let skillState: { driftCount: number | null; summary: string[] }
  try {
    if (!existsSync(shippedSkillsRoot)) throw new Error('missing skill templates')
    const skills = scanSkillDrift(shippedSkillsRoot, {
      claude: join(home, '.claude', 'skills'),
      codex: join(home, '.codex', 'skills'),
      antigravity: join(home, '.gemini', 'antigravity', 'skills')
    })
    const changedSkills = skills.entries.filter((entry) => entry.direction !== 'in_sync')
    skillState = {
      driftCount: changedSkills.length,
      summary: changedSkills.slice(0, 20).map((entry) => `${entry.family}/${entry.skill}: ${entry.direction}`)
    }
  } catch {
    skillState = { driftCount: null, summary: ['Skill drift is unknown because shipped templates/skills could not be inspected.'] }
  }

  let hookState: { ok: boolean | null; driftCount: number | null; summary: string[] }
  try {
    if (!existsSync(join(repoRoot, 'scripts', 'hooks'))) throw new Error('missing hook sources')
    const hooks = doctorHooks(repoRoot)
    const changedHooks = hooks.agents.filter((agent) => !agent.scriptsOk || !agent.hooksOk)
    hookState = {
      ok: hooks.ok,
      driftCount: changedHooks.length,
      summary: changedHooks.map((agent) => `${agent.agent}: ${agent.notes.join(' ') || 'hook configuration or scripts differ'}`)
    }
  } catch {
    hookState = { ok: null, driftCount: null, summary: ['Hook drift is unknown because shipped scripts/hooks could not be inspected.'] }
  }
  return {
    skills: skillState,
    hooks: hookState
  }
}

export async function getInstallationState(options?: { repoRoot?: string }): Promise<ReturnType<typeof computeInstallationState>> {
  // `loadConfig()` hardens/creates CODORQ_DIR as a startup side effect. This command is explicitly
  // read-only, so it reconstructs only the connection fields it needs from the same environment.
  const dataDir = process.env.CODORQ_DIR || join(homedir(), '.codorq')
  const dbPath = join(dataDir, 'memory.db')
  const requestedEngine = (process.env.CODORQ_DB_ENGINE || '').trim().toLowerCase()
  const dbEngine = requestedEngine || ((process.env.NODE_ENV || '').trim().toLowerCase() === 'test' ? 'sqlite' : 'postgres')
  const postgres: PostgresConfig = {
    url: process.env.CODORQ_PG_URL,
    host: process.env.CODORQ_PG_HOST || '127.0.0.1',
    port: Number(process.env.CODORQ_PG_PORT || '5432'),
    user: process.env.CODORQ_PG_USER,
    password: process.env.CODORQ_PG_PASSWORD,
    database: process.env.CODORQ_PG_DATABASE || 'codorq',
    schema: process.env.CODORQ_PG_SCHEMA,
    ssl: !['0', 'false', 'no', 'n', 'off'].includes((process.env.CODORQ_PG_SSL || 'true').trim().toLowerCase()),
    sslRejectUnauthorized: !['0', 'false', 'no', 'n', 'off'].includes((process.env.CODORQ_PG_SSL_REJECT_UNAUTHORIZED || 'true').trim().toLowerCase())
  }
  const record = readInstallationRecord(dataDir)
  const probe = dbEngine === 'sqlite'
    ? inspectSqlite(dbPath)
    : dbEngine === 'postgres'
      ? await inspectPostgres(postgres)
      : {
          reachable: false,
          existingSchema: null,
          appliedMigrationIds: [],
          error: 'inspection_failed' as const,
          message: 'CODORQ_DB_ENGINE must be either postgres or sqlite.'
        }
  const repoRoot = options?.repoRoot ?? process.cwd()
  const drift = inspectDrift(repoRoot)
  let releaseHistory = ''
  for (const historyPath of [
    join(repoRoot, 'docs', 'release', 'RELEASE_HISTORY.md'),
    join(repoRoot, 'RELEASE_HISTORY.md')
  ]) {
    if (!existsSync(historyPath)) continue
    try {
      releaseHistory = readFileSync(historyPath, 'utf8')
      break
    } catch {
      // Try the other supported layout before reporting history as unavailable.
    }
  }
  return computeInstallationState({
    targetVersion: CODORQ_VERSION,
    record: record.record,
    recordReadable: record.readable,
    probe,
    migrationRegistry: MIGRATIONS.map(({ id, description }) => ({ id, description })),
    releaseHistory,
    skills: drift.skills,
    hooks: drift.hooks
  })
}
