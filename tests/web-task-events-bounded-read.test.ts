import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import type { MemoryDb } from '../src/db/index.js'
import type { StorageAdapter } from '../src/db/adapter.js'
import { readTaskEvents } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

// The task inspector and the Timeline read task events through readTaskEvents. It used to select
// every event in the database, join each row to its list's metadata, and filter in JavaScript; with
// 2.7 million events that built millions of row objects and ran the runtime out of its 1.5 GB heap
// as soon as a task inspector opened (task 787ffe05). These tests pin that the database now does the
// filtering and returns a bounded page, and that the answer is the one the old filter gave.

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
const BASE_MS = Date.parse('2026-09-28T10:00:00.000Z')

async function postgresDb(t: TestContext): Promise<MemoryDb | null> {
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors: any[] = error instanceof Error && 'errors' in error && Array.isArray(error.errors) ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return null
    }
    throw error
  } finally {
    await probe.end()
  }
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

async function run(adapter: StorageAdapter, sql: string, params: unknown[] = []) {
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(sql).run(...params)
    return
  }
  let index = 0
  await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
}

async function seedLists(adapter: StorageAdapter) {
  const lists: Array<[string, unknown]> = [
    ['work::workspace-a', { namespace: 'work' }],
    ['work::workspace-b', { namespace: ' WORK ' }],
    ['work::workspace-c', null],
    ['personal::workspace-d', { namespace: 'personal' }]
  ]
  for (const [id, metadata] of lists) {
    await run(adapter, 'INSERT INTO task_lists (id, title, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?)',
      [id, id, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', metadata === null ? null : JSON.stringify(metadata)])
  }
  if (adapter.engine === 'sqlite') {
    const insert = adapter.requireSqlite().prepare(
      'INSERT INTO tasks (id, list_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    for (let index = 0; index < 300; index += 1) {
      insert.run(`task-${index}`, 'work::workspace-a', `task-${index}`, 'ready', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    }
  } else {
    await adapter.requirePostgres().query(`
      INSERT INTO tasks (id, list_id, title, status, created_at, updated_at)
      SELECT 'task-' || i, 'work::workspace-a', 'task-' || i, 'ready', now(), now() FROM generate_series(0, 299) AS i
    `)
  }
  return lists.map(([id]) => id)
}

// What the endpoints returned before: every event whose list is in the namespace, narrowed by list,
// task and time, newest first.
type Seeded = { id?: number; listId: string; taskId: string; createdMs: number }
function expected(events: Seeded[], input: { namespace: string; listId?: string; taskId?: string; from?: number; to?: number }) {
  const listsByNamespace: Record<string, string[]> = {
    work: ['work::workspace-a', 'work::workspace-b', 'work::workspace-c'],
    personal: ['personal::workspace-d']
  }
  const inNamespace = new Set(listsByNamespace[input.namespace] ?? [])
  return events
    .filter((event) => inNamespace.has(event.listId))
    .filter((event) => !input.listId || event.listId === input.listId)
    .filter((event) => !input.taskId || event.taskId === input.taskId)
    .filter((event) => (input.from === undefined || event.createdMs >= input.from) && (input.to === undefined || event.createdMs <= input.to))
    .map((event) => `${event.listId}/${event.taskId}@${new Date(event.createdMs).toISOString()}`)
    .reverse()
}

const label = (row: Record<string, unknown>) =>
  `${row.listId}/${row.taskId}@${new Date(row.createdAt as string).toISOString()}`

async function assertSameAnswer(db: MemoryDb) {
  const adapter = db.getAdapter()
  const listIds = await seedLists(adapter)
  const events: Seeded[] = []
  for (let index = 0; index < 48; index += 1) {
    const listId = listIds[index % listIds.length]
    const event = { listId, taskId: `task-${index % 5}`, createdMs: BASE_MS + index * 60_000 }
    events.push(event)
    await run(adapter,
      'INSERT INTO task_events (list_id, task_id, event_type, actor_agent, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [event.listId, event.taskId, 'status_updated', 'human', JSON.stringify({ index }), new Date(event.createdMs).toISOString()])
  }

  const cases = [
    { namespace: 'work' },
    { namespace: 'personal' },
    { namespace: 'work', listId: 'work::workspace-b' },
    { namespace: 'work', listId: 'personal::workspace-d' },
    { namespace: 'work', taskId: 'task-3' },
    { namespace: 'work', listId: 'work::workspace-a', taskId: 'task-0' },
    { namespace: 'work', from: BASE_MS + 10 * 60_000, to: BASE_MS + 20 * 60_000 },
    { namespace: 'work', from: BASE_MS + 40 * 60_000 },
    { namespace: 'work', to: BASE_MS + 5 * 60_000 },
    { namespace: 'missing' }
  ]
  for (const input of cases) {
    const { rows, truncated } = await readTaskEvents(adapter, input)
    assert.deepEqual(rows.map(label), expected(events, input), JSON.stringify(input))
    assert.equal(truncated, false)
  }

  const page = await readTaskEvents(adapter, { namespace: 'work', limit: 5 })
  assert.deepEqual(page.rows.map(label), expected(events, { namespace: 'work' }).slice(0, 5))
  assert.equal(page.truncated, true)
  assert.equal((page.rows[0].payload as { index: number }).index, 46, 'payloads still arrive parsed')
}

// Counts the rows the database hands back to JavaScript, which is what the heap has to hold.
function countFetchedRows(adapter: StorageAdapter): () => number {
  let fetched = 0
  if (adapter.engine === 'sqlite') {
    const sqlite = adapter.requireSqlite()
    const prepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = ((sql: string) => {
      const statement = prepare(sql)
      const all = statement.all.bind(statement)
      statement.all = ((...args: unknown[]) => {
        const rows = all(...args) as unknown[]
        if (/FROM task_events/.test(sql)) fetched += rows.length
        return rows
      }) as typeof statement.all
      return statement
    }) as typeof sqlite.prepare
  } else {
    const pool = adapter.requirePostgres()
    const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<{ rows: unknown[] }>
    ;(pool as any).query = async (...args: unknown[]) => {
      const result = await query(...args)
      if (typeof args[0] === 'string' && /FROM task_events/.test(args[0])) fetched += result.rows.length
      return result
    }
  }
  return () => fetched
}

async function assertBoundedOnLargeHistory(db: MemoryDb) {
  const adapter = db.getAdapter()
  await seedLists(adapter)
  const total = 12_000
  if (adapter.engine === 'sqlite') {
    const insert = adapter.requireSqlite().prepare(
      'INSERT INTO task_events (list_id, task_id, event_type, actor_agent, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    adapter.requireSqlite().transaction(() => {
      for (let index = 0; index < total; index += 1) {
        insert.run(index % 2 ? 'work::workspace-a' : 'work::workspace-b', `task-${index % 300}`, 'status_updated', 'human',
          '{}', new Date(BASE_MS + index * 1000).toISOString())
      }
    })()
  } else {
    await adapter.requirePostgres().query(`
      INSERT INTO task_events (list_id, task_id, event_type, actor_agent, payload_json, created_at)
      SELECT CASE WHEN i % 2 = 1 THEN 'work::workspace-a' ELSE 'work::workspace-b' END,
             'task-' || (i % 300), 'status_updated', 'human', '{}',
             to_timestamp($1::double precision / 1000) + i * interval '1 second'
      FROM generate_series(0, $2::int - 1) AS i
    `, [BASE_MS, total])
  }

  const fetched = countFetchedRows(adapter)
  const inspector = await readTaskEvents(adapter, { namespace: 'work', taskId: 'task-7' })
  assert.equal(inspector.rows.length, total / 300)
  const unfiltered = await readTaskEvents(adapter, { namespace: 'work' })
  assert.equal(unfiltered.truncated, true)
  assert.equal(unfiltered.rows.length, 5_000)
  const timeline = await readTaskEvents(adapter, { namespace: 'work', from: BASE_MS, limit: 80 })
  assert.equal(timeline.rows.length, 80)
  // The three reads may fetch their own pages only, never the table.
  assert.ok(fetched() <= total / 300 + 5_001 + 81, `fetched ${fetched()} event rows from a table of ${total}`)
}

test('sqlite: bounded task-event reads return what the JavaScript filter returned', async () => {
  const db = await createTestMemoryDb()
  try {
    await assertSameAnswer(db)
  } finally {
    await db.close()
  }
})

test('postgres: bounded task-event reads return what the JavaScript filter returned', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    await assertSameAnswer(db)
  } finally {
    await db.close()
  }
})

test('sqlite: a large event history is read a page at a time', async () => {
  const db = await createTestMemoryDb()
  try {
    await assertBoundedOnLargeHistory(db)
  } finally {
    await db.close()
  }
})

test('postgres: a large event history is read a page at a time', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    await assertBoundedOnLargeHistory(db)
  } finally {
    await db.close()
  }
})
