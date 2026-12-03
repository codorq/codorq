import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function createFixture() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  const dataDir = mkdtempSync(join(tmpdir(), 'memorybridge-http-close-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')

  return { db, service, paths: { dataDir, memoryDir, longTermMemoryPath } }
}

async function initialize(runtime: Awaited<ReturnType<typeof startMcpHttpServer>>) {
  const initResponse = await fetch(`http://${runtime.host}:${runtime.port}${runtime.path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: {
          name: 'test-client',
          version: '1.0.0'
        }
      }
    })
  })

  assert.equal(initResponse.status, 200)
  const sessionId = initResponse.headers.get('mcp-session-id')
  assert.ok(sessionId)
  await initResponse.text()
  return sessionId
}

test('mcp-http session close does not recurse on transport onclose', async () => {
  const { db, service, paths } = await createFixture()
  const runtime = await startMcpHttpServer(service, paths, { host: '127.0.0.1', port: 0 })

  try {
    const sessionId = await initialize(runtime)
    const deleteResponse = await fetch(`http://${runtime.host}:${runtime.port}${runtime.path}`, {
      method: 'DELETE',
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': sessionId,
        'mcp-protocol-version': '2024-11-05'
      }
    })
    assert.equal(deleteResponse.status, 200)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(paths.dataDir, { recursive: true, force: true })
  }
})

test('MCP shutdown drains the listener and reports a failed session transport close', async (t) => {
  const { db, service, paths } = await createFixture()
  const runtime = await startMcpHttpServer(service, paths, { host: '127.0.0.1', port: 0 })
  const failure = new Error('synthetic MCP transport close failure')

  try {
    await initialize(runtime)
    const originalClose = StreamableHTTPServerTransport.prototype.close
    const transportClose = t.mock.method(StreamableHTTPServerTransport.prototype, 'close', async function (this: StreamableHTTPServerTransport) {
      await originalClose.call(this)
      throw failure
    })
    await assert.rejects(runtime.close(), (error: unknown) =>
      error instanceof AggregateError && error.errors.includes(failure)
    )
    assert.ok(transportClose.mock.callCount() > 0)
    await assert.rejects(fetch(`http://127.0.0.1:${runtime.port}/health`))
  } finally {
    await runtime.close().catch(() => undefined)
    await db.close()
    rmSync(paths.dataDir, { recursive: true, force: true })
  }
})

test('MCP listen failure releases the watcher and process listeners', async (t) => {
  const { db, service, paths } = await createFixture()
  const blocker = createServer()
  blocker.listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  const address = blocker.address()
  assert.ok(address && typeof address === 'object')

  const getProcessListeners = () => [
    process.listeners('exit'),
    process.listeners('SIGINT'),
    process.listeners('SIGTERM')
  ]
  const existingListeners = getProcessListeners()
  const set = t.mock.method(globalThis, 'setInterval')
  const clear = t.mock.method(globalThis, 'clearInterval')

  try {
    await assert.rejects(startMcpHttpServer(service, paths, {
      host: '127.0.0.1',
      port: address.port,
      watcher: { enabled: true, debounceMs: 20, pollMs: 25_000 }
    }), { code: 'EADDRINUSE' })
    assert.deepEqual(getProcessListeners(), existingListeners)
    const poll = set.mock.calls.find(call => call.arguments[1] === 25_000)?.result
    assert.ok(poll)
    assert.ok(clear.mock.calls.some(call => call.arguments[0] === poll))
  } finally {
    await new Promise<void>((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()))
    await db.close()
    rmSync(paths.dataDir, { recursive: true, force: true })
  }
})
