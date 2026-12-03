import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { isMemoryLoopDocumentIndexed } from '../src/core/memory-loop-index.js'

test('a past retrieval never authorizes use after index archive, scope change or content change', async () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE memory_docs (path TEXT PRIMARY KEY, content TEXT, scope TEXT, project_path TEXT, archived INTEGER)')
    db.prepare('INSERT INTO memory_docs VALUES (?, ?, ?, ?, ?)').run('memory/item.md', 'approved content', 'workspace', '/ws', 0)
    const adapter = { engine: 'sqlite', requireSqlite: () => db } as any
    const digest = createHash('sha256').update('approved content').digest('hex')
    assert.equal(await isMemoryLoopDocumentIndexed(adapter, 'memory/item.md', digest, '/ws'), true)
    assert.equal(await isMemoryLoopDocumentIndexed(adapter, 'memory/item.md', digest, '/foreign'), false)
    db.exec('UPDATE memory_docs SET archived = 1')
    assert.equal(await isMemoryLoopDocumentIndexed(adapter, 'memory/item.md', digest, '/ws'), false)
    db.exec("UPDATE memory_docs SET archived = 0, content = 'changed'")
    assert.equal(await isMemoryLoopDocumentIndexed(adapter, 'memory/item.md', digest, '/ws'), false)
  } finally { db.close() }
})

test('PostgreSQL read seam uses a bound path parameter and preserves boolean archive checks', async () => {
  const content = 'approved'
  const digest = createHash('sha256').update(content).digest('hex')
  let archived = false
  const adapter = { engine: 'postgres', requirePostgres: () => ({ query: async (sql: string, args: unknown[]) => {
    assert.match(sql, /WHERE path = \$1/); assert.deepEqual(args, ['memory/item.md'])
    return { rows: [{ content, scope: 'workspace', projectPath: '/ws', archived }] }
  } }) } as any
  assert.equal(await isMemoryLoopDocumentIndexed(adapter, 'memory/item.md', digest, '/ws'), true)
  archived = true
  assert.equal(await isMemoryLoopDocumentIndexed(adapter, 'memory/item.md', digest, '/ws'), false)
})
