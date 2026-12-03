import { AsyncLocalStorage } from 'node:async_hooks'
import type pg from 'pg'

interface TransactionContext {
  pool: pg.Pool
  client: pg.PoolClient
  active: boolean
  borrowed: boolean
  nextSavepoint: number
  pending: Set<Promise<void>>
  queryFailed: boolean
}

const transactionContext = new AsyncLocalStorage<TransactionContext>()
const poolFacades = new WeakMap<pg.Pool, pg.Pool>()
const underlyingPools = new WeakMap<pg.Pool, pg.Pool>()

export function assertOutsidePostgresTransaction(): void {
  if (transactionContext.getStore()) throw new Error('core_auth_database_lifecycle_refused')
}

// Used when the credential registry or finding-state operation owns the outer
// PostgreSQL transaction. Both retain the existing core_auth_* refusal codes
// for compatibility, including caught-query failure and nested/lifetime guards.
// Detached async work retains this context but loses authority when the callback
// settles; it cannot accidentally write after the outer COMMIT/ROLLBACK.
export async function withPostgresTransactionClient<T>(pool: pg.Pool, client: pg.PoolClient, operation: () => Promise<T>): Promise<T> {
  if (transactionContext.getStore()) throw new Error('core_auth_nested_outer_transaction_refused')
  const context: TransactionContext = { pool: underlyingPools.get(pool) ?? pool, client, active: true, borrowed: false, nextSavepoint: 0, pending: new Set(), queryFailed: false }
  return transactionContext.run(context, async () => {
    try {
      const result = await operation()
      await Promise.all([...context.pending])
      if (context.queryFailed) throw new Error('core_auth_transaction_query_failed')
      if (context.borrowed) throw new Error('core_auth_unreleased_connection')
      return result
    } finally { context.active = false }
  })
}

function command(args: unknown[]): string {
  const first = args[0]
  const text = typeof first === 'string' ? first : first && typeof first === 'object' && 'text' in first ? (first as { text: unknown }).text : ''
  if (typeof text !== 'string') return ''
  let sql = text.trim()
  while (/^(--|\/\*)/.test(sql)) {
    const next = sql.replace(/^(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)\s*/, '')
    if (next === sql) throw new Error('core_auth_sql_comment_refused')
    sql = next
  }
  return sql.replace(/;$/, '').trim().toUpperCase()
}

function assertActive(context: TransactionContext): void {
  if (!context.active) throw new Error('core_auth_transaction_closed')
}

function runQuery(context: TransactionContext, args: unknown[]): unknown {
  assertActive(context)
  if (args.some(arg => typeof arg === 'function')) throw new Error('core_auth_callback_query_refused')
  if (command(args).includes(';')) throw new Error('core_auth_multi_statement_refused')
  const result = Reflect.apply(context.client.query, context.client, args)
  const settled = Promise.resolve(result).then(() => undefined, () => { context.queryFailed = true })
  context.pending.add(settled)
  void settled.then(() => { context.pending.delete(settled) })
  return result
}

export function currentPostgresTransactionQuery(): pg.PoolClient['query'] {
  const context = transactionContext.getStore()
  if (!context) throw new Error('core_auth_transaction_required')
  return ((...args: unknown[]) => {
    if (transactionContext.getStore() !== context) throw new Error('core_auth_transaction_context_mismatch')
    if (/^(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE TRANSACTION|SET TRANSACTION)(\s|$)/.test(command(args))) throw new Error('core_auth_outer_commit_refused')
    return runQuery(context, args)
  }) as pg.PoolClient['query']
}

function nestedConnection(context: TransactionContext): pg.PoolClient {
  assertActive(context)
  if (context.borrowed) throw new Error('core_auth_parallel_connection_refused')
  context.borrowed = true
  const savepoints: string[] = []
  let released = false
  return new Proxy(context.client, {
    get(target, key) {
      if (key === 'release') return () => {
        assertActive(context)
        if (released || savepoints.length) throw new Error('core_auth_unfinished_nested_transaction')
        released = true
        context.borrowed = false
      }
      if (key === 'query') return async (...args: unknown[]) => {
        assertActive(context)
        if (released) throw new Error('core_auth_connection_released')
        const sql = command(args)
        if (sql.includes(';')) throw new Error('core_auth_multi_statement_refused')
        if (/^(BEGIN|START TRANSACTION)(\s|$)/.test(sql)) {
          if (!['BEGIN', 'BEGIN TRANSACTION', 'START TRANSACTION'].includes(sql)) throw new Error('core_auth_isolation_change_refused')
          const savepoint = `core_auth_${++context.nextSavepoint}`
          await context.client.query(`SAVEPOINT ${savepoint}`)
          savepoints.push(savepoint)
          return { rows: [], rowCount: null }
        }
        if (/^(COMMIT|END|ROLLBACK|ABORT)(\s|$)/.test(sql)) {
          if (sql !== 'COMMIT' && sql !== 'END' && sql !== 'ROLLBACK' && sql !== 'ABORT') throw new Error('core_auth_transaction_control_refused')
          const savepoint = savepoints.at(-1)
          if (!savepoint) throw new Error('core_auth_outer_commit_refused')
          if (sql === 'ROLLBACK' || sql === 'ABORT') await context.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
          await context.client.query(`RELEASE SAVEPOINT ${savepoint}`)
          savepoints.pop()
          return { rows: [], rowCount: null }
        }
        if (/^(SAVEPOINT|RELEASE|PREPARE TRANSACTION|SET TRANSACTION)\b/.test(sql)) throw new Error('core_auth_transaction_control_refused')
        return runQuery(context, args)
      }
      if (key === 'end') return () => { throw new Error('core_auth_connection_close_refused') }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

export function postgresConnectionForContext(pool: pg.Pool): pg.Pool {
  const rawPool = underlyingPools.get(pool) ?? pool
  const cached = poolFacades.get(rawPool)
  if (cached) return cached
  const current = () => {
    const context = transactionContext.getStore()
    if (context) {
      assertActive(context)
      if (context.pool !== rawPool) throw new Error('core_auth_foreign_pool_refused')
    }
    return context
  }
  // Resolve context when query/connect is CALLED, not when a repository caches
  // its pool in a constructor before the first authenticated request.
  const facade = new Proxy(rawPool, {
    get(target, key) {
      if (key === 'query') {
        // Capture the legacy callable at property access, as a normal method read
        // does. A capture/wrap/restore spy may replace target.query afterwards.
        // Authority is still resolved at invocation, before this callable is used.
        const query = target.query
        return (...args: unknown[]) => {
          const context = current()
          if (!context) return Reflect.apply(query, target, args)
          if (/^(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE TRANSACTION|SET TRANSACTION)(\s|$)/.test(command(args))) throw new Error('core_auth_pool_transaction_control_refused')
          return runQuery(context, args)
        }
      }
      if (key === 'connect') {
        const connect = target.connect
        return (...args: unknown[]) => {
          const context = current()
          if (!context) return Reflect.apply(connect, target, args)
          if (args.length) throw new Error('core_auth_callback_connect_refused')
          return Promise.resolve(nestedConnection(context))
        }
      }
      if (key === 'end') return (...args: unknown[]) => {
        if (current()) throw new Error('core_auth_connection_close_refused')
        return Reflect.apply(target.end, target, args)
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  poolFacades.set(rawPool, facade)
  underlyingPools.set(facade, rawPool)
  return facade
}
