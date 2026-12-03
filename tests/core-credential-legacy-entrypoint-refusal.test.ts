import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer, startMcpServer, guardStdioAgainstReaderMarker } from '../src/mcp/server.js'
import { assertNoCoreReaderMarker } from '../src/core/credentials/activation.js'
import { createPrivateDirectory, writePrivateCredential } from '../src/core/credentials/private-files.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// Standalone `mcp` (stdio) and `mcp-http` have no fenced legacy transport, so an installation
// carrying any core reader marker, a valid coexistence marker included, must refuse instead of
// serving legacy traffic unfenced. No credential, PostgreSQL or shared state is used.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

const COEXISTENCE_MARKER = { format: 1, minimumReader: 1, requireCredentials: false, installationId: 'installation-entry', hostFenceFile: '/nonexistent/generation.json' }

function paths() {
  const dataDir = mkdtempSync(join(tmpdir(), 'legacy-entry-'))
  return { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') }
}

function writeMarker(dataDir: string) {
  createPrivateDirectory(join(dataDir, 'core-auth'))
  writePrivateCredential(join(dataDir, 'core-auth', 'reader.json'), COEXISTENCE_MARKER)
}

const untouchedService = () => new Proxy({}, { get() { throw new Error('service_touched') } }) as unknown as MemoryService

test('no marker passes; any marker, or an unreadable marker location, refuses', () => {
  const clean = paths()
  assertNoCoreReaderMarker(clean.dataDir)

  const marked = paths()
  writeMarker(marked.dataDir)
  assert.throws(() => assertNoCoreReaderMarker(marked.dataDir), /credential_feature_incomplete/)

  const sealed = paths()
  createPrivateDirectory(join(sealed.dataDir, 'core-auth'))
  chmodSync(join(sealed.dataDir, 'core-auth'), 0o000)
  try {
    assert.throws(() => assertNoCoreReaderMarker(sealed.dataDir), /credential_feature_incomplete/)
  } finally { chmodSync(join(sealed.dataDir, 'core-auth'), 0o700) }
})

test('stdio mcp refuses a marked installation before touching the service or stdio', async () => {
  const p = paths()
  writeMarker(p.dataDir)
  await assert.rejects(startMcpServer(untouchedService(), p), /credential_feature_incomplete/)
})

test('stdio guard closes the transport instead of dispatching once a marker appears', async () => {
  const p = paths()
  const dispatched: unknown[] = []
  let closed = 0
  const transport = {
    onmessage: (message: unknown) => { dispatched.push(message) },
    close: async () => { closed++ }
  }
  guardStdioAgainstReaderMarker(transport as never, p.dataDir)
  transport.onmessage({ jsonrpc: '2.0', id: 1, method: 'ping' })
  writeMarker(p.dataDir)
  transport.onmessage({ jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.equal(dispatched.length, 1)
  assert.equal(closed, 1)
})

test('mcp-http refuses a marked installation at startup without a listener', async () => {
  const p = paths()
  writeMarker(p.dataDir)
  await assert.rejects(startMcpHttpServer(untouchedService(), p, { host: '127.0.0.1', port: 0 }), /credential_feature_incomplete/)
})

test('mcp-http refuses every MCP request once a marker appears after startup', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
  const p = paths()
  const runtime = await startMcpHttpServer(service, p, { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' })
  try {
    const url = `http://${runtime.host}:${runtime.port}${runtime.path}`
    const initialize = () => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'refusal-test', version: '1' } } })
    })
    const before = await initialize()
    assert.equal(before.status, 200)
    await before.body?.cancel()

    writeMarker(p.dataDir)
    const after = await initialize()
    assert.equal(after.status, 503)
    assert.deepEqual(await after.json(), { ok: false, error: 'credential_feature_incomplete' })
    const get = await fetch(url, { headers: { 'mcp-session-id': 'any' } })
    assert.equal(get.status, 503)
    await get.body?.cancel()
  } finally {
    await runtime.close()
    await db.close?.()
  }
})
