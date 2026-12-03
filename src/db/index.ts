import type Database from 'better-sqlite3'
import type pg from 'pg'
import { MemoryConfig } from '../config.js'
import { SqliteAdapter } from './adapters/sqlite.js'
import { PostgresAdapter } from './adapters/postgres.js'
import { assertCoreCredentialReader } from '../core/credentials/activation.js'
import type { DbEngine, StorageAdapter } from './adapter.js'

export type { DbEngine, StorageAdapter } from './adapter.js'

export class MemoryDb {
  private readonly adapter: StorageAdapter
  private readonly closeHooks: (() => Promise<void>)[] = []
  private closing?: Promise<void>

  constructor(config: MemoryConfig) {
    // A credential-marked installation needs a credential-aware reader: refuse
    // before any adapter exists, so an unguarded open never touches its data.
    assertCoreCredentialReader(config.dataDir)
    this.adapter =
      config.dbEngine === 'postgres'
        ? new PostgresAdapter(config.postgres)
        : new SqliteAdapter(config.dbPath)
  }

  async init(opts?: { skipMigrations?: boolean }): Promise<void> {
    await this.adapter.init(opts)
  }

  // One close per database: later calls share it, so an owner that also closes on loss
  // never ends the pool twice. Hooks run even when the adapter fails to close.
  close(): Promise<void> {
    this.closing ??= (async () => {
      let failure: unknown
      try { await this.adapter.close() } catch (error) { failure = error }
      for (const hook of this.closeHooks.splice(0).reverse()) {
        try { await hook() } catch (error) { failure ??= error }
      }
      if (failure !== undefined) throw failure
    })()
    return this.closing
  }

  /** Runs after the adapter closes; resources tied to this database's lifetime register here. */
  onClose(hook: () => Promise<void>): void {
    if (this.closing) throw new Error('memory_db_closed')
    this.closeHooks.push(hook)
  }

  getEngine(): DbEngine {
    return this.adapter.engine
  }

  getAdapter(): StorageAdapter {
    return this.adapter
  }

  /**
   * @deprecated Direct raw sqlite access leaks engine details across the codebase.
   * New code must go through {@link getAdapter}. This shim exists only so the
   * remaining SQLite-era runtime paths keep working during the Postgres-first
   * migration; it throws when the adapter is Postgres.
   */
  raw(): Database.Database {
    return this.adapter.requireSqlite()
  }

  /**
   * @deprecated Use {@link getAdapter} and `requirePostgres()`. Retained for
   * transitional call sites only.
   */
  pg(): pg.Pool | undefined {
    if (this.adapter.engine !== 'postgres') return undefined
    return this.adapter.requirePostgres()
  }
}
