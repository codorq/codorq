import test from 'node:test'
import assert from 'node:assert/strict'
import type pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { EngineMismatchError, type StorageAdapter } from '../src/db/adapter.js'
import type { MemoryDb } from '../src/db/index.js'
import type { MarkdownMemoryDoc } from '../src/memory/files.js'

test('postgres syncMarkdownDocs serializes parallel collaboration status syncs and upserts by path', async () => {
  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  let insertedId = 0
  let releaseCount = 0
  const insertedPaths = new Map<string, number>()

  const makeClient = () => ({
    query: async (text: string, params: readonly unknown[] = []) => {
      queries.push({ text, params })
      if (text.includes('SELECT') && text.includes('FROM memory_docs') && text.includes('access_count')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM memory_doc_vectors')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO memory_docs')) {
        const path = String(params[0])
        const existing = insertedPaths.get(path)
        if (existing && !text.includes('ON CONFLICT (path) DO UPDATE SET')) {
          throw Object.assign(new Error('duplicate key value violates unique constraint "memory_docs_path_key"'), { code: '23505' })
        }
        const id = existing ?? ++insertedId
        insertedPaths.set(path, id)
        return { rows: [{ id }], rowCount: existing ? 0 : 1 }
      }
      return { rows: [], rowCount: 0 }
    },
    release: () => {
      releaseCount++
    }
  })

  const pool = {
    connect: async () => makeClient()
  } as unknown as pg.Pool

  const service = new MemoryService(buildFakePostgresMemoryDb(pool))
  const doc: MarkdownMemoryDoc = {
    path: 'memory/global/index.md',
    scope: 'global',
    content: [
      '## 2026-06-23T16:19:07.000Z',
      '- scope=collaboration | agent=codex | session=codex-272 | tags=status | type=status | memoryType=status | topic=reviewer-check-in',
      'cx-codorq-iota checked in.'
    ].join('\n'),
    updatedAt: '2026-06-23T16:19:07.000Z'
  }

  await Promise.all([
    service.syncMarkdownDocs([doc]),
    service.syncMarkdownDocs([doc])
  ])

  assert.equal(releaseCount, 2, 'each sync must release its dedicated postgres client')
  assert.equal(queries.filter((q) => q.text === 'BEGIN').length, 2)
  assert.equal(queries.filter((q) => q.text === 'COMMIT').length, 2)
  assert.equal(queries.filter((q) => q.text === 'ROLLBACK').length, 0)
  assert.equal(queries.filter((q) => q.text.includes('pg_advisory_xact_lock')).length, 2)

  const docInserts = queries.filter((q) => q.text.includes('INSERT INTO memory_docs'))
  assert.equal(docInserts.length, 2)
  for (const insert of docInserts) {
    assert.match(insert.text, /ON CONFLICT \(path\) DO UPDATE SET/)
    assert.equal(insert.params[0], 'memory/global/index.md')
  }
})

function buildFakePostgresMemoryDb(pool: pg.Pool): MemoryDb {
  const adapter = {
    engine: 'postgres' as const,
    init: async () => {},
    close: async () => {},
    requireSqlite: () => {
      throw new EngineMismatchError('sqlite', 'postgres')
    },
    requirePostgres: () => pool,
    searchMemoryDocsFullText: async () => []
  } as unknown as StorageAdapter

  return {
    getAdapter: () => adapter,
    getEngine: () => 'postgres',
    init: async () => {},
    close: async () => {},
    raw: () => {
      throw new EngineMismatchError('sqlite', 'postgres')
    },
    pg: () => pool
  } as unknown as MemoryDb
}
