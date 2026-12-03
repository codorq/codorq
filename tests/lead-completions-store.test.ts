process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createTestMemoryDb } from './support/memory-db.js'
import { acknowledgeLeadCompletionsAsync, listUnacknowledgedLeadCompletionsAsync, pruneLeadCompletionsAsync, recordLeadCompletionInTransactionAsync, recordLeadCompletionInTransactionSync } from '../src/core/lead-completions.js'

// Task 05ac7ef0, finding bb67b36f: a lead completion is a durable record, pending until the lead
// acknowledges its exact event, with no history or event-count window. The same
// assertions run on SQLite and on the isolated PostgreSQL test schema.

const engines = [
  { name: 'sqlite', overrides: {} },
  {
    name: 'postgres',
    overrides: { dbEngine: 'postgres' as const, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER,
      url: process.env.CODORQ_LEAD_ATTENTION_TEST_PG_URL } }
  }
]

for (const engine of engines) {
  async function newStore() {
    const db = await createTestMemoryDb(engine.overrides)
    const adapter = db.getAdapter()
    // The Postgres fixture keeps one schema per config, so every run uses its own workspace.
    const ws = `ws-lead-completions-${randomUUID().slice(0, 8)}`
    const listId = `work::workspace-${ws}`
    const now = new Date().toISOString()
    const run = async (sql: string, params: unknown[]) => {
      if (adapter.engine === 'postgres') {
        let index = 0
        await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
      } else {
        adapter.requireSqlite().prepare(sql).run(...params)
      }
    }
    await run(`INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES (?, ?, 'work', 'active', ?, ?)`, [ws, ws, now, now])
    await run('UPDATE workspaces SET lead_agent_id = ? WHERE id = ?', ['lead', ws])
    await run(`INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`, [listId, ws, now, now])
    const setTask = async (id: string, status: string) => {
      const stamp = new Date().toISOString()
      await run(`INSERT INTO tasks (id, list_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`, [id, listId, `Task ${id}`, status, stamp, stamp])
    }
    const head = async (): Promise<number> => {
      const row: any = adapter.engine === 'postgres'
        ? (await adapter.requirePostgres().query('SELECT COALESCE(MAX(id), 0) AS head FROM workspace_events WHERE workspace_id = $1', [ws])).rows[0]
        : adapter.requireSqlite().prepare('SELECT COALESCE(MAX(id), 0) AS head FROM workspace_events WHERE workspace_id = ?').get(ws)
      return Number(row.head)
    }
    // Called right after the done write, as the transition does inside its transaction.
    const record = async (taskId: string, createdAt: string) => {
      if (adapter.engine === 'postgres') await recordLeadCompletionInTransactionAsync(adapter.requirePostgres(), ws, taskId, createdAt)
      else recordLeadCompletionInTransactionSync(adapter.requireSqlite(), ws, taskId, createdAt)
    }
    return { db, adapter, ws, setTask, head, record }
  }

  test(`${engine.name}: a completion stays pending until acknowledged, however many later writes follow`, async () => {
    const { db, adapter, ws, setTask, head, record } = await newStore()
    try {
      await setTask('task-a', 'qa_in_progress')
      const beforeCompletion = await head()
      await setTask('task-a', 'done')
      await record('task-a', new Date().toISOString())
      assert.deepEqual((await listUnacknowledgedLeadCompletionsAsync(adapter, ws)).map(c => c.taskId), ['task-a'])
      await acknowledgeLeadCompletionsAsync(adapter, ws, 'lead', [beforeCompletion])
      assert.equal((await listUnacknowledgedLeadCompletionsAsync(adapter, ws)).length, 1, 'a different event cannot consume it')
      assert.equal((await listUnacknowledgedLeadCompletionsAsync(adapter, ws))[0].ledgerEventId, await head(), 'the record carries the done write\'s own ledger event')

      for (let index = 0; index < 60; index++) await setTask('task-a', 'done')
      const pending = await listUnacknowledgedLeadCompletionsAsync(adapter, ws)
      assert.equal(pending.length, 1)
      await acknowledgeLeadCompletionsAsync(adapter, ws, 'non-lead', [pending[0].ledgerEventId])
      assert.equal((await listUnacknowledgedLeadCompletionsAsync(adapter, ws)).length, 1)
      await acknowledgeLeadCompletionsAsync(adapter, ws, 'lead', [pending[0].ledgerEventId])
      assert.equal((await listUnacknowledgedLeadCompletionsAsync(adapter, ws)).length, 0, 'later writes do not revive an acknowledged record')
    } finally {
      await db.close()
    }
  })

  test(`${engine.name}: a reopened task is not pending and retention preserves unresolved completions`, async () => {
    const { db, adapter, ws, setTask, record } = await newStore()
    try {
      await setTask('task-b', 'done')
      await record('task-b', '2026-01-01T00:00:00.000Z')
      await setTask('task-c', 'done')
      await record('task-c', new Date().toISOString())
      await setTask('task-c', 'changes_required')
      const pending = await listUnacknowledgedLeadCompletionsAsync(adapter, ws)
      assert.deepEqual(pending.map(c => c.taskId), ['task-b'])
      await pruneLeadCompletionsAsync(adapter, ws, '2026-02-01T00:00:00.000Z')
      assert.deepEqual(await listUnacknowledgedLeadCompletionsAsync(adapter, ws), pending)
      await acknowledgeLeadCompletionsAsync(adapter, ws, 'lead', [pending[0].ledgerEventId])
      await pruneLeadCompletionsAsync(adapter, ws, '2026-02-01T00:00:00.000Z')
      assert.equal((await listUnacknowledgedLeadCompletionsAsync(adapter, ws)).length, 0)
    } finally {
      await db.close()
    }
  })
}
