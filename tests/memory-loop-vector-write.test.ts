import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { writeMemoryLoopVector } from '../src/core/memory-loop-vector-write.js'
import { syncMarkdownDocs, sameMemoryDocTimestamp, hashMemoryDocSyncLockKey } from '../src/core/memory-doc-sync.js'

const digest = (s: string) => createHash('sha256').update(s).digest('hex')
test('strict vector A survives product sync/apply of B; same-timestamp changed content discards stale vector', async () => {
  const db = await createTestMemoryDb({ dbEngine: 'sqlite', dbPath: ':memory:' })
  const service = new MemoryService(db, { namespace: 'work', semantic: { enabled: false } } as any)
  const a = { path: 'memory/loop/a.md', scope: 'workspace' as const, projectPath: '/fixture', content: 'exact A', updatedAt: '2026-10-18T12:00:00.000Z' }
  const b = { ...a, path: 'memory/loop/b.md', content: 'exact B' }
  try {
    await service.syncMarkdownDocs([a])
    const request = { path: a.path, projectPath: '/fixture', digest: digest(a.content), model: 'strict-fixture', dims: 3, vector: [2, 1, 0] }
    await writeMemoryLoopVector(db.getAdapter(), request)
    await assert.rejects(writeMemoryLoopVector(db.getAdapter(), { ...request, digest: digest('foreign content') }), /CONTENT_CHANGED/)
    await assert.rejects(writeMemoryLoopVector(db.getAdapter(), { ...request, projectPath: '/foreign' }), /CONTENT_CHANGED/)
    await service.syncMarkdownDocs([a, b])
    const rows = db.getAdapter().requireSqlite().prepare('SELECT d.path, v.vector_json AS vector FROM memory_docs d JOIN memory_doc_vectors v ON v.doc_id=d.id').all()
    assert.deepEqual(rows, [{ path: a.path, vector: '[2,1,0]' }])
    await writeMemoryLoopVector(db.getAdapter(), { ...request, path: b.path, digest: digest(b.content) })
    await service.syncMarkdownDocs([a, b])
    assert.equal((db.getAdapter().requireSqlite().prepare('SELECT COUNT(*) AS n FROM memory_doc_vectors').get() as any).n, 2)
    await service.syncMarkdownDocs([{ ...a, content: 'mutated at same timestamp' }, b])
    const remaining = db.getAdapter().requireSqlite().prepare('SELECT d.path FROM memory_docs d JOIN memory_doc_vectors v ON v.doc_id=d.id').all()
    assert.deepEqual(remaining, [{ path: b.path }])
  } finally { await db.close() }
})
test('PostgreSQL sync preserves unchanged Date/ISO product vector; changed content refuses preservation (injected only)', async () => {
  const at = '2026-10-18T12:00:00.000Z'
  assert.equal(sameMemoryDocTimestamp(new Date(at), at), true)
  assert.equal(sameMemoryDocTimestamp('invalid', at), false)
  for (const content of ['exact A', 'changed A']) {
    const writes: unknown[][] = []
    const client = { query: async (sql: string, args: unknown[] = []) => {
      if (sql.includes('FROM memory_doc_vectors')) return { rows: [{
        path: 'memory/loop/a.md', docContent: 'exact A', docUpdatedAt: new Date(at),
        model: 'strict-fixture', dims: 3, vectorJson: '[2,1,0]', vectorUpdatedAt: new Date(at)
      }] }
      if (sql.includes('INSERT INTO memory_docs')) return { rows: [{ id: 7 }] }
      if (sql.includes('INSERT INTO memory_doc_vectors')) writes.push(args)
      return { rows: [] }
    }, release: () => {} }
    const adapter = { engine: 'postgres', requirePostgres: () => ({ connect: async () => client }) } as any
    await syncMarkdownDocs({ getAdapter: () => adapter, getSqliteDb: () => { throw new Error('no SQLite') },
      semantic: { enabled: false } as any, logEvent: () => {}, formatErrorMessage: String },
    [{ path: 'memory/loop/a.md', scope: 'workspace', projectPath: '/fixture', content, updatedAt: at }])
    assert.equal(writes.length, content === 'exact A' ? 1 : 0)
    if (writes.length) assert.deepEqual(writes[0].slice(0, 4), [7, 'strict-fixture', 3, '[2,1,0]'])
  }
})
test('PostgreSQL strict writer locks product sync, binds exact content row, commits or rolls back and releases (injected)', async () => {
  for (const changed of [false, true]) {
    const calls: Array<{ sql: string; args: unknown[] }> = []
    let released = false
    const at = new Date('2026-10-18T12:00:00.000Z')
    const client = { query: async (sql: string, args: unknown[] = []) => {
      calls.push({ sql, args })
      return { rows: sql.includes('FOR UPDATE') ? [{ id: 9, content: changed ? 'foreign' : 'exact', updatedAt: at }] : [] }
    }, release: () => { released = true } }
    const adapter = { engine: 'postgres', requirePostgres: () => ({ connect: async () => client }) } as any
    const request = { path: 'memory/loop/a.md', projectPath: '/fixture', digest: digest('exact'), model: 'strict-fixture', dims: 3, vector: [2, 1, 0] }
    if (changed) await assert.rejects(writeMemoryLoopVector(adapter, request), /CONTENT_CHANGED/)
    else await writeMemoryLoopVector(adapter, request)
    assert.deepEqual(calls[1].args, [hashMemoryDocSyncLockKey()])
    assert.deepEqual(calls.find(c => c.sql.includes('FOR UPDATE'))?.args, [request.path, request.projectPath])
    const write = calls.find(c => c.sql.includes('INSERT INTO memory_doc_vectors'))
    if (changed) assert.equal(write, undefined)
    else assert.deepEqual(write?.args, [9, 'strict-fixture', 3, '[2,1,0]', at])
    assert.equal(calls.at(-1)?.sql, changed ? 'ROLLBACK' : 'COMMIT')
    assert.equal(released, true)
  }
})
