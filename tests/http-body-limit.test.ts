import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MAX_JSON_BODY_BYTES, PayloadTooLargeError, readBodyWithinLimit } from '../src/http/body-limit.js'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb, partialMemoryConfig } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { IncomingMessage } from 'node:http'

function fakeRequest(input: { contentLength?: number; chunks: Buffer[] }): IncomingMessage {
  const headers: Record<string, string> = {}
  if (input.contentLength !== undefined) headers['content-length'] = String(input.contentLength)
  const readable = Readable.from(input.chunks) as unknown as IncomingMessage
  Object.assign(readable, { headers })
  return readable
}

function rawPost(input: {
  port: number
  path: string
  totalBytes?: number
  body?: string
  headers?: Record<string, string>
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false
    let responded = false
    const settle = (outcome: { status: number; body: string } | Error) => {
      if (settled) return
      settled = true
      if (outcome instanceof Error) reject(outcome)
      else resolve(outcome)
    }
    const req = request(
      {
        host: '127.0.0.1',
        port: input.port,
        path: input.path,
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', ...input.headers }
      },
      (res) => {
        responded = true
        const parts: Buffer[] = []
        const finish = () => {
          settle({ status: res.statusCode || 0, body: Buffer.concat(parts).toString('utf8') })
          req.destroy()
        }
        res.on('data', (part) => parts.push(part))
        res.on('end', finish)
        res.on('close', finish)
        res.on('error', finish)
      }
    )
    req.on('error', (error) => {
      if (!responded) settle(error)
    })
    req.on('socket', (socket) => {
      socket.on('error', () => {})
    })
    if (input.body !== undefined) {
      req.end(input.body)
      return
    }
    const total = input.totalBytes ?? 0
    const chunk = Buffer.alloc(64 * 1024, 0x61)
    let written = 0
    const writeMore = () => {
      while (written < total) {
        written += chunk.length
        if (!req.write(chunk)) {
          req.once('drain', writeMore)
          return
        }
      }
      req.end()
    }
    writeMore()
  })
}

test('readBodyWithinLimit rejects oversized Content-Length before reading any chunk', async () => {
  let read = false
  const source = async function* () {
    read = true
    yield Buffer.from('x')
  }
  const req = Readable.from(source()) as unknown as IncomingMessage
  Object.assign(req, { headers: { 'content-length': String(MAX_JSON_BODY_BYTES + 1) } })
  await assert.rejects(() => readBodyWithinLimit(req), PayloadTooLargeError)
  assert.equal(read, false)
})

test('readBodyWithinLimit aborts chunked bodies once cumulative bytes exceed the cap', async () => {
  const chunk = Buffer.alloc(1024 * 1024, 0x61)
  const chunks = Array.from({ length: 11 }, () => chunk)
  await assert.rejects(() => readBodyWithinLimit(fakeRequest({ chunks })), PayloadTooLargeError)
})

test('readBodyWithinLimit passes small bodies through unchanged', async () => {
  const body = Buffer.from(JSON.stringify({ ok: true }))
  const chunks = await readBodyWithinLimit(fakeRequest({ contentLength: body.length, chunks: [body] }))
  assert.equal(Buffer.concat(chunks).toString('utf8'), '{"ok":true}')
})

test('web server maps oversized JSON bodies to HTTP 413 and still parses valid bodies', async () => {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })

  try {
    const declared = await rawPost({
      port: runtime.port,
      path: '/api/operator-actions/resolve',
      totalBytes: 11 * 1024 * 1024,
      headers: { 'content-length': String(11 * 1024 * 1024) }
    })
    assert.equal(declared.status, 413)
    assert.match(declared.body, /byte limit/)

    const chunked = await rawPost({
      port: runtime.port,
      path: '/api/operator-actions/resolve',
      totalBytes: 11 * 1024 * 1024
    })
    assert.equal(chunked.status, 413)
    assert.match(chunked.body, /byte limit/)

    const valid = await rawPost({
      port: runtime.port,
      path: '/api/operator-actions/resolve',
      body: JSON.stringify({})
    })
    assert.equal(valid.status, 400)
    assert.match(JSON.parse(valid.body).error, /approvalId and status are required/)
  } finally {
    await runtime.close()
    await db.close()
  }
})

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

test('mcp http server maps oversized JSON bodies to HTTP 413 without crashing', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  const dataDir = mkdtempSync(join(tmpdir(), 'mcp-body-cap-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')

  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir, longTermMemoryPath },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )

  try {
    const declared = await rawPost({
      port: runtime.port,
      path: runtime.path,
      totalBytes: 11 * 1024 * 1024,
      headers: { 'content-length': String(11 * 1024 * 1024) }
    })
    assert.equal(declared.status, 413)
    const declaredBody = JSON.parse(declared.body)
    assert.equal(declaredBody.jsonrpc, '2.0')
    assert.equal(declaredBody.error.code, -32600)
    assert.match(declaredBody.error.message, /byte limit/)

    const chunked = await rawPost({
      port: runtime.port,
      path: runtime.path,
      totalBytes: 11 * 1024 * 1024
    })
    assert.equal(chunked.status, 413)
    assert.equal(JSON.parse(chunked.body).error.code, -32600)

    const probe = await rawPost({
      port: runtime.port,
      path: runtime.path,
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' })
    })
    assert.equal(probe.status, 200)
    const probeBody = JSON.parse(probe.body)
    assert.equal(probeBody.result.status, 'ready_for_initialize')
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
