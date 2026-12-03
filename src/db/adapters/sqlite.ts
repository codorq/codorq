import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { SCHEMA_SQL } from '../schema.js'
import { RUNTIME_COLUMN_DEFS } from '../runtime_columns.js'
import { seedCapabilityMatrix, backfillCapabilityMatrix } from '../capability.js'
import { applyPendingMigrations } from '../migrations.js'
import { allowedSensitivities } from '../../memory/sensitivity.js'
import {
  EngineMismatchError,
  type DbEngine,
  type MemoryDocSearchFilters,
  type MemoryDocSearchParams,
  type MemoryDocSearchRow,
  type PostgresHandle,
  type SqliteHandle,
  type StorageAdapter
} from '../adapter.js'
import { ensurePrivateFile, PRIVATE_DIRECTORY_MODE } from '../../runtime/file-permissions.js'

export class SqliteAdapter implements StorageAdapter {
  readonly engine: DbEngine = 'sqlite'
  private readonly db: Database.Database
  private readonly dbPath: string | undefined

  constructor(dbPath: string) {
    this.dbPath = dbPath || undefined
    if (this.dbPath) {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    }
    this.db = new Database(dbPath, { timeout: 10000 })
    this.hardenSqliteFiles()
    this.db.pragma('busy_timeout = 10000')
    this.db.pragma('journal_mode = WAL')
    this.hardenSqliteFiles()
    this.db.pragma('foreign_keys = ON')
  }

  async init(opts?: { skipMigrations?: boolean }): Promise<void> {
    this.db.exec(SCHEMA_SQL)
    for (const columnDef of RUNTIME_COLUMN_DEFS) {
      ensureColumn(this.db, columnDef.table, columnDef.column, columnDef.sqliteDef)
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memory_docs_sensitivity ON memory_docs(sensitivity);
      CREATE INDEX IF NOT EXISTS idx_memory_docs_archived ON memory_docs(archived);
      CREATE INDEX IF NOT EXISTS idx_memory_docs_memory_type ON memory_docs(memory_type);
      CREATE INDEX IF NOT EXISTS idx_memory_docs_topic ON memory_docs(topic);
      CREATE INDEX IF NOT EXISTS idx_sessions_agent_id ON sessions(agent_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_review_findings_dedup_key ON review_findings(workspace_id, dedup_key) WHERE dedup_key IS NOT NULL;
    `)
    seedCapabilityMatrix(this.db)
    backfillCapabilityMatrix(this.db)
    if (!opts?.skipMigrations) {
      await applyPendingMigrations('sqlite', this.db)
      const version = process.env.npm_package_version ?? 'unknown'
      this.db
        .prepare(
          `INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES
           ('codorq_version', ?, ?),
           ('last_init_at', ?, ?)`
        )
        .run(version, new Date().toISOString(), new Date().toISOString(), new Date().toISOString())
    }
    this.hardenSqliteFiles()
  }

  async close(): Promise<void> {
    this.db.close()
  }

  requireSqlite(): SqliteHandle {
    return this.db
  }

  requirePostgres(): PostgresHandle {
    throw new EngineMismatchError('postgres', this.engine)
  }

  private hardenSqliteFiles(): void {
    if (!this.dbPath) return
    ensurePrivateFile(this.dbPath)
    ensurePrivateFile(`${this.dbPath}-wal`)
    ensurePrivateFile(`${this.dbPath}-shm`)
    ensurePrivateFile(`${this.dbPath}-journal`)
  }

  async searchMemoryDocsFullText(
    params: MemoryDocSearchParams
  ): Promise<MemoryDocSearchRow[]> {
    const terms = params.terms.filter((term) => term.length > 0)
    const limit = params.limit ?? 100
    const { whereClause, params: filterParams } = buildSqliteMemoryDocFilters(
      params.filters,
      'd'
    )
    const selectCols = `
      d.path as path,
      d.scope as scope,
      d.agent_family as agentFamily,
      d.project_path as projectPath,
      d.updated_at as updatedAt,
      d.content as content,
      d.sensitivity as sensitivity,
      d.importance as importance,
      d.archived as archived,
      d.access_count as accessCount,
      d.key as key,
      d.supersedes_id as supersedesId,
      d.memory_type as memoryType,
      d.topic as topic,
      d.source_type as sourceType,
      d.source_id as sourceId,
      d.source_path as sourcePath,
      d.source_line as sourceLine,
      d.confidence as confidence,
      d.dream_run_id as distillRunId,
      d.evidence_refs_json as evidenceRefsJson,
      d.generation as generation
    `

    if (terms.length === 0) {
      const where = whereClause ? `WHERE ${whereClause.replace(/^AND /, '')}` : ''
      return this.db
        .prepare(
          `
          SELECT
            ${selectCols},
            0.0 as rank
          FROM memory_docs d
          ${where}
          ORDER BY d.updated_at DESC
          LIMIT ${limit}
          `
        )
        .all(...filterParams) as MemoryDocSearchRow[]
    }

    const ftsQuery = terms.map(escapeFtsTerm).join(' OR ')
    try {
      const rows = this.db
        .prepare(
          `
          SELECT
            ${selectCols},
            bm25(memory_docs_fts) as rank
          FROM memory_docs_fts
          JOIN memory_docs d ON d.id = memory_docs_fts.rowid
          WHERE memory_docs_fts MATCH ?
          ${whereClause}
          ORDER BY rank ASC, d.updated_at DESC
          LIMIT ${limit}
          `
        )
        .all(ftsQuery, ...filterParams) as MemoryDocSearchRow[]
      return rows
    } catch {
      const likeWhere = terms.map(() => 'LOWER(d.content) LIKE ?').join(' OR ')
      const likeParams = terms.map((term) => `%${term.toLowerCase()}%`)
      return this.db
        .prepare(
          `
          SELECT
            ${selectCols},
            0.0 as rank
          FROM memory_docs d
          WHERE (${likeWhere})
          ${whereClause}
          ORDER BY d.updated_at DESC
          LIMIT ${limit}
          `
        )
        .all(...likeParams, ...filterParams) as MemoryDocSearchRow[]
    }
  }
}

function buildSqliteMemoryDocFilters(
  filters: MemoryDocSearchFilters,
  tableAlias: string
): { whereClause: string; params: Array<string | number> } {
  const clauses: string[] = []
  const params: Array<string | number> = []

  if (filters.paths) {
    clauses.push(filters.paths.length ? `${tableAlias}.path IN (${filters.paths.map(() => '?').join(',')})` : '0 = 1')
    params.push(...filters.paths)
  }
  if (filters.scope) {
    clauses.push(`${tableAlias}.scope = ?`)
    params.push(filters.scope)
  }
  if (filters.agentFamily) {
    clauses.push(`${tableAlias}.agent_family = ?`)
    params.push(filters.agentFamily)
  }
  if (filters.memoryType) {
    clauses.push(`${tableAlias}.memory_type = ?`)
    params.push(filters.memoryType)
  }
  if (filters.topic) {
    clauses.push(`LOWER(${tableAlias}.topic) LIKE ?`)
    params.push(`%${filters.topic.toLowerCase()}%`)
  }
  if (filters.projectPath) {
    clauses.push(
      `(${tableAlias}.scope IN ('global', 'family') OR ${tableAlias}.project_path = ? OR ${tableAlias}.project_path LIKE ? OR ${tableAlias}.project_path LIKE ? OR (${tableAlias}.project_path IS NULL AND (${tableAlias}.content LIKE ? OR ${tableAlias}.content LIKE ?)))`
    )
    params.push(
      filters.projectPath,
      projectPathChildPrefix(filters.projectPath, '/'),
      projectPathChildPrefix(filters.projectPath, '\\'),
      '%project=%',
      '%projectPath=%'
    )
  }
  if (filters.days && filters.days > 0) {
    clauses.push(
      `${tableAlias}.updated_at > datetime('now', '-' || ? || ' days')`
    )
    params.push(filters.days)
  }
  if (!filters.includeArchived) {
    clauses.push(`${tableAlias}.archived = 0`)
  }
  if (filters.sensitivity) {
    const allowed = allowedSensitivities(filters.sensitivity)
    const placeholders = allowed.map(() => '?').join(', ')
    clauses.push(`${tableAlias}.sensitivity IN (${placeholders})`)
    params.push(...allowed)
  }
  if (filters.excludeDistill) {
    clauses.push(`${tableAlias}.dream_run_id IS NULL`)
  }

  const whereClause = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''
  return { whereClause, params }
}

function projectPathChildPrefix(projectPath: string, separator: '/' | '\\'): string {
  return `${projectPath.replace(/[\\/]+$/, '')}${separator}%`
}

function escapeFtsTerm(term: string): string {
  const escaped = term.replace(/"/g, '""')
  return `"${escaped}"`
}

function ensureColumn(
  db: Database.Database,
  table: string,
  column: string,
  definition: string
): void {
  const columns = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>
  if (columns.some((entry) => entry.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}
