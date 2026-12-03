import test from 'node:test'
import assert from 'node:assert/strict'
import type { StorageAdapter } from '../src/db/adapter.js'
import {
  getSessionContext,
  getSessionContextPostgres,
  type SessionContextDeps
} from '../src/core/session-context.js'

type QueryReceipt = { sql: string; parameters: unknown[] }

function sqliteAdapter(session: unknown, messages: unknown[] = []): {
  adapter: StorageAdapter
  queries: QueryReceipt[]
} {
  const queries: QueryReceipt[] = []
  const adapter = {
    engine: 'sqlite',
    requireSqlite: () => ({
      prepare: (sql: string) => ({
        get: (...parameters: unknown[]) => {
          queries.push({ sql, parameters })
          return session
        },
        all: (...parameters: unknown[]) => {
          queries.push({ sql, parameters })
          return messages
        }
      })
    })
  } as unknown as StorageAdapter
  return { adapter, queries }
}

function postgresAdapter(sessionRows: unknown[], messageRows: unknown[] = []): {
  adapter: StorageAdapter
  queries: QueryReceipt[]
} {
  const queries: QueryReceipt[] = []
  const adapter = {
    engine: 'postgres',
    requirePostgres: () => ({
      query: async <T>(sql: string, parameters: unknown[]) => {
        queries.push({ sql, parameters })
        const rows = sql.includes('FROM sessions') ? sessionRows : messageRows
        return { rows: rows as T[] }
      }
    })
  } as unknown as StorageAdapter
  return { adapter, queries }
}

function contextDeps(adapter: StorageAdapter, events: unknown[], namespace = 'team'): SessionContextDeps {
  return {
    adapter,
    namespace,
    namespaceFromMetadataJson: (input, fallback) => {
      if (!input) return fallback
      const value = (JSON.parse(input) as { namespace?: unknown }).namespace
      return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : fallback
    },
    logEvent: (event) => events.push(event)
  }
}

test('SQLite context returns null for a missing session without logging or reading messages', () => {
  const { adapter, queries } = sqliteAdapter(undefined)
  const events: unknown[] = []

  assert.equal(getSessionContext(contextDeps(adapter, events), 'missing'), null)
  assert.equal(queries.length, 1)
  assert.match(queries[0].sql, /FROM sessions/)
  assert.deepEqual(queries[0].parameters, ['missing'])
  assert.deepEqual(events, [])
})

test('SQLite namespace denial logs the expected event before any message query', () => {
  const { adapter, queries } = sqliteAdapter({
    id: 'sess-1', agent: 'codex', title: 'private', projectPath: '/p',
    metadataJson: JSON.stringify({ namespace: 'other' })
  })
  const events: unknown[] = []

  assert.equal(getSessionContext(contextDeps(adapter, events), 'sess-1'), null)
  assert.equal(queries.length, 1)
  assert.deepEqual(events, [{
    action: 'read_denied', entity: 'session_context', entityId: 'sess-1', sessionId: 'sess-1',
    actorAgent: 'codex', metadata: { expectedNamespace: 'team', sessionNamespace: 'other' }
  }])
})

test('SQLite context applies namespace fallback, default limit, chronological order, optional fields, and read log', () => {
  const { adapter, queries } = sqliteAdapter({
    id: 'sess-1', agent: 'codex', title: null, projectPath: null, metadataJson: null
  }, [
    { role: 'assistant', content: 'second', timestamp: '2026-01-02T00:00:00.000Z' },
    { role: 'user', content: 'first', timestamp: '2026-01-01T00:00:00.000Z' }
  ])
  const events: unknown[] = []

  assert.deepEqual(getSessionContext(contextDeps(adapter, events), 'sess-1'), {
    sessionId: 'sess-1', agent: 'codex', title: undefined, projectPath: undefined,
    messages: [
      { role: 'user', content: 'first', timestamp: '2026-01-01T00:00:00.000Z' },
      { role: 'assistant', content: 'second', timestamp: '2026-01-02T00:00:00.000Z' }
    ]
  })
  assert.deepEqual(queries[1].parameters, ['sess-1', 20])
  assert.match(queries[1].sql, /ORDER BY timestamp DESC\s+LIMIT \?/)
  assert.deepEqual(events, [{
    action: 'read', entity: 'session_context', entityId: 'sess-1', sessionId: 'sess-1', actorAgent: 'codex',
    projectPath: undefined
  }])
})

test('SQLite context forwards an explicit message limit', () => {
  const { adapter, queries } = sqliteAdapter({
    id: 'sess-1', agent: 'codex', title: 't', projectPath: '/p', metadataJson: null
  }, [{ role: 'user', content: 'only', timestamp: 't1' }])
  const events: unknown[] = []

  getSessionContext(contextDeps(adapter, events), 'sess-1', 1)
  assert.deepEqual(queries[1].parameters, ['sess-1', 1])
})

test('Postgres context preserves query parameters, UTC fields, row mapping, reverse order, and read log', async () => {
  const { adapter, queries } = postgresAdapter([{
    id: 'sess-1', agent: 'claude', projectPath: '/p', title: 'title', metadataJson: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z'
  }], [
    { sessionId: 'sess-1', role: 'assistant', content: 'second', timestamp: '2026-01-02T00:00:00.000Z', metadataJson: '{}' },
    { sessionId: 'sess-1', role: 'user', content: 'first', timestamp: '2026-01-01T00:00:00.000Z', metadataJson: '{}' }
  ])
  const events: unknown[] = []

  assert.deepEqual(await getSessionContextPostgres(contextDeps(adapter, events), 'sess-1', 7), {
    sessionId: 'sess-1', agent: 'claude', title: 'title', projectPath: '/p',
    messages: [
      { role: 'user', content: 'first', timestamp: '2026-01-01T00:00:00.000Z' },
      { role: 'assistant', content: 'second', timestamp: '2026-01-02T00:00:00.000Z' }
    ]
  })
  assert.deepEqual(queries.map(({ parameters }) => parameters), [['sess-1'], ['sess-1', 7]])
  assert.match(queries[0].sql, /AT TIME ZONE 'UTC'/)
  assert.match(queries[1].sql, /ORDER BY timestamp DESC\s+LIMIT \$2/)
  assert.deepEqual(events, [{
    action: 'read', entity: 'session_context', entityId: 'sess-1', sessionId: 'sess-1',
    actorAgent: 'claude', projectPath: '/p'
  }])
})

test('Postgres namespace denial does not query messages', async () => {
  const { adapter, queries } = postgresAdapter([{
    id: 'sess-1', agent: 'opencode', projectPath: null, title: null,
    metadataJson: JSON.stringify({ namespace: 'other' }), createdAt: 'a', updatedAt: 'b'
  }])
  const events: unknown[] = []

  assert.equal(await getSessionContextPostgres(contextDeps(adapter, events), 'sess-1'), null)
  assert.equal(queries.length, 1)
  assert.deepEqual(events, [{
    action: 'read_denied', entity: 'session_context', entityId: 'sess-1', sessionId: 'sess-1',
    actorAgent: 'opencode', metadata: { expectedNamespace: 'team', sessionNamespace: 'other' }
  }])
})

test('Postgres context returns null for a missing session without logging or reading messages', async () => {
  const { adapter, queries } = postgresAdapter([])
  const events: unknown[] = []

  assert.equal(await getSessionContextPostgres(contextDeps(adapter, events), 'missing'), null)
  assert.equal(queries.length, 1)
  assert.deepEqual(queries[0].parameters, ['missing'])
  assert.deepEqual(events, [])
})
