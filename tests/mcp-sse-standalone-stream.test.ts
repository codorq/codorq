import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

const semanticDisabled = {
  enabled: false,
  provider: 'local-hash' as const,
  model: 'test',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function withRuntime<T>(fn: (base: URL) => Promise<T>, sseKeepAliveMs?: number): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-sse-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health', sseKeepAliveMs }
  )
  try {
    return await fn(new URL(`http://${runtime.host}:${runtime.port}${runtime.path}`))
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function post(base: URL, body: unknown, sessionId?: string): Promise<{ status: number; sessionId: string | null }> {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': '2025-06-18' } : {})
    },
    body: JSON.stringify(body)
  })
  await res.text()
  return { status: res.status, sessionId: res.headers.get('mcp-session-id') }
}

// Opens the standalone GET SSE stream and resolves with the status and the raw request once the
// response headers arrive, leaving the stream open.
function openGet(base: URL, sessionId: string): Promise<{ status: number; request: http.ClientRequest; response: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const request = http.request(base, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': '2025-06-18' }
    }, (response) => resolve({ status: response.statusCode ?? 0, request, response }))
    request.on('error', reject)
    request.end()
  })
}

async function initializedSession(base: URL): Promise<string> {
  const init = await post(base, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sse-probe', version: '1' } }
  })
  assert.equal(init.status, 200)
  assert.ok(init.sessionId)
  assert.equal((await post(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, init.sessionId!)).status, 202)
  return init.sessionId!
}

// Task f97d174c: the Claude Code client aborts a standalone stream that stays silent for about six
// minutes and later opens a new, unbound MCP session. The server keeps the stream active.
test('an idle standalone SSE stream carries keepalive comments until it closes', async () => {
  await withRuntime(async (base) => {
    const sessionId = await initializedSession(base)
    const stream = await openGet(base, sessionId)
    assert.equal(stream.status, 200)
    let received = ''
    stream.response.setEncoding('utf8')
    stream.response.on('data', (chunk: string) => { received += chunk })
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.match(received, /^: keepalive$/m, 'a silent stream receives keepalive comments')
    stream.request.destroy()
    stream.response.destroy()
    await new Promise((resolve) => setTimeout(resolve, 150))
    // The reopened stream proves the closed one released its slot and its keepalive timer.
    const reopened = await openGet(base, sessionId)
    reopened.request.destroy()
    assert.equal(reopened.status, 200)
  }, 40)
})

test('a dropped standalone SSE stream can be reopened on the same session', async () => {
  await withRuntime(async (base) => {
    const init = await post(base, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sse-probe', version: '1' } }
    })
    assert.equal(init.status, 200)
    const sessionId = init.sessionId!
    assert.ok(sessionId)
    assert.equal((await post(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).status, 202)

    const first = await openGet(base, sessionId)
    assert.equal(first.status, 200, 'the first standalone stream opens')
    // The client side gives up on an idle stream (for example a body timeout) and drops the socket.
    first.request.destroy()
    first.response.destroy()
    await new Promise((resolve) => setTimeout(resolve, 200))

    const second = await openGet(base, sessionId)
    second.request.destroy()
    assert.equal(second.status, 200, 'the reconnecting client must not be refused 409 for its own dead stream')
  })
})
