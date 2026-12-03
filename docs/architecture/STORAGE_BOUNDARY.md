# Storage Adapter Boundary

Status: introduced 2026-04-18 as the first slice of the Postgres-first migration.

## Why

Before this boundary, runtime code reached into `MemoryDb.raw()` to get a `better-sqlite3` `Database` handle and called `prepare(...).all(...)` / `.run(...)` directly. That meant:

- Every call site assumed SQLite semantics (single-writer, `?`-positional params, synchronous API).
- `CODORQ_DB_ENGINE=postgres` crashed at startup when `raw()` was called.
- There was no place to enforce engine-aware behavior; the abstraction leaked across ~15 `raw()` call sites spanning `src/index.ts`, `src/core/service.ts`, `src/web/server.ts`, `src/execution/scheduler.ts`, and helpers.

The 2026-04-17 Postgres-first decision made SQLite a test-only fallback. That is only sustainable if production code stops assuming SQLite at all.

## Shape

```
src/db/
  adapter.ts                      # StorageAdapter interface + DbEngine type
  adapters/
    sqlite.ts                     # SqliteAdapter — wraps better-sqlite3
    postgres.ts                   # PostgresAdapter — wraps pg.Pool
  schema.ts                       # SQLite CREATE TABLE DDL (test-only)
  postgres_schema.ts              # Postgres CREATE TABLE DDL (production)
  index.ts                        # MemoryDb — owns one adapter, thin delegator
```

The interface:

```ts
interface StorageAdapter {
  readonly engine: DbEngine           // 'sqlite' | 'postgres'
  init(): Promise<void>
  close(): Promise<void>
  requireSqlite(): SqliteHandle       // throws EngineMismatchError on Postgres
  requirePostgres(): PostgresHandle   // throws EngineMismatchError on SQLite
}
```

`MemoryDb` no longer carries branches for each engine. It picks the adapter once in the constructor and delegates.

## Contract for new call sites

1. Prefer engine-agnostic access. When adding a new query path, do not reach for `raw()` or `pg()`. Expose an engine-aware repository method (future work) or route through `getAdapter()`.
2. If SQLite-specific behavior is unavoidable (e.g. FTS5 virtual tables in the test harness), call `adapter.requireSqlite()` and make the call site's test-only / migration-only nature explicit in the surrounding code and a comment that cites this doc.
3. New adapter methods must be symmetric. When Postgres support lands for a given query, the SQLite adapter keeps working; there is no silent divergence.

## Historical slice status (2026-04-18)

When this slice was introduced, existing `.raw()` call sites still used the deprecated shim as follow-up migration work:

| File | Call sites | Notes |
|------|-----------|-------|
| `src/core/service.ts` | 1 (line ~635) | the `this.db = memDb.raw()` initializer; the whole class is SQLite-specific; migration is a large follow-up task |
| `src/index.ts` | 2 | `ExecutionStore` construction; can move to an adapter-aware `ExecutionStore` factory |
| `src/web/server.ts` | ~11 | read helpers (`readTaskStats`, `readTaskEvents`, etc.) accept a `Database.Database`; convert helpers to accept `StorageAdapter` |
| `src/execution/scheduler.ts` | 1 | same as `ExecutionStore` above |

These are captured as migration work in the Postgres-first roadmap rather than blocking this task, because they are orthogonal: each subsystem can move independently once the boundary exists.

## Test-mode SQLite

`SqliteAdapter` remains for isolated automated tests under `NODE_ENV=test` and the explicit historical SQLite-to-Postgres import path. Every user-facing runtime requires PostgreSQL; selecting SQLite does not enable a runtime fallback (see `src/config.ts#assertSharedRuntimeDbEngine`).
