import test from 'node:test'
import assert from 'node:assert/strict'
import type pg from 'pg'
import { SqliteAdapter } from '../src/db/adapters/sqlite.js'
import { PostgresAdapter } from '../src/db/adapters/postgres.js'

test('SqliteAdapter.searchMemoryDocsFullText returns matching docs via fts5 with rank populated', async () => {
  const adapter = new SqliteAdapter(':memory:')
  await adapter.init()
  const db = adapter.requireSqlite()
  const now = new Date().toISOString()
  const insert = db.prepare(
    `
    INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, memory_type, topic, archived)
    VALUES (?, ?, NULL, ?, ?, 'public', 0, NULL, NULL, 0)
    `
  )
  insert.run('memory/alpha.md', 'global', 'alpha signal lorem', now)
  insert.run('memory/beta.md', 'global', 'beta noise baseline', now)
  db.exec(`
    INSERT INTO memory_docs_fts (rowid, path, content)
    SELECT id, path, content FROM memory_docs
  `)

  const rows = await adapter.searchMemoryDocsFullText({
    terms: ['alpha'],
    filters: {},
    limit: 10
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0].path, 'memory/alpha.md')
  assert.equal(rows[0].scope, 'global')
  assert.equal(typeof rows[0].rank, 'number')
  assert.ok(rows[0].rank < 0, 'bm25 rank is negative for matches')
  await adapter.close()
})

test('SqliteAdapter.searchMemoryDocsFullText honors filter object', async () => {
  const adapter = new SqliteAdapter(':memory:')
  await adapter.init()
  const db = adapter.requireSqlite()
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO dream_runs (id, status, started_at, input_session_count, input_candidate_count, output_candidate_count)
    VALUES ('distill-run-1', 'completed', ?, 0, 0, 0)
  `).run(now)
  const insert = db.prepare(
    `
    INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, memory_type, topic, archived, dream_run_id)
    VALUES (?, ?, NULL, ?, ?, ?, 0, NULL, NULL, ?, ?)
    `
  )
  insert.run('memory/scope-a.md', 'global', 'gamma rare', now, 'public', 0, null)
  insert.run('memory/scope-b.md', 'preferences', 'gamma rare', now, 'public', 0, null)
  insert.run('memory/archived.md', 'global', 'gamma rare', now, 'public', 1, null)
  insert.run('memory/confidential.md', 'global', 'gamma rare', now, 'confidential', 0, null)
  insert.run('memory/distilled.md', 'global', 'gamma rare', now, 'public', 0, 'distill-run-1')
  db.exec(`
    INSERT INTO memory_docs_fts (rowid, path, content)
    SELECT id, path, content FROM memory_docs
  `)

  const scoped = await adapter.searchMemoryDocsFullText({
    terms: ['gamma'],
    filters: { scope: 'preferences' },
    limit: 10
  })
  assert.deepEqual(
    scoped.map((r) => r.path),
    ['memory/scope-b.md']
  )

  const unarchived = await adapter.searchMemoryDocsFullText({
    terms: ['gamma'],
    filters: { scope: 'global' },
    limit: 10
  })
  assert.ok(!unarchived.some((r) => r.path === 'memory/archived.md'), 'archived excluded by default')

  const publicOnly = await adapter.searchMemoryDocsFullText({
    terms: ['gamma'],
    filters: { scope: 'global', sensitivity: 'public' },
    limit: 10
  })
  assert.ok(!publicOnly.some((r) => r.path === 'memory/confidential.md'), 'public sensitivity excludes confidential')

  const withSensitive = await adapter.searchMemoryDocsFullText({
    terms: ['gamma'],
    filters: { scope: 'global', sensitivity: 'confidential' },
    limit: 10
  })
  assert.ok(withSensitive.some((r) => r.path === 'memory/confidential.md'), 'confidential sensitivity includes confidential')

  const includeArchived = await adapter.searchMemoryDocsFullText({
    terms: ['gamma'],
    filters: { scope: 'global', includeArchived: true },
    limit: 10
  })
  assert.ok(includeArchived.some((r) => r.path === 'memory/archived.md'), 'includeArchived=true returns archived rows')

  const excludeDistill = await adapter.searchMemoryDocsFullText({
    terms: ['gamma'],
    filters: { scope: 'global', excludeDistill: true },
    limit: 10
  })
  assert.ok(!excludeDistill.some((r) => r.path === 'memory/distilled.md'), 'excludeDistill=true excludes distill-derived rows')
  await adapter.close()
})

test('PostgresAdapter.searchMemoryDocsFullText uses plainto_tsquery with inverted ts_rank_cd', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = []
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values })
      return {
        rows: [
          {
            path: 'memory/alpha.md',
            scope: 'global',
            projectPath: null,
            updatedAt: '2026-04-21T00:00:00.000Z',
            content: 'alpha signal',
            sensitivity: 'public',
            importance: 0,
            archived: 0,
            accessCount: 0,
            key: null,
            supersedesId: null,
            memoryType: null,
            topic: null,
            sourceType: null,
            sourceId: null,
            sourcePath: null,
            sourceLine: null,
            confidence: null,
            rank: -0.4
          }
        ],
        rowCount: 1
      }
    }
  } as unknown as pg.Pool

  const adapter = buildStubPostgresAdapter(fakePool, 'simple')
  const rows = await adapter.searchMemoryDocsFullText({
    terms: ['alpha'],
    filters: { scope: 'global', excludeDistill: true },
    limit: 25
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0].path, 'memory/alpha.md')
  assert.equal(rows[0].rank, -0.4, 'Postgres rank is negated to match SQLite lower=better')

  const sentQuery = captured[0]
  assert.ok(sentQuery, 'expected the SQL query to be issued')
  assert.ok(
    /plainto_tsquery\(\$1,\s*\$2\)/.test(sentQuery.text),
    'expected plainto_tsquery with fts config as $1 and term as $2'
  )
  assert.ok(
    /-\(ts_rank_cd\(/.test(sentQuery.text),
    'expected rank to be inverted via -(ts_rank_cd(...))'
  )
  assert.ok(
    /content_search_vector\s+@@\s+plainto_tsquery/.test(sentQuery.text),
    'expected tsvector @@ plainto_tsquery match'
  )
  assert.ok(
    /d\.dream_run_id IS NULL/.test(sentQuery.text),
    'expected excludeDistill to filter distill-derived rows'
  )
  assert.equal(sentQuery.values[0], 'simple', 'fts config param passed through')
  assert.equal(sentQuery.values[1], 'alpha', 'term param passed through')
  assert.equal(sentQuery.values[2], 'global', 'scope filter param passed through')
  assert.equal(sentQuery.values[sentQuery.values.length - 1], 25, 'limit is the last param')
})

test('PostgresAdapter builds OR-composed query for multiple terms', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = []
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values })
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const adapter = buildStubPostgresAdapter(fakePool, 'english')
  await adapter.searchMemoryDocsFullText({
    terms: ['foo', 'bar'],
    filters: {},
    limit: 50
  })

  const sql = captured[0]?.text ?? ''
  assert.ok(/plainto_tsquery\(\$1,\s*\$2\)/.test(sql))
  assert.ok(/plainto_tsquery\(\$1,\s*\$3\)/.test(sql))
  assert.ok(/OR\s+d\.content_search_vector\s+@@\s+plainto_tsquery/.test(sql), 'terms ORed in WHERE')
  assert.ok(/ts_rank_cd\(.*\)\s*\+\s*ts_rank_cd\(/.test(sql), 'ranks summed across terms')
  assert.equal(captured[0].values[0], 'english')
  assert.equal(captured[0].values[1], 'foo')
  assert.equal(captured[0].values[2], 'bar')
})

test('PostgresAdapter falls back to ILIKE when tsquery throws', async () => {
  let call = 0
  const captured: Array<{ text: string; values: unknown[] }> = []
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values })
      call += 1
      if (call === 1) {
        throw new Error('simulated tsquery failure')
      }
      return {
        rows: [
          {
            path: 'memory/fb.md',
            scope: 'global',
            projectPath: null,
            updatedAt: '2026-04-21T00:00:00.000Z',
            content: 'fallback content',
            sensitivity: 'public',
            importance: 0,
            archived: 0,
            accessCount: 0,
            key: null,
            supersedesId: null,
            memoryType: null,
            topic: null,
            sourceType: null,
            sourceId: null,
            sourcePath: null,
            sourceLine: null,
            confidence: null,
            rank: 0
          }
        ],
        rowCount: 1
      }
    }
  } as unknown as pg.Pool

  const adapter = buildStubPostgresAdapter(fakePool, 'simple')
  const rows = await adapter.searchMemoryDocsFullText({
    terms: ['anything'],
    filters: {},
    limit: 10
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].path, 'memory/fb.md')
  const fallbackSql = captured[1]?.text ?? ''
  assert.ok(/ILIKE/.test(fallbackSql), 'fallback uses ILIKE')
})

function buildStubPostgresAdapter(pool: pg.Pool, ftsConfig: string): PostgresAdapter {
  const adapter = Object.create(PostgresAdapter.prototype) as PostgresAdapter
  Object.assign(adapter, {
    engine: 'postgres',
    pool,
    ftsConfig
  })
  return adapter
}
