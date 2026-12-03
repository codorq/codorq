import Database from 'better-sqlite3'
import type pg from 'pg'
import { existsSync } from 'node:fs'
import { PostgresAdapter } from './adapters/postgres.js'
import type { PostgresConfig } from '../config.js'

interface MigrationTableSpec {
  name: string
  sequence?: string
}

interface TableCount {
  table: string
  sourceRows: number
  insertedRows: number
}

export interface SqliteToPostgresMigrationOptions {
  sqlitePath: string
  postgres: PostgresConfig
  forceReset?: boolean
  dryRun?: boolean
  batchSize?: number
}

export interface SqliteToPostgresMigrationResult {
  ok: true
  sqlitePath: string
  targetDatabase: string
  dryRun: boolean
  forceReset: boolean
  tables: TableCount[]
  resetSequences: string[]
}

const MIGRATION_TABLES: MigrationTableSpec[] = [
  { name: 'sessions' },
  { name: 'messages', sequence: 'messages_id_seq' },
  { name: 'lessons' },
  { name: 'memory_docs', sequence: 'memory_docs_id_seq' },
  { name: 'memory_doc_vectors' },
  { name: 'workspaces' },
  { name: 'workspace_paths' },
  { name: 'last_activity_digest' },
  { name: 'agent_instances' },
  { name: 'lead_transitions' },
  { name: 'task_lists' },
  { name: 'tasks' },
  { name: 'task_dependencies' },
  { name: 'task_events', sequence: 'task_events_id_seq' },
  { name: 'review_findings' },
  { name: 'qa_results' },
  { name: 'summary_task_workflows' },
  { name: 'summary_task_roster_slots' },
  { name: 'execution_plans' },
  { name: 'execution_agents' },
  { name: 'execution_runs' },
  { name: 'execution_logs', sequence: 'execution_logs_id_seq' }
]

export async function migrateSqliteToPostgres(
  options: SqliteToPostgresMigrationOptions
): Promise<SqliteToPostgresMigrationResult> {
  if (!existsSync(options.sqlitePath)) {
    throw new Error(`SQLite source DB not found: ${options.sqlitePath}`)
  }

  const sqliteDb = new Database(options.sqlitePath, { readonly: true, fileMustExist: true })
  sqliteDb.pragma('foreign_keys = ON')
  sqliteDb.pragma('busy_timeout = 10000')

  const adapter = new PostgresAdapter(options.postgres)
  await adapter.init()
  const pool = adapter.requirePostgres()
  const client = await pool.connect()

  try {
    const sourceTableNames = new Set(
      (sqliteDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>)
        .map((row) => row.name)
    )

    const sourceCounts = new Map<string, number>()
    for (const spec of MIGRATION_TABLES) {
      sourceCounts.set(
        spec.name,
        sourceTableNames.has(spec.name)
          ? readSqliteCount(sqliteDb, spec.name)
          : 0
      )
    }

    const targetCounts = await readTargetCounts(client, MIGRATION_TABLES.map((spec) => spec.name))
    const nonEmptyTargets = Array.from(targetCounts.entries()).filter(([, count]) => count > 0)

    if (nonEmptyTargets.length > 0 && !options.forceReset) {
      const details = nonEmptyTargets.map(([table, count]) => `${table}=${count}`).join(', ')
      throw new Error(
        `Target Postgres DB is not empty. Refusing migration without --force-reset. Non-empty tables: ${details}`
      )
    }

    if (!options.dryRun) {
      await client.query('BEGIN')
      if (options.forceReset) {
        await client.query(
          `TRUNCATE TABLE ${MIGRATION_TABLES.map((spec) => quoteIdent(spec.name)).join(', ')} RESTART IDENTITY CASCADE`
        )
      }
    }

    const report: TableCount[] = []

    for (const spec of MIGRATION_TABLES) {
      const sourceRows = sourceCounts.get(spec.name) || 0
      if (!sourceTableNames.has(spec.name) || sourceRows === 0) {
        report.push({ table: spec.name, sourceRows, insertedRows: 0 })
        continue
      }

      const sqliteColumns = getSqliteColumns(sqliteDb, spec.name)
      const postgresColumns = await getPostgresColumns(client, spec.name)
      const unsupportedSourceColumns = sqliteColumns.filter((column) => !postgresColumns.has(column))
      if (unsupportedSourceColumns.length > 0) {
        throw new Error(
          `Cannot migrate table ${spec.name}: target Postgres schema is missing columns ${unsupportedSourceColumns.join(', ')}`
        )
      }

      const rows = sqliteDb
        .prepare(`SELECT ${sqliteColumns.map(quoteIdent).join(', ')} FROM ${quoteIdent(spec.name)}`)
        .all() as Array<Record<string, unknown>>

      if (!options.dryRun) {
        await insertRows(client, spec.name, sqliteColumns, rows, options.batchSize || 200)
      }

      report.push({
        table: spec.name,
        sourceRows,
        insertedRows: options.dryRun ? 0 : rows.length
      })
    }

    const resetSequences = MIGRATION_TABLES
      .filter((spec) => spec.sequence)
      .map((spec) => spec.sequence as string)

    if (!options.dryRun) {
      for (const spec of MIGRATION_TABLES) {
        if (!spec.sequence) continue
        await resetSequence(client, spec.name, spec.sequence)
      }
      await client.query('COMMIT')
    }

    return {
      ok: true,
      sqlitePath: options.sqlitePath,
      targetDatabase: options.postgres.url || options.postgres.database,
      dryRun: options.dryRun === true,
      forceReset: options.forceReset === true,
      tables: report,
      resetSequences
    }
  } catch (error) {
    if (!options.dryRun) {
      try {
        await client.query('ROLLBACK')
      } catch {}
    }
    throw error
  } finally {
    client.release()
    await adapter.close()
    sqliteDb.close()
  }
}

async function readTargetCounts(
  client: pg.PoolClient,
  tables: string[]
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  for (const table of tables) {
    const result = await client.query(`SELECT COUNT(*)::int AS count FROM ${quoteIdent(table)}`)
    counts.set(table, Number(result.rows[0]?.count || 0))
  }
  return counts
}

function readSqliteCount(db: Database.Database, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdent(table)}`).get() as { count: number }
  return Number(row.count || 0)
}

function getSqliteColumns(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{ name: string }>
  return rows.map((row) => row.name)
}

async function getPostgresColumns(client: pg.PoolClient, table: string): Promise<Set<string>> {
  const result = await client.query(
    `
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position
    `,
    [table]
  )
  return new Set(result.rows.map((row) => row.column_name as string))
}

async function insertRows(
  client: pg.PoolClient,
  table: string,
  columns: string[],
  rows: Array<Record<string, unknown>>,
  batchSize: number
): Promise<void> {
  if (rows.length === 0) return
  const quotedColumns = columns.map(quoteIdent).join(', ')

  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const chunk = rows.slice(offset, offset + batchSize)
    const values: unknown[] = []
    const tuples = chunk.map((row, rowIndex) => {
      const placeholders = columns.map((column, columnIndex) => {
        values.push(row[column] ?? null)
        return `$${rowIndex * columns.length + columnIndex + 1}`
      })
      return `(${placeholders.join(', ')})`
    })

    await client.query(
      `INSERT INTO ${quoteIdent(table)} (${quotedColumns}) VALUES ${tuples.join(', ')}`,
      values
    )
  }
}

async function resetSequence(
  client: pg.PoolClient,
  table: string,
  sequence: string
): Promise<void> {
  await client.query(
    `
      SELECT setval(
        $1,
        COALESCE((SELECT MAX(id) FROM ${quoteIdent(table)}), 1),
        EXISTS(SELECT 1 FROM ${quoteIdent(table)})
      )
    `,
    [sequence]
  )
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}
