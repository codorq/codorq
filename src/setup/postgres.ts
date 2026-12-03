import pg from 'pg'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, mkdir, rename } from 'node:fs/promises'
import { dirname, join, parse, resolve, sep } from 'node:path'
import { userInfo } from 'node:os'
import type { PostgresConfig } from '../config.js'
import { PostgresAdapter } from '../db/adapters/postgres.js'
import { getMigrationStatus, MIGRATIONS } from '../db/migrations.js'
import { installationRecordPath, readInstallationRecord } from '../core/installation-record.js'
import { recordInstalledVersionAfterVerifiedSetup } from '../core/installation-state-runtime.js'

const MARKER = 'codorq_setup_attempt_v1'
const SCHEMA_OBJECTS = `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1
  UNION ALL SELECT 'routine:' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1
  UNION ALL SELECT 'type:' || t.typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=$1 AND t.typrelid=0 AND t.typelem=0`
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/i
interface Journal { format: 1; target: string; nonce: string }
export type TargetMode = 'fresh' | 'resume' | 'existing'
export class SetupRefusal extends Error {
  constructor() { super('Setup could not establish safe ownership. Check private configuration and retry; existing state was preserved.') }
}
function refuse(): never { throw new SetupRefusal() }
function bool(raw: string | undefined, fallback: boolean) {
  if (raw === undefined) return fallback
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  return refuse()
}
/** Read only; deliberately does not call loadConfig or migrate/harden private state. */
export function setupPostgresConfig(env: NodeJS.ProcessEnv): PostgresConfig {
  let host = env.CODORQ_PG_HOST || '127.0.0.1'
  let port = Number(env.CODORQ_PG_PORT || '5432')
  let user = env.CODORQ_PG_USER || userInfo().username
  let password = env.CODORQ_PG_PASSWORD
  let database = env.CODORQ_PG_DATABASE || 'codorq'
  if (env.CODORQ_PG_URL) {
    const url = new URL(env.CODORQ_PG_URL)
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash) refuse()
    host = url.hostname; port = Number(url.port || '5432')
    user = decodeURIComponent(url.username) || user
    password = decodeURIComponent(url.password)
    database = decodeURIComponent(url.pathname.slice(1))
  }
  const schema = env.CODORQ_PG_SCHEMA || 'public'
  const ftsConfig = env.CODORQ_PG_FTS_CONFIG || 'simple'
  if (!host || !IDENTIFIER.test(database) || !IDENTIFIER.test(schema) || !IDENTIFIER.test(ftsConfig) ||
    !Number.isInteger(port) || port < 1 || port > 65535) refuse()
  return { host, port, user, password, database, schema, ftsConfig,
    ssl: bool(env.CODORQ_PG_SSL, true), sslRejectUnauthorized: bool(env.CODORQ_PG_SSL_REJECT_UNAUTHORIZED, true) }
}
function connection(config: PostgresConfig, database: string): pg.ClientConfig {
  return { host: config.host, port: config.port, user: config.user, password: config.password, database,
    ssl: config.ssl ? { rejectUnauthorized: config.sslRejectUnauthorized !== false } : false,
    connectionTimeoutMillis: 3000, query_timeout: 15_000, statement_timeout: 12_000,
    options: `-c search_path=${config.schema}` }
}
/** Every existing component is inspected. A missing suffix is allowed, a symlink never is. */
async function safePath(path: string): Promise<boolean> {
  const absolute = resolve(path)
  const { root } = parse(absolute)
  let current = root
  let missing = false
  for (const part of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part)
    try {
      const stat = await lstat(current)
      if (missing || stat.isSymbolicLink()) refuse()
      if (current !== absolute && !stat.isDirectory()) refuse()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing = true
      else throw error
    }
  }
  return !missing
}
async function privateDirectory(path: string, create: boolean) {
  const exists = await safePath(path)
  if (!exists && create) {
    // Only this one leaf may be created; do not recursively mutate ancestors.
    if (!await safePath(dirname(path))) refuse()
    await mkdir(path, { mode: 0o700 })
  }
  if (exists || create) {
    const stat = await lstat(path)
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) refuse()
  }
}
async function readPrivate(path: string): Promise<string | null> {
  if (!await safePath(path)) return null
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 2048 || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())) refuse()
    const bytes = Buffer.alloc(2049)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead > 2048) refuse()
    return bytes.subarray(0, bytesRead).toString('utf8')
  } finally { await handle.close() }
}
export async function readSetupJournal(path: string, target: string): Promise<Journal | null> {
  const raw = await readPrivate(path)
  if (raw === null) return null
  let value: Journal
  try { value = JSON.parse(raw) as Journal } catch { return refuse() }
  if (!value || Object.keys(value).sort().join(',') !== 'format,nonce,target' || value.format !== 1 ||
    value.target !== target || typeof value.nonce !== 'string' || !/^[0-9a-f-]{36}$/.test(value.nonce)) refuse()
  return value
}
async function createJournal(path: string, journal: Journal) {
  // Exclusive claim, then atomic content publication. Empty/incomplete claims fail closed after interruption.
  const claim = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  await claim.close()
  const temporary = `${path}.${journal.nonce}.tmp`
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { await handle.writeFile(`${JSON.stringify(journal)}\n`); await handle.sync() } finally { await handle.close() }
  await rename(temporary, path)
}
function quote(identifier: string) { if (!IDENTIFIER.test(identifier)) refuse(); return `"${identifier}"` }

/** One maintenance connection owns the same target lock through creation, init and final record. */
export async function openSetupTarget(config: PostgresConfig, dataDir: string, locked: boolean) {
  const maintenance = new pg.Client(connection(config, config.database === 'postgres' ? 'template1' : 'postgres'))
  let lost = false
  maintenance.on('error', () => { lost = true })
  let adapter: PostgresAdapter | null = null
  let held = false
  let target = ''
  let journalPath = ''
  let journal: Journal | null = null
  let mode: TargetMode = 'fresh'
  async function live() { if (lost) refuse(); await maintenance.query('SELECT 1'); if (lost) refuse() }
  async function record() {
    await privateDirectory(dataDir, false)
    const path = installationRecordPath(dataDir)
    const raw = await readPrivate(path)
    const result = readInstallationRecord(dataDir)
    if (!result.readable || (raw !== null && !result.record)) refuse()
    return result.record
  }
  async function databaseExists() {
    await live()
    const result = await maintenance.query<{ exists: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS exists', [config.database])
    return result.rows[0]?.exists === true
  }
  async function inspectSchema(): Promise<{ tables: string[]; marker: Journal | null }> {
    const client = new pg.Client(connection(config, config.database))
    client.on('error', () => { lost = true })
    try {
      await client.connect()
      await client.query('BEGIN READ ONLY')
      const schema = await client.query<{ usable: boolean }>("SELECT has_schema_privilege($1, 'USAGE') AND has_schema_privilege($1, 'CREATE') AS usable", [config.schema])
      if (!schema.rows[0]?.usable) refuse()
      const result = await client.query<{ name: string }>(
        SCHEMA_OBJECTS, [config.schema])
      let marker: Journal | null = null
      if (result.rows.some(row => row.name === MARKER)) {
        const rows = await client.query<Journal>(`SELECT format, target, nonce FROM ${quote(config.schema!)}.${MARKER} LIMIT 2`)
        if (rows.rows.length !== 1) refuse()
        marker = rows.rows[0]
        if (marker.format !== 1 || marker.target !== target || typeof marker.nonce !== 'string') refuse()
      }
      await client.query('COMMIT')
      return { tables: result.rows.map(row => row.name), marker }
    } finally { await client.end() }
  }
  async function inspect(): Promise<TargetMode> {
    await live()
    const current = await record()
    journal = await readSetupJournal(journalPath, target)
    if (current) return 'existing'
    if (!await databaseExists()) {
      if (journal || config.schema !== 'public') refuse()
      const canCreate = await maintenance.query<{ allowed: boolean }>('SELECT rolcreatedb OR rolsuper AS allowed FROM pg_roles WHERE rolname = current_user')
      if (!canCreate.rows[0]?.allowed) refuse()
      return 'fresh'
    }
    const schema = await inspectSchema()
    if (schema.marker) {
      if (!journal || journal.nonce !== schema.marker.nonce) refuse()
      return 'resume'
    }
    if (journal) refuse() // An interrupted unmarked creation is never adopted.
    return schema.tables.length ? 'existing' : 'fresh'
  }
  try {
    await maintenance.connect()
    // Physical server and current_database are read back; no user/password/URL in identity.
    const identity = await maintenance.query<{ host: string; port: number; maintenance: string }>(
      "SELECT COALESCE(inet_server_addr()::text, 'local') AS host, COALESCE(inet_server_port(), 5432) AS port, current_database() AS maintenance")
    const actual = identity.rows[0]
    if (!actual) refuse()
    target = createHash('sha256').update(JSON.stringify([actual.host, actual.port, config.database, config.schema])).digest('hex')
    journalPath = join(dataDir, `setup-attempt-${target}.json`)
    if (locked) {
      // Database-scoped key serializes even attempts with differing schema/nonce/config aliases.
      const key = createHash('sha256').update(`codorq-setup:${config.database}`).digest().readBigInt64BE()
      const lock = await maintenance.query<{ held: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS held', [key.toString()])
      if (!lock.rows[0]?.held) refuse()
      held = true
    }
    mode = await inspect()
    return {
      mode,
      installedVersion: (await record())?.version ?? null,
      async recheck() {
        if (!held) refuse()
        const next = await inspect()
        if (next === 'existing' || (mode === 'resume' && next !== 'resume')) refuse()
        mode = next
        return next
      },
      async create() {
        await this.recheck()
        if (mode === 'resume') { await live(); return }
        await privateDirectory(dataDir, true)
        journal = { format: 1, target, nonce: randomUUID() }
        await createJournal(journalPath, journal)
        await live()
        if (!await databaseExists()) await maintenance.query(`CREATE DATABASE ${quote(config.database)}`)
        if (!await databaseExists()) refuse()
        // This marker is the sole new table. No IF NOT EXISTS/adoption of foreign state.
        const client = new pg.Client(connection(config, config.database))
        client.on('error', () => { lost = true })
        try {
          await client.connect()
          await client.query('BEGIN')
          const tables = await client.query(SCHEMA_OBJECTS, [config.schema])
          if (tables.rowCount) refuse()
          await client.query(`CREATE TABLE ${quote(config.schema!)}.${MARKER} (format integer NOT NULL CHECK (format=1), target text NOT NULL, nonce text PRIMARY KEY)`)
          await client.query(`INSERT INTO ${quote(config.schema!)}.${MARKER} (format,target,nonce) VALUES (1,$1,$2)`, [target, journal.nonce])
          await client.query('COMMIT')
        } finally { await client.end() }
        mode = 'resume'
        await this.recheck()
      },
      async initialize() {
        await this.recheck()
        adapter = new PostgresAdapter(config)
        adapter.requirePostgres().on('error', () => { lost = true })
        await adapter.init()
        const tables = await adapter.requirePostgres().query<{ name: string }>(
          'SELECT tablename AS name FROM pg_tables WHERE schemaname=$1 AND tablename=ANY($2::text[])',
          [config.schema, ['schema_migrations', 'schema_meta', 'workspaces', 'tasks', 'sessions']])
        if (tables.rows.length !== 5) refuse()
        await this.recheck()
      },
      async verifyMigrations() {
        await this.recheck()
        if (!adapter) refuse()
        const status = await getMigrationStatus('postgres', adapter.requirePostgres())
        if (status.length !== MIGRATIONS.length || !status.every(row => row.status === 'applied')) refuse()
        const result = await adapter.requirePostgres().query('SELECT 1 FROM schema_meta LIMIT 1')
        if (!result.rowCount) refuse()
      },
      async verifyCompleted(version: string) {
        if (!held || !journal || mode !== 'existing') refuse()
        await live()
        const before = await record()
        if (before?.version !== version || !await databaseExists()) refuse()
        const schema = await inspectSchema()
        if (!schema.marker || schema.marker.nonce !== journal.nonce ||
          !['schema_migrations', 'schema_meta', 'workspaces', 'tasks', 'sessions'].every(name => schema.tables.includes(name))) refuse()
        adapter ??= new PostgresAdapter(config)
        adapter.requirePostgres().on('error', () => { lost = true })
        const status = await getMigrationStatus('postgres', adapter.requirePostgres())
        if (status.length !== MIGRATIONS.length || status.some(row => row.status !== 'applied')) refuse()
        await live()
        const after = await record()
        if (JSON.stringify(before) !== JSON.stringify(after)) refuse()
      },
      async finish(version: string) {
        await this.verifyMigrations()
        await privateDirectory(dataDir, false)
        if (await record()) refuse()
        await live()
        await recordInstalledVersionAfterVerifiedSetup(dataDir, version, 'postgres', adapter!.requirePostgres())
        await live()
        const actualRecord = await record()
        if (actualRecord?.version !== version) refuse()
      },
      async close() { try { await adapter?.close() } finally { await maintenance.end() } }
    }
  } catch {
    await maintenance.end().catch(() => {})
    throw new SetupRefusal()
  }
}
