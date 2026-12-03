import test from 'node:test'
import assert from 'node:assert/strict'
import { embedLoopOllama } from '../src/semantic/memory-loop-provider.js'
import { searchMemoryLoop, postgresMemoryDocVectorStore, type MemoryLoopVectorConfig } from '../src/core/memory-loop-search.js'
import { PostgresAdapter } from '../src/db/adapters/postgres.js'

const config = { endpoint: 'http://127.0.0.1:11537/api/embed', model: 'fixture-model', nativeDims: 3, timeoutMs: 100 }
test('modern strict Ollama request preserves native vector and disables input truncation', async () => {
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(String(url), config.endpoint)
    assert.equal(init?.redirect, 'error')
    assert.deepEqual(JSON.parse(String(init?.body)), { model: config.model, input: 'Slovenian/code input', truncate: false })
    return new Response(JSON.stringify({ model: config.model, embeddings: [[2, 1, 0]] }))
  }
  assert.deepEqual(await embedLoopOllama('Slovenian/code input', config, fetcher), [2, 1, 0])
})
test('strict provider rejects missing model/service, malformed output, alias and wrong dimensions without retry/fallback', async () => {
  for (const result of [
    () => new Response('missing model', { status: 404 }),
    () => new Response('unavailable', { status: 503 }),
    () => new Response('bad json'),
    () => new Response(JSON.stringify({ model: 'wrong-model', embeddings: [[1, 2, 3]] })),
    () => new Response(JSON.stringify({ model: config.model, embeddings: [[1, 2]] })),
    () => new Response(JSON.stringify({ model: config.model, embeddings: [[1, 2, 3, 4]] })),
    () => new Response(JSON.stringify({ model: config.model, embeddings: [[0, 0, 0]] })),
    () => { throw new Error('ECONNREFUSED') }
  ]) {
    let calls = 0
    await assert.rejects(embedLoopOllama('input', config, async () => { calls++; return result() }))
    assert.equal(calls, 1)
  }
  await assert.rejects(embedLoopOllama('input', { ...config, endpoint: 'http://localhost/api/embeddings' }), /EMBED_CONFIG/)
})
test('strict provider aborts its injected request deadline without retry', async () => {
  let calls = 0
  await assert.rejects(embedLoopOllama('input', { ...config, timeoutMs: 1 }, async (_url, init) => {
    calls++
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('owned fixture abort')), { once: true })
    })
  }), /owned fixture abort/)
  assert.equal(calls, 1)
})
const hits = [{ path: 'allowed-a', score: 1, snippet: 'A' }, { path: 'allowed-b', score: 2, snippet: 'B' }]
function vectorConfig(): MemoryLoopVectorConfig {
  return { model: 'fixture', nativeDims: 3, configuredDims: 3, embed: async () => [1, 0, 0],
    store: { search: async r => { assert.deepEqual(r.paths, ['allowed-a', 'allowed-b']); return [...hits] } } }
}
test('three explicit modes share eligible paths; lexical has no provider and hybrid uses both complete arms', async () => {
  let calls = 0
  const lexical = async (_q: string, _p: string, paths: string[]) => { calls++; assert.deepEqual(paths, ['allowed-a', 'allowed-b']); return [...hits] }
  const paths = ['allowed-a', 'allowed-b']
  assert.equal((await searchMemoryLoop(lexical, undefined, 'query', '/ws', 1, paths, 'lexical'))[0].path, 'allowed-b')
  assert.equal((await searchMemoryLoop(lexical, vectorConfig(), 'query', '/ws', 1, paths, 'vector'))[0].path, 'allowed-a')
  assert.equal(calls, 1)
  assert.equal((await searchMemoryLoop(lexical, vectorConfig(), 'query', '/ws', 2, paths, 'hybrid')).length, 2)
  assert.equal(calls, 2)
})
test('strict vector/hybrid refuse config/dimension/provider/store errors before lexical fallback', async () => {
  const paths = ['allowed-a', 'allowed-b']
  const never = async () => { throw new Error('lexical must not run') }
  for (const mode of ['vector', 'hybrid'] as const) {
    await assert.rejects(searchMemoryLoop(never, undefined, 'q', '/ws', 1, paths, mode), /CONFIG_REQUIRED/)
    await assert.rejects(searchMemoryLoop(never, { ...vectorConfig(), configuredDims: 2 }, 'q', '/ws', 1, paths, mode), /CONFIG_REQUIRED/)
    await assert.rejects(searchMemoryLoop(never, { ...vectorConfig(), embed: async () => [1] }, 'q', '/ws', 1, paths, mode), /DIMENSION/)
    await assert.rejects(searchMemoryLoop(never, { ...vectorConfig(), embed: async () => { throw new Error('unavailable') } }, 'q', '/ws', 1, paths, mode), /unavailable/)
    await assert.rejects(searchMemoryLoop(never, { ...vectorConfig(), store: { search: async () => [{ path: 'foreign', score: 1, snippet: '' }] } }, 'q', '/ws', 1, paths, mode), /STORE_SCOPE/)
  }
})
test('pgvector read seam joins actual product documents and binds eligible corpus before database ranking/limit', async () => {
  const calls: Array<{ sql: string; args: unknown[] }> = []
  let storedDims = 3
  const pool = { query: async (sql: string, args: unknown[]) => {
    calls.push({ sql, args })
    if (sql.includes('LEFT JOIN')) return { rows: [{ path: 'allowed-a', model: 'fixture', dims: storedDims, vectorJson: '[1,0,0]', fresh: true }] }
    return { rows: [{ path: 'allowed-a', score: 1, snippet: 'approved' }] }
  } }
  const store = postgresMemoryDocVectorStore({ engine: 'postgres', requirePostgres: () => pool } as any)
  const request = { projectPath: '/ws', paths: ['allowed-a'], model: 'fixture', dims: 3, vector: [1, 0, 0], limit: 1 }
  assert.equal((await store.search(request))[0].path, 'allowed-a')
  assert.match(calls[1].sql, /JOIN memory_doc_vectors v ON v.doc_id = d.id/)
  assert.match(calls[1].sql, /WHERE d.path = ANY\(\$1::text\[\]\).*d.project_path = \$2/)
  assert.match(calls[1].sql, /ORDER BY v.vector_json::vector <=> \$3::vector, d.path LIMIT \$6/)
  assert.deepEqual(calls[1].args, [['allowed-a'], '/ws', '[1,0,0]', 'fixture', 3, 1])
  storedDims = 2
  await assert.rejects(store.search(request), /STORED_VECTOR_STALE_OR_DIMENSION/)
  await assert.rejects(postgresMemoryDocVectorStore({ engine: 'sqlite' } as any).search(request), /BACKEND_REQUIRED/)
})
test('actual PostgreSQL lexical adapter applies bound path allow-list before full-text ranking and limit', async () => {
  for (const paths of [['allowed-a', "quote'bound"], []]) {
    const pool = { query: async (sql: string, args: unknown[]) => {
      assert.match(sql, paths.length ? /d.path IN \(\$3,\$4\)/ : /AND FALSE/)
      assert.ok(sql.indexOf(paths.length ? 'd.path IN' : 'AND FALSE') < sql.indexOf('ORDER BY'))
      for (const path of paths) assert.ok(args.includes(path))
      assert.ok(!sql.includes("quote'bound"), 'path values never interpolated into SQL')
      return { rows: [] }
    } }
    await PostgresAdapter.prototype.searchMemoryDocsFullText.call({ pool, ftsConfig: 'simple' } as any,
      { terms: ['bounded'], filters: { paths, scope: 'workspace' }, limit: 2 })
  }
})
