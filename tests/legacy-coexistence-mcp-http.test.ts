import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { fakeDatabase, installation } from './support/legacy-coexistence-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// `up`'s MCP listener in explicit coexistence mode: every session runs on the fenced legacy
// transport, nothing is served before an initialize, unknown transport ids are not restored,
// and the mode is only reachable through the option `up` sets after its core assembly.
// SQLite service for handlers, fake fence SQL, one ephemeral 127.0.0.1 listener.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

async function coexistenceRuntime() {
  const { dataDir } = installation()
  const db = fakeDatabase()
  const memory = await createTestMemoryDb()
  const service = new MemoryService(memory, { redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
  const runtime = await startMcpHttpServer(service, { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') }, {
    host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health', legacyCoexistence: { adapter: db.adapter }
  })
  const url = `http://${runtime.host}:${runtime.port}${runtime.path}`
  return { db, url, close: async () => { await runtime.close(); await memory.close?.() } }
}

const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const initializeBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })

test('coexistence: an initialize opens a fenced session; its tools/list is served under the fence', async () => {
  const r = await coexistenceRuntime()
  try {
    const init = await fetch(r.url, { method: 'POST', headers, body: initializeBody })
    assert.equal(init.status, 200)
    const session = init.headers.get('mcp-session-id')
    assert.ok(session)
    assert.equal(init.headers.get('cache-control'), 'no-store, private', 'served by the guarded transport')
    await init.text()
    const list = await fetch(r.url, { method: 'POST', headers: { ...headers, 'mcp-session-id': session!, 'mcp-protocol-version': '2025-03-26' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })
    assert.equal(list.status, 200)
    assert.match(await list.text(), /workspace_my_work/)
    assert.ok(r.db.state.fences >= 4, 'pre-check and output fences ran for both requests')
  } finally { await r.close() }
})

test('coexistence: no unfenced probe softening, no restore of unknown ids, no query string', async () => {
  const r = await coexistenceRuntime()
  try {
    const probe = await fetch(r.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }) })
    assert.equal(probe.status, 400)
    assert.deepEqual(await probe.json(), { ok: false, error: 'core_credential_required' })
    const idle = await fetch(r.url)
    assert.equal(idle.status, 400)
    await idle.text()
    const unknown = await fetch(r.url, { method: 'POST', headers: { ...headers, 'mcp-session-id': 'restored-elsewhere' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) })
    assert.equal(unknown.status, 404)
    await unknown.text()
    const queried = await fetch(`${r.url}?profile=legacy-full`, { method: 'POST', headers, body: initializeBody }).then(res => res.text().then(() => res.status), () => 'destroyed')
    assert.equal(queried, 'destroyed', 'the guarded transport refuses a URL other than its endpoint')
    assert.equal(r.db.state.fences, 0, 'refused before any fence or session')
  } finally { await r.close() }
})

test('static: binding persistence is fatal only under a marker, decided per call', () => {
  const source = readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8')
  const failure = source.slice(source.indexOf("'transport-binding-persist-failed'"))
  const block = failure.slice(0, failure.indexOf('\n    }\n'))
  assert.match(block, /try \{ assertNoCoreReaderMarker\(paths\.dataDir\) \} catch \{ throw error \}/)
})
