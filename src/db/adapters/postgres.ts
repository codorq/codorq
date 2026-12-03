import pg from 'pg'
import { assertOutsidePostgresTransaction, postgresConnectionForContext } from '../postgres-transaction-context.js'
const { Pool } = pg
import { buildPostgresSchemaSql } from '../postgres_schema.js'
import type { PostgresConfig } from '../../config.js'
import { RUNTIME_COLUMN_DEFS } from '../runtime_columns.js'
import { seedCapabilityMatrixAsync, backfillCapabilityMatrixAsync } from '../capability.js'
import { applyPendingMigrations } from '../migrations.js'
import { allowedSensitivities } from '../../memory/sensitivity.js'
import {
  EngineMismatchError,
  type DbEngine,
  type MemoryDocSearchFilters,
  type MemoryDocSearchParams,
  type MemoryDocSearchRow,
  type PostgresConnectionInfo,
  type PostgresHandle,
  type SqliteHandle,
  type StorageAdapter
} from '../adapter.js'

export class PostgresAdapter implements StorageAdapter {
  readonly engine: DbEngine = 'postgres'
  private readonly pool: pg.Pool
  private readonly ftsConfig: string
  private readonly connectionInfo: PostgresConnectionInfo
  private readonly sslMode: PostgresSslMode

  constructor(config: PostgresConfig) {
    if (config.schema && !/^[a-z_][a-z0-9_]*$/i.test(config.schema)) {
      throw new Error(`Invalid Postgres schema name: ${config.schema}`)
    }
    const ssl = config.ssl
      ? { rejectUnauthorized: config.sslRejectUnauthorized !== false }
      : false
    this.ftsConfig = config.ftsConfig || 'simple'
    this.connectionInfo = parsePostgresConnectionInfo(config)
    this.sslMode = config.ssl ? 'enabled' : 'disabled'
    this.pool = new Pool({
      connectionString: config.url,
      host: config.url ? undefined : config.host,
      port: config.url ? undefined : config.port,
      user: config.url ? undefined : config.user,
      password: config.url ? undefined : config.password,
      database: config.url ? undefined : config.database,
      options: config.schema ? `-c search_path=${config.schema}` : undefined,
      ssl
    })
  }

  describePostgresConnection(): PostgresConnectionInfo {
    return { ...this.connectionInfo }
  }

  // The web server builds a MemoryService, and so calls init, for every request. Re-running the
  // schema script takes AccessExclusiveLock on tasks and then agent_instances in one implicit
  // transaction, while a concurrent GET that reads agent_instances waits on tasks: Postgres
  // reports a deadlock (task d8d2d4e4). The schema is applied once per adapter; a later init
  // shares that run, and a failed run is retried by the next call.
  private initRuns = new Map<boolean, Promise<void>>()

  init(opts?: { skipMigrations?: boolean }): Promise<void> {
    const skipMigrations = opts?.skipMigrations === true
    const existing = this.initRuns.get(false) ?? this.initRuns.get(skipMigrations)
    if (existing) return existing
    const run = this.applySchema(skipMigrations).catch((error) => {
      this.initRuns.delete(skipMigrations)
      throw wrapPostgresStartupError(error, this.connectionInfo, this.sslMode)
    })
    this.initRuns.set(skipMigrations, run)
    return run
  }

  private async applySchema(skipMigrations: boolean): Promise<void> {
    // Apply base schema outside transaction (idempotent CREATE TABLE/INDEX IF NOT EXISTS)
    await this.pool.query(buildPostgresSchemaSql(this.ftsConfig))

    // Apply runtime column additions and verify atomically in a single transaction
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      for (const columnDef of RUNTIME_COLUMN_DEFS) {
        await ensureColumn(client, columnDef.table, columnDef.column, columnDef.postgresDef)
      }
      for (const columnDef of RUNTIME_COLUMN_DEFS) {
        const check = await client.query(
          'SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2 AND table_schema = current_schema() LIMIT 1',
          [columnDef.table, columnDef.column]
        )
        if (!check.rowCount || check.rowCount === 0) {
          throw new Error(`Critical: Required column ${columnDef.table}.${columnDef.column} is missing after init(). Sync may have failed silently.`)
        }
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }

    await this.pool.query('CREATE INDEX IF NOT EXISTS idx_memory_docs_sensitivity ON memory_docs(sensitivity)')
    await this.pool.query('CREATE INDEX IF NOT EXISTS idx_memory_docs_archived ON memory_docs(archived)')
    await this.pool.query('CREATE INDEX IF NOT EXISTS idx_memory_docs_memory_type ON memory_docs(memory_type)')
    await this.pool.query('CREATE INDEX IF NOT EXISTS idx_memory_docs_topic ON memory_docs(topic)')
    await this.pool.query('CREATE INDEX IF NOT EXISTS idx_sessions_agent_id ON sessions(agent_id)')
    await this.pool.query('CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions(workspace_id)')
    await this.pool.query('CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status)')
    await this.pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_review_findings_dedup_key ON review_findings(workspace_id, dedup_key) WHERE dedup_key IS NOT NULL')
    await seedCapabilityMatrixAsync(this.pool)
    await backfillCapabilityMatrixAsync(this.pool)
    if (!skipMigrations) {
      await applyPendingMigrations('postgres', this.pool)
      await upsertSchemaMeta(this.pool)
    }
  }

  async close(): Promise<void> {
    assertOutsidePostgresTransaction()
    await this.pool.end()
  }

  requireSqlite(): SqliteHandle {
    throw new EngineMismatchError('sqlite', this.engine)
  }

  requirePostgres(): PostgresHandle {
    return postgresConnectionForContext(this.pool)
  }
async searchMemoryDocsFullText(
  params: MemoryDocSearchParams
): Promise<MemoryDocSearchRow[]> {
  const terms = params.terms.filter((term) => term.length > 0)
  const limit = params.limit ?? 100

  const selectCols = `
    d.path as path,
    d.scope as scope,
    d.agent_family as "agentFamily",
    d.project_path as "projectPath",
    to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
    d.content as content,
    d.sensitivity as sensitivity,
    d.importance as importance,
    d.archived as archived,
    d.access_count as "accessCount",
    d.key as key,
    d.supersedes_id as "supersedesId",
    d.memory_type as "memoryType",
    d.topic as topic,
    d.source_type as "sourceType",
    d.source_id as "sourceId",
    d.source_path as "sourcePath",
    d.source_line as "sourceLine",
    d.confidence as confidence,
    d.dream_run_id as "distillRunId",
    d.evidence_refs_json as "evidenceRefsJson",
    d.generation as generation
  `

  if (terms.length === 0) {
    const { whereClause, params: filterParams } = buildPostgresMemoryDocFilters(params.filters, 'd', 1)
    const where = whereClause ? `WHERE ${whereClause.slice(4)}` : ''
    const result = await this.pool.query(
      `
      SELECT
        ${selectCols},
        0.0 as rank
      FROM memory_docs d
      ${where}
      ORDER BY d.updated_at DESC
      LIMIT ${limit}
      `,
      filterParams
    )
    return result.rows
  }

  const ftsConfigParamIndex = 1
  const termStart = 2
  const termParamIndexes = terms.map((_, idx) => termStart + idx)
    const nextParamIndex = termStart + terms.length
    const { whereClause, params: filterParams, nextParamIndex: afterFilters } =
      buildPostgresMemoryDocFilters(params.filters, 'd', nextParamIndex)
    const matchClauses = termParamIndexes
      .map(
        (idx) =>
          `d.content_search_vector @@ plainto_tsquery($${ftsConfigParamIndex}, $${idx})`
      )
      .join(' OR ')
    const rankExpr = termParamIndexes
      .map(
        (idx) =>
          `ts_rank_cd(d.content_search_vector, plainto_tsquery($${ftsConfigParamIndex}, $${idx}))`
      )
      .join(' + ')

    try {
      const sql = `
        SELECT
          ${selectCols},
          -(${rankExpr}) as rank
        FROM memory_docs d
        WHERE (${matchClauses})
        ${whereClause}
        ORDER BY rank ASC, d.updated_at DESC
        LIMIT $${afterFilters}
      `
      const values: Array<string | number> = [this.ftsConfig, ...terms, ...filterParams, limit]
      const result = await this.pool.query(sql, values)
      return result.rows as MemoryDocSearchRow[]
    } catch {
      return this.runIlikeFallback(terms, params.filters, limit, selectCols)
    }
  }

  private async runIlikeFallback(
    terms: string[],
    filters: MemoryDocSearchFilters,
    limit: number,
    selectCols: string
  ): Promise<MemoryDocSearchRow[]> {
    const termStart = 1
    const termParamIndexes = terms.map((_, idx) => termStart + idx)
    const nextParamIndex = termStart + terms.length
    const { whereClause, params: filterParams, nextParamIndex: afterFilters } =
      buildPostgresMemoryDocFilters(filters, 'd', nextParamIndex)
    const likeClause = termParamIndexes
      .map((idx) => `d.content ILIKE $${idx}`)
      .join(' OR ')
    const sql = `
      SELECT
        ${selectCols},
        0.0 as rank
      FROM memory_docs d
      WHERE (${likeClause})
      ${whereClause}
      ORDER BY d.updated_at DESC
      LIMIT $${afterFilters}
    `
    const values: Array<string | number> = [
      ...terms.map((term) => `%${term}%`),
      ...filterParams,
      limit
    ]
    const result = await this.pool.query(sql, values)
    return result.rows as MemoryDocSearchRow[]
  }
}

function buildPostgresMemoryDocFilters(
  filters: MemoryDocSearchFilters,
  tableAlias: string,
  startIndex: number
): {
  whereClause: string
  params: Array<string | number>
  nextParamIndex: number
} {
  const clauses: string[] = []
  const params: Array<string | number> = []
  let idx = startIndex

  if (filters.paths) {
    clauses.push(filters.paths.length ? `${tableAlias}.path IN (${filters.paths.map(() => `$${idx++}`).join(',')})` : 'FALSE')
    params.push(...filters.paths)
  }
  if (filters.scope) {
    clauses.push(`${tableAlias}.scope = $${idx++}`)
    params.push(filters.scope)
  }
  if (filters.agentFamily) {
    clauses.push(`${tableAlias}.agent_family = $${idx++}`)
    params.push(filters.agentFamily)
  }
  if (filters.memoryType) {    clauses.push(`${tableAlias}.memory_type = $${idx++}`)
    params.push(filters.memoryType)
  }
  if (filters.topic) {
    clauses.push(`LOWER(${tableAlias}.topic) LIKE $${idx++}`)
    params.push(`%${filters.topic.toLowerCase()}%`)
  }
  if (filters.projectPath) {
    clauses.push(
      `(${tableAlias}.scope IN ('global', 'family') OR ${tableAlias}.project_path = $${idx} OR ${tableAlias}.project_path LIKE $${idx + 1} OR ${tableAlias}.project_path LIKE $${idx + 2} OR (${tableAlias}.project_path IS NULL AND (${tableAlias}.content LIKE $${idx + 3} OR ${tableAlias}.content LIKE $${idx + 4})))`
    )
    params.push(
      filters.projectPath,
      projectPathChildPrefix(filters.projectPath, '/'),
      projectPathChildPrefix(filters.projectPath, '\\'),
      '%project=%',
      '%projectPath=%'
    )
    idx += 5
  }
  if (filters.days && filters.days > 0) {
    clauses.push(
      `${tableAlias}.updated_at > NOW() - ($${idx++} || ' days')::interval`
    )
    params.push(filters.days)
  }
  if (!filters.includeArchived) {
    clauses.push(`${tableAlias}.archived = 0`)
  }
  if (filters.sensitivity) {
    const allowed = allowedSensitivities(filters.sensitivity)
    const placeholders = allowed.map(() => `$${idx++}`).join(', ')
    clauses.push(`${tableAlias}.sensitivity IN (${placeholders})`)
    params.push(...allowed)
  }
  if (filters.excludeDistill) {
    clauses.push(`${tableAlias}.dream_run_id IS NULL`)
  }

  const whereClause = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''
  return { whereClause, params, nextParamIndex: idx }
}

function projectPathChildPrefix(projectPath: string, separator: '/' | '\\'): string {
  return `${projectPath.replace(/[\\/]+$/, '')}${separator}%`
}

type PostgresSslMode = 'enabled' | 'disabled'

// The upstream error text is never copied: it is not ours to vouch for and could carry a URI.
const POSTGRES_CONNECTION_ERROR_EXPLANATIONS = new Map([
  ['ECONNREFUSED', 'the connection was refused; check that Postgres is running and listening on this port'],
  ['ENOTFOUND', 'the host name could not be resolved'],
  ['EHOSTUNREACH', 'the host is unreachable'],
  ['ENETUNREACH', 'the network is unreachable'],
  ['ETIMEDOUT', 'the connection timed out'],
  ['ECONNRESET', 'the server reset the connection']
])

// pg emits this as a plain Error with no code when the server answers the SSLRequest with 'N'.
const POSTGRES_SSL_UNSUPPORTED_MESSAGE = 'The server does not support SSL connections'

// Wrapped errors carry no cause, so a printed error cannot leak the original pg stack.
function wrapPostgresStartupError(
  err: unknown,
  connectionInfo: PostgresConnectionInfo,
  sslMode: PostgresSslMode
): unknown {
  const target = `${connectionInfo.host ?? 'unknown host'}:${connectionInfo.port ?? 'unknown port'}`
  const endpoint = `${target} (database "${connectionInfo.database ?? 'unknown'}", ssl=${sslMode})`

  if (err instanceof Error && err.message === POSTGRES_SSL_UNSUPPORTED_MESSAGE) {
    return new Error(
      `Postgres at ${endpoint} does not support SSL connections. ` +
        'Codorq enables TLS by default (CODORQ_PG_SSL=true) for managed or hosted Postgres. ' +
        'For a trusted self-managed local server without TLS, set CODORQ_PG_SSL=false - see docs/user/CONFIGURATION.md.'
    )
  }

  const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined
  const explanation = typeof code === 'string' ? POSTGRES_CONNECTION_ERROR_EXPLANATIONS.get(code) : undefined
  if (!explanation) return err

  const wrapped = new Error(
    `Cannot reach Postgres at ${endpoint}: ${explanation} (${code}). ` +
      'Configure the connection via CODORQ_PG_URL or CODORQ_PG_HOST/CODORQ_PG_PORT/CODORQ_PG_USER/CODORQ_PG_PASSWORD/CODORQ_PG_DATABASE - see docs/user/CONFIGURATION.md. ' +
      'Codorq does not read codorq.env.local or any other .env file automatically; export these variables in your shell or source your own file first.'
  )
  Object.assign(wrapped, { code })
  return wrapped
}

function parsePostgresConnectionInfo(config: PostgresConfig): PostgresConnectionInfo {
  if (config.url) {
    try {
      const url = new URL(config.url)
      const port = url.port ? Number(url.port) : null
      const database = url.pathname && url.pathname.length > 1 ? url.pathname.slice(1) : null
      return {
        host: url.hostname || null,
        port: port && Number.isFinite(port) ? port : null,
        database,
        user: url.username || null
      }
    } catch {
      return { host: null, port: null, database: null, user: null }
    }
  }
  return {
    host: config.host || null,
    port: typeof config.port === 'number' ? config.port : null,
    database: config.database || null,
    user: config.user || null
  }
}

async function ensureColumn(
  conn: pg.Pool | pg.PoolClient,
  table: string,
  column: string,
  definition: string
): Promise<void> {
  const result = await conn.query(
    'SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2 AND table_schema = current_schema() LIMIT 1',
    [table, column]
  )
  if (result.rowCount && result.rowCount > 0) return
  await conn.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

async function upsertSchemaMeta(pool: pg.Pool): Promise<void> {
  const version = process.env.npm_package_version ?? 'unknown'
  await pool.query(
    `INSERT INTO schema_meta (key, value, updated_at)
     VALUES ($1, $2, now()), ($3, $4, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    ['codorq_version', version, 'last_init_at', new Date().toISOString()]
  )
}
