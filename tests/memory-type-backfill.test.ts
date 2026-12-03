process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import { backfillUntypedMemoryType, inferMemoryTypeFromDocMeta } from '../src/core/memory.js'

function seed(sqlite: any, rows: Array<{ path: string; scope: string; memoryType?: string | null }>) {
  const stmt = sqlite.prepare(
    `INSERT INTO memory_docs (path, scope, content, updated_at, memory_type) VALUES (?, ?, ?, ?, ?)`
  )
  for (const row of rows) {
    stmt.run(row.path, row.scope, `content for ${row.path}`, '2026-01-01T00:00:00.000Z', row.memoryType ?? null)
  }
}

test('inferMemoryTypeFromDocMeta maps each scope to its documented memory type', () => {
  assert.equal(inferMemoryTypeFromDocMeta('preferences'), 'preference')
  assert.equal(inferMemoryTypeFromDocMeta('lessons'), 'lesson')
  assert.equal(inferMemoryTypeFromDocMeta('insights'), 'insight')
  assert.equal(inferMemoryTypeFromDocMeta('collaboration'), 'status')
  assert.equal(inferMemoryTypeFromDocMeta('session'), 'session')
  assert.equal(inferMemoryTypeFromDocMeta('task'), 'task')
  assert.equal(inferMemoryTypeFromDocMeta('global'), 'note')
  assert.equal(inferMemoryTypeFromDocMeta('family'), 'note')
  assert.equal(inferMemoryTypeFromDocMeta('workspace'), 'note')
  assert.equal(inferMemoryTypeFromDocMeta('repo'), 'note')
  assert.equal(inferMemoryTypeFromDocMeta('not-a-scope'), undefined)
})

test('backfillUntypedMemoryType dry-run (default) reports counts and mutates nothing', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    seed(sqlite, [
      { path: 'p/pref', scope: 'preferences' },
      { path: 'p/lesson', scope: 'lessons' },
      { path: 'p/global', scope: 'global' },
      { path: 'p/workspace', scope: 'workspace' },
      { path: 'p/bogus', scope: 'totally-unknown-scope' },
      { path: 'p/typed', scope: 'preferences', memoryType: 'preference' }
    ])

    const report = await backfillUntypedMemoryType(db.getAdapter())

    assert.equal(report.dryRun, true)
    assert.equal(report.totalUntyped, 5, 'counts the 5 untyped rows, not the pre-typed one')
    assert.equal(report.unresolved, 1, 'the unknown-scope row is unresolved')
    assert.equal(report.applied, 0, 'dry run applies nothing')
    assert.equal(report.inferredByType.preference, 1)
    assert.equal(report.inferredByType.lesson, 1)
    assert.equal(report.inferredByType.note, 2, 'global + workspace both infer note')

    const stillUntyped = sqlite.prepare(`SELECT COUNT(*) AS c FROM memory_docs WHERE memory_type IS NULL`).get() as { c: number }
    assert.equal(stillUntyped.c, 5, 'dry run leaves every untyped row untouched')
  } finally {
    await db.close()
  }
})

test('backfillUntypedMemoryType --confirm applies inferred types, leaving unresolved and already-typed rows untouched', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    seed(sqlite, [
      { path: 'p/pref', scope: 'preferences' },
      { path: 'p/global', scope: 'global' },
      { path: 'p/bogus', scope: 'totally-unknown-scope' },
      { path: 'p/typed', scope: 'lessons', memoryType: 'lesson' }
    ])

    const report = await backfillUntypedMemoryType(db.getAdapter(), { confirm: true })

    assert.equal(report.dryRun, false)
    assert.equal(report.applied, 2, 'only the two resolvable untyped rows are updated')
    assert.equal(report.unresolved, 1)

    const typeOf = (path: string) =>
      (sqlite.prepare(`SELECT memory_type FROM memory_docs WHERE path = ?`).get(path) as { memory_type: string | null }).memory_type
    assert.equal(typeOf('p/pref'), 'preference')
    assert.equal(typeOf('p/global'), 'note')
    assert.equal(typeOf('p/bogus'), null, 'unresolved row stays untyped')
    assert.equal(typeOf('p/typed'), 'lesson', 'already-typed row is not overwritten')
  } finally {
    await db.close()
  }
})
