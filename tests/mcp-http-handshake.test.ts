import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { CODORQ_VERSION } from '../src/version.js'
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

test('mcp-http handshake softening', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  const dataDir = mkdtempSync(join(tmpdir(), 'mcp-http-handshake-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')

  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir, longTermMemoryPath },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )

  try {
    // 1. POST without session id and without initialize body (Gemini CLI pre-initialize probe)
    // EXPECT: 200 OK with capability hint
    const probeResponse = await fetch(`http://${runtime.host}:${runtime.port}${runtime.path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'ping' // or anything non-initialize
      })
    })

    // CURRENT BEHAVIOR: 200 OK with capability hint
    assert.equal(probeResponse.status, 200, 'Handshake softened: POST probe returns 200')
    const probeBody = await probeResponse.json()
    assert.equal(probeBody.jsonrpc, '2.0')
    assert.equal(probeBody.result.status, 'ready_for_initialize')
    assert.equal(probeBody.result.version, CODORQ_VERSION, 'the pre-initialize probe reports the release version')

    const healthResponse = await fetch(`http://${runtime.host}:${runtime.port}/health`)
    assert.equal(healthResponse.status, 200)
    const healthBody = await healthResponse.json()
    assert.equal(healthBody.name, 'codorq')
    assert.equal(healthBody.version, CODORQ_VERSION, 'the health endpoint reports the release version')

    // 2. GET without session id
    // EXPECT: 200 OK with server info
    const getResponse = await fetch(`http://${runtime.host}:${runtime.port}${runtime.path}`, {
      method: 'GET'
    })
    assert.equal(getResponse.status, 200, 'Handshake softened: GET probe returns 200')
    const getBody = await getResponse.json()
    assert.equal(getBody.status, 'running')

    // 3. Unknown session IDs are now restored after runtime restarts instead of rejected.
    const badSessionResponse = await fetch(`http://${runtime.host}:${runtime.port}${runtime.path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'non-existent-session'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'ping'
      })
    })
    assert.equal(badSessionResponse.status, 200)
    const badSessionBody = await badSessionResponse.text()
    assert.match(badSessionBody, /pong|result/)

  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

