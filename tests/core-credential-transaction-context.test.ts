import test from 'node:test'
import assert from 'node:assert/strict'
import { postgresConnectionForContext, withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'

function fixture() {
  const calls: string[] = []
  const client = { query: async (sql: string) => { calls.push(`client:${sql}`); return { rows: [], rowCount: 0 } } }
  const pool = { query: async (sql: string) => { calls.push(`pool:${sql}`); return { rows: [], rowCount: 0 } }, connect: async () => client, end: async () => { calls.push('pool:end') } }
  return { calls, client: client as any, pool: pool as any }
}

test('cached repositories use the credential transaction client at call time; legacy calls retain their pool', async () => {
  const f = fixture()
  const cachedPool = postgresConnectionForContext(f.pool)
  await cachedPool.query('SELECT legacy_before')
  await withPostgresTransactionClient(f.pool, f.client, async () => {
    await cachedPool.query('SELECT authorized')
    await postgresConnectionForContext(f.pool).query('SELECT same_request')
  })
  await cachedPool.query('SELECT legacy_after')
  assert.deepEqual(f.calls, ['pool:SELECT legacy_before', 'client:SELECT authorized', 'client:SELECT same_request', 'pool:SELECT legacy_after'])
})

test('nested borrowed connections use savepoints without committing or releasing outer authority', async () => {
  const f = fixture()
  await withPostgresTransactionClient(f.pool, f.client, async () => {
    const connection = await postgresConnectionForContext(f.pool).connect()
    await connection.query('BEGIN')
    await connection.query('UPDATE test_row SET value = 1')
    await connection.query('COMMIT')
    connection.release()
  })
  assert.deepEqual(f.calls, ['client:SAVEPOINT core_auth_1', 'client:UPDATE test_row SET value = 1', 'client:RELEASE SAVEPOINT core_auth_1'])
})

test('a helper cannot commit outer transaction, switch pools, use parallel connections or alter isolation', async () => {
  const f = fixture()
  await withPostgresTransactionClient(f.pool, f.client, async () => {
    const pool = postgresConnectionForContext(f.pool)
    assert.throws(() => pool.query('COMMIT'), /pool_transaction_control_refused/)
    assert.throws(() => pool.query('SELECT 1; COMMIT'), /multi_statement_refused/)
    assert.throws(() => postgresConnectionForContext({} as any).query('SELECT foreign'), /foreign_pool_refused/)
    const connection = await pool.connect()
    await assert.rejects(connection.query('COMMIT'), /outer_commit_refused/)
    await assert.rejects(connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE'), /isolation_change_refused/)
    assert.throws(() => pool.connect(), /parallel_connection_refused/)
    connection.release()
  })
  assert.deepEqual(f.calls, [])
})

test('unfinished leases and background query failures prevent successful outer completion', async () => {
  const f = fixture()
  await assert.rejects(withPostgresTransactionClient(f.pool, f.client, async () => {
    await postgresConnectionForContext(f.pool).connect()
  }), /unreleased_connection/)
  const failure = { query: async () => { throw new Error('synthetic query failure') } } as any
  await assert.rejects(withPostgresTransactionClient(f.pool, failure, async () => {
    void postgresConnectionForContext(f.pool).query('UPDATE owned_test')
  }), /transaction_query_failed/)
})

test('detached asynchronous work is fenced after the credential transaction callback closes', async () => {
  const f = fixture()
  let background!: Promise<unknown>
  await withPostgresTransactionClient(f.pool, f.client, async () => {
    const cached = postgresConnectionForContext(f.pool)
    background = new Promise(resolve => {
      setTimeout(() => {
        try { cached.query('UPDATE escaped'); resolve('unexpected') } catch (error) { resolve((error as Error).message) }
      }, 5)
    })
  })
  assert.equal(await background, 'core_auth_transaction_closed')
  assert.deepEqual(f.calls, [])
})

// Regression for the legacy spies used by nine red PostgreSQL CI cases.
// Fake pools only: no PostgreSQL connection or authenticated expiry emulation.
test('legacy query capture, wrapping and restoration preserve each method snapshot without recursion', async () => {
  const f = fixture()
  const facade = postgresConnectionForContext(f.pool)
  const original = facade.query.bind(facade)
  const observed: string[] = []
  f.pool.query = async (...args: unknown[]) => {
    observed.push(String(args[0]))
    return Reflect.apply(original, facade, args)
  }
  const wrapped = facade.query.bind(facade)
  await facade.query('SELECT wrapped')
  facade.query = original
  await facade.query('SELECT restored')
  await wrapped('SELECT captured_wrapper')
  // Repeated installation/restoration must not create a dynamic self-reference.
  const restored = facade.query.bind(facade)
  facade.query = async (...args: unknown[]) => Reflect.apply(restored, facade, args)
  await facade.query('SELECT rewrapped')
  facade.query = original
  assert.deepEqual(observed, ['SELECT wrapped', 'SELECT captured_wrapper'])
  assert.deepEqual(f.calls, ['pool:SELECT wrapped', 'pool:SELECT restored', 'pool:SELECT captured_wrapper', 'pool:SELECT rewrapped'])
})

test('legacy connect capture supports promise and callback instrumentation and restoration', async () => {
  const calls: string[] = []
  const client = { query: async () => ({ rows: [] }) }
  const raw = {
    query: async () => ({ rows: [] }),
    connect(callback?: (error: null, value: typeof client) => void) {
      calls.push(callback ? 'callback' : 'promise')
      if (callback) { callback(null, client); return }
      return Promise.resolve(client)
    }
  }
  const facade = postgresConnectionForContext(raw as any)
  const connect = facade.connect.bind(facade)
  let wrappers = 0
  ;(facade as any).connect = (...args: unknown[]) => { wrappers++; return Reflect.apply(connect, facade, args) }
  assert.equal(await facade.connect(), client)
  await new Promise<void>(resolve => {
    facade.connect((error, value) => { assert.equal(error, null); assert.equal(value, client); resolve() })
  })
  facade.connect = connect
  assert.equal(await facade.connect(), client)
  assert.equal(wrappers, 2)
  assert.deepEqual(calls, ['promise', 'callback', 'promise'])
})

test('pre-captured and wrapped methods cannot escape current-client, foreign-pool or savepoint fences', async () => {
  const f = fixture()
  const facade = postgresConnectionForContext(f.pool)
  const query = facade.query.bind(facade)
  const connect = facade.connect.bind(facade)
  let legacyWrapperCalls = 0
  facade.query = async (...args: unknown[]) => { legacyWrapperCalls++; return Reflect.apply(query, facade, args) }
  facade.connect = ((...args: unknown[]) => { legacyWrapperCalls++; return Reflect.apply(connect, facade, args) }) as typeof facade.connect
  const wrappedQuery = facade.query.bind(facade)
  const wrappedConnect = facade.connect.bind(facade)
  const foreign = postgresConnectionForContext(fixture().pool).query.bind(facade)
  await withPostgresTransactionClient(f.pool, f.client, async () => {
    await query('SELECT captured')
    await wrappedQuery('SELECT captured_wrapped')
    await facade.query('SELECT current')
    assert.throws(() => foreign('SELECT foreign'), /foreign_pool_refused/)
    assert.throws(() => query('COMMIT'), /pool_transaction_control_refused/)
    assert.throws(() => wrappedQuery('SELECT 1; COMMIT'), /multi_statement_refused/)
    const borrowed = await wrappedConnect()
    assert.throws(() => connect(), /parallel_connection_refused/)
    await borrowed.query('BEGIN')
    await borrowed.query('SELECT nested')
    await borrowed.query('ROLLBACK')
    borrowed.release()
  })
  assert.equal(legacyWrapperCalls, 0, 'authenticated routing bypasses legacy pool instrumentation')
  assert.deepEqual(f.calls, ['client:SELECT captured', 'client:SELECT captured_wrapped', 'client:SELECT current',
    'client:SAVEPOINT core_auth_1', 'client:SELECT nested', 'client:ROLLBACK TO SAVEPOINT core_auth_1', 'client:RELEASE SAVEPOINT core_auth_1'])
  await query('SELECT legacy_after')
  assert.equal(f.calls.at(-1), 'pool:SELECT legacy_after')
})

test('captured legacy methods refuse detached closed context instead of falling back to the pool', async () => {
  const f = fixture()
  const facade = postgresConnectionForContext(f.pool)
  const query = facade.query.bind(facade)
  const connect = facade.connect.bind(facade)
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  let background!: Promise<void>
  await withPostgresTransactionClient(f.pool, f.client, async () => {
    background = gate.then(() => {
      assert.throws(() => query('SELECT escaped'), /transaction_closed/)
      assert.throws(() => connect(), /transaction_closed/)
    })
  })
  finish()
  await background
  assert.deepEqual(f.calls, [])
})

test('legacy query wrapping retains callback arguments, query config and raw pool receiver', async () => {
  const config = { text: 'SELECT callback', values: [7] }
  const result = { rows: [{ value: 7 }] }
  const raw = {
    query(this: unknown, supplied: unknown, callback: (error: null, value: typeof result) => void) {
      assert.equal(this, raw)
      assert.equal(supplied, config)
      callback(null, result)
      return 'legacy query handle'
    }
  }
  const facade = postgresConnectionForContext(raw as any)
  const query = facade.query.bind(facade)
  ;(facade as any).query = (...args: unknown[]) => Reflect.apply(query, facade, args)
  let callbacks = 0
  const handle = (facade as any).query(config, (error: null, value: typeof result) => {
    assert.equal(error, null)
    assert.equal(value, result)
    callbacks++
  })
  assert.equal(handle, 'legacy query handle')
  assert.equal(callbacks, 1)
  facade.query = query
})
