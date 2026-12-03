import type Database from 'better-sqlite3'
import type pg from 'pg'
import type { MemoryScope } from '../memory/scopes.js'
import type { MemorySensitivity } from '../memory/sensitivity.js'

export type DbEngine = 'sqlite' | 'postgres'

export type SqliteHandle = Database.Database
export type PostgresHandle = pg.Pool

export interface MemoryDocSearchFilters {
  /** Internal bounded allow-list, applied before database ranking/limit. Empty means no rows. */
  paths?: string[]
  scope?: MemoryScope
  agentFamily?: string
  memoryType?: string
  topic?: string
  projectPath?: string
  days?: number
  includeArchived?: boolean
  sensitivity?: MemorySensitivity
  excludeDistill?: boolean
  preferNonDistill?: boolean
}

export interface MemoryDocSearchParams {
  terms: string[]
  filters: MemoryDocSearchFilters
  limit?: number
}

export interface MemoryDocSearchRow {
  path: string
  scope: MemoryScope
  agentFamily?: string
  projectPath?: string
  updatedAt: string
  content: string
  sensitivity: MemorySensitivity
  importance: number
  archived: number
  accessCount: number
  key: string | null
  supersedesId: string | null
  memoryType: string | null
  topic: string | null
  sourceType: string | null
  sourceId: string | null
  sourcePath: string | null
  sourceLine: number | null
  confidence: string | null
  distillRunId: string | null
  rank: number
}

export interface PostgresConnectionInfo {
  host: string | null
  port: number | null
  database: string | null
  user: string | null
}

export interface StorageAdapter {
  readonly engine: DbEngine
  init(opts?: { skipMigrations?: boolean }): Promise<void>
  close(): Promise<void>
  requireSqlite(): SqliteHandle
  requirePostgres(): PostgresHandle
  describePostgresConnection?(): PostgresConnectionInfo
  searchMemoryDocsFullText(params: MemoryDocSearchParams): Promise<MemoryDocSearchRow[]>
}

export class EngineMismatchError extends Error {
  constructor(requested: DbEngine, actual: DbEngine) {
    super(
      `Storage adapter engine mismatch: requested ${requested} handle, adapter is ${actual}. ` +
      `This usually means production runtime code still assumes a specific engine; route the call through the adapter boundary instead.`
    )
    this.name = 'EngineMismatchError'
  }
}
