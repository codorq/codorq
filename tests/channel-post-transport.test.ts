// Fix coverage for task 9b09c79e, finding bc4e4f1a: the resolver-level tests in
// channel-post-fail-closed.test.ts never invoked the actual MCP channel_post tool or the
// POST /api/channels/post web route, so they proved resolveChannelPost's logic but not that the
// two public entry points wire it correctly, write nothing on rejection, or return the documented
// receipt on success. These tests exercise both transports end-to-end against a real channel
// server and a real MemoryService-backed roster.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { startWebServer } from '../src/web/server.js'
import { startChannelServer, readPersistedChannelMessages } from '../src/channel/socket.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'

interface ChannelRuntimeContext {
  historyDir: string
  service: MemoryService
}

async function withChannelEnv<T>(fn: (dataDir: string, socketPath: string, historyDir: string) => Promise<T>): Promise<T> {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-channel-post-transport-'))
  const socketPath = join('/tmp', `cdq-post-${randomUUID()}.sock`)
  const historyDir = join(dataDir, 'channel-events')
  const channelServer = await startChannelServer({ socketPath, historySize: 100, persistenceDir: historyDir })
  const originalSocket = process.env.CODORQ_CHANNEL_SOCKET
  const originalDir = process.env.CODORQ_DIR
  process.env.CODORQ_CHANNEL_SOCKET = socketPath
  process.env.CODORQ_DIR = dataDir
  try {
    return await fn(dataDir, socketPath, historyDir)
  } finally {
    channelServer.close()
    if (originalSocket === undefined) delete process.env.CODORQ_CHANNEL_SOCKET
    else process.env.CODORQ_CHANNEL_SOCKET = originalSocket
    if (originalDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = originalDir
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connection': 'close',
      'Accept': 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await response.text()
  const dataLine = text.startsWith('event: message')
    ? text.split('\n').find((line) => line.startsWith('data: '))
    : undefined
  const json = dataLine ? JSON.parse(dataLine.slice('data: '.length)) : JSON.parse(text)
  return { json, sessionId: response.headers.get('mcp-session-id') || sessionId }
}

function toolPayload(response: Awaited<ReturnType<typeof mcpCall>>) {
  assert.notEqual(response.json.result?.isError, true, response.json.result?.content?.[0]?.text)
  const parsed = JSON.parse(response.json.result.content[0].text)
  return parsed.kind === 'inline' ? parsed.data : parsed
}

async function withMcpTool<T>(fn: (base: string, ctx: ChannelRuntimeContext) => Promise<T>): Promise<T> {
  return withChannelEnv(async (dataDir) => {
    const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
    await db.init()
    const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
    const runtime = await startMcpHttpServer(
      service,
      { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
      { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
    )
    try {
      const historyDir = join(dataDir, 'channel-events')
      return await fn(`http://${runtime.host}:${runtime.port}${runtime.path}`, { historyDir, service })
    } finally {
      await runtime.close()
      await db.close()
    }
  })
}

async function withWebRoute<T>(fn: (base: string, ctx: ChannelRuntimeContext) => Promise<T>): Promise<T> {
  return withChannelEnv(async (dataDir) => {
    const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
    await db.init()
    const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
    const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
    try {
      const historyDir = join(dataDir, 'channel-events')
      return await fn(`http://${runtime.host}:${runtime.port}`, { historyDir, service })
    } finally {
      await runtime.close()
      await db.close()
    }
  })
}

// ── channel_post (MCP tool) ─────────────────────────────────────────────────────────────────

test('channel_post (MCP tool): rejects an unknown agent and writes nothing', async () => {
  await withMcpTool(async (base, { historyDir, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'MCP channel post test', paths: [`/tmp/${workspaceId}`] })

    const initialized = await mcpCall(base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'channel-post-test', version: '1' }
    })
    const sessionId = initialized.sessionId as string

    const badTopic = `workspace/${workspaceId}/agent/does-not-exist`
    const res = await mcpCall(base, sessionId, 2, 'tools/call', {
      name: 'channel_post',
      arguments: { topic: badTopic, message: 'should not land', workspaceId }
    })
    assert.equal(res.json.result?.isError, true)
    assert.match(res.json.result.content[0].text, /channel_post_rejected/)

    const history = readPersistedChannelMessages(historyDir, { workspaceId, topic: badTopic })
    assert.equal(history.messages.length, 0, 'a rejected post must write nothing')
  })
})

test('channel_post (MCP tool): a malformed agent topic is rejected, not silently widened to broadcast', async () => {
  await withMcpTool(async (base, { historyDir, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'MCP channel post test', paths: [`/tmp/${workspaceId}`] })

    const initialized = await mcpCall(base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'channel-post-test', version: '1' }
    })
    const sessionId = initialized.sessionId as string

    const malformedTopic = `workspace/${workspaceId}/agent/`
    const res = await mcpCall(base, sessionId, 2, 'tools/call', {
      name: 'channel_post',
      arguments: { topic: malformedTopic, message: 'should not land', workspaceId }
    })
    assert.equal(res.json.result?.isError, true)
    assert.match(res.json.result.content[0].text, /Malformed agent topic/)

    const history = readPersistedChannelMessages(historyDir, { workspaceId, topic: malformedTopic })
    assert.equal(history.messages.length, 0)
  })
})

test('channel_post (MCP tool): a valid direct agent post persists exactly once with the documented receipt', async () => {
  await withMcpTool(async (base, { historyDir, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'MCP channel post test', paths: [`/tmp/${workspaceId}`] })
    const sessionId = `sess-${randomUUID()}`
    service.upsertSession({ id: sessionId, agent: 'claude' })
    const liveAgent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId })

    const initialized = await mcpCall(base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'channel-post-test', version: '1' }
    })
    const mcpSessionId = initialized.sessionId as string

    const topic = `workspace/${workspaceId}/agent/${liveAgent.id}`
    const res = await mcpCall(base, mcpSessionId, 2, 'tools/call', {
      name: 'channel_post',
      arguments: { topic, message: 'hello agent', workspaceId }
    })
    const data = toolPayload(res)
    assert.equal(data.ok, true)
    assert.equal(typeof data.messageId, 'string')
    assert.equal(data.persisted, true)
    assert.equal(data.workspaceId, workspaceId)
    assert.deepEqual(data.target, {
      type: 'agent',
      agentId: liveAgent.id,
      displayName: liveAgent.displayName,
      liveDeliveryPossible: true
    })
    assert.equal(data.acknowledgedByRecipient, false)

    const history = readPersistedChannelMessages(historyDir, { workspaceId, topic })
    assert.equal(history.messages.length, 1, 'a valid post must persist exactly once')
    assert.equal(history.messages[0].message, 'hello agent')
    assert.equal(history.messages[0].messageId, data.messageId, 'the receipt messageId must be the one actually persisted')
  })
})

test('channel_post (MCP tool): a lead broadcast topic persists without an invented live-recipient guarantee', async () => {
  await withMcpTool(async (base, { historyDir, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'MCP channel post test', paths: [`/tmp/${workspaceId}`] })

    const initialized = await mcpCall(base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'channel-post-test', version: '1' }
    })
    const sessionId = initialized.sessionId as string

    const topic = `workspace/${workspaceId}/lead`
    const res = await mcpCall(base, sessionId, 2, 'tools/call', {
      name: 'channel_post',
      arguments: { topic, message: 'lead broadcast', workspaceId }
    })
    const data = toolPayload(res)
    assert.equal(data.ok, true)
    assert.deepEqual(data.target, { type: 'broadcast' })
    assert.equal(data.acknowledgedByRecipient, false)

    const history = readPersistedChannelMessages(historyDir, { workspaceId, topic })
    assert.equal(history.messages.length, 1)
  })
})

// ── POST /api/channels/post (operator web UI) ───────────────────────────────────────────────

test('POST /api/channels/post rejects an unknown agent and writes nothing', async () => {
  await withWebRoute(async (base, { historyDir, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'Web channel post test', paths: [`/tmp/${workspaceId}`] })

    const badTopic = `workspace/${workspaceId}/agent/does-not-exist`
    const res = await fetch(`${base}/api/channels/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: badTopic, message: 'should not land', workspaceId })
    })
    assert.equal(res.status, 400)
    const body = await res.json() as { ok: boolean; error?: string }
    assert.equal(body.ok, false)
    assert.match(body.error || '', /Unknown or expired agent/)

    const history = readPersistedChannelMessages(historyDir, { workspaceId, topic: badTopic })
    assert.equal(history.messages.length, 0)
  })
})

test('POST /api/channels/post: a malformed role topic is rejected, not silently widened to broadcast', async () => {
  await withWebRoute(async (base, { historyDir, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'Web channel post test', paths: [`/tmp/${workspaceId}`] })

    const malformedTopic = `workspace/${workspaceId}/role/dev/extra`
    const res = await fetch(`${base}/api/channels/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: malformedTopic, message: 'should not land', workspaceId })
    })
    assert.equal(res.status, 400)
    const body = await res.json() as { ok: boolean; error?: string }
    assert.match(body.error || '', /Malformed role topic/)

    const history = readPersistedChannelMessages(historyDir, { workspaceId, topic: malformedTopic })
    assert.equal(history.messages.length, 0)
  })
})

test('POST /api/channels/post: a valid direct agent post persists exactly once with the documented receipt', async () => {
  await withWebRoute(async (base, { historyDir, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'Web channel post test', paths: [`/tmp/${workspaceId}`] })
    const sessionId = `sess-${randomUUID()}`
    service.upsertSession({ id: sessionId, agent: 'claude' })
    const liveAgent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId })

    const topic = `workspace/${workspaceId}/agent/${liveAgent.id}`
    const res = await fetch(`${base}/api/channels/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, message: 'hello agent', workspaceId })
    })
    assert.equal(res.status, 200)
    const body = await res.json() as {
      ok: boolean
      messageId?: string
      persisted?: boolean
      workspaceId?: string
      target?: unknown
      acknowledgedByRecipient?: boolean
    }
    assert.equal(body.ok, true)
    assert.equal(typeof body.messageId, 'string')
    assert.equal(body.persisted, true)
    assert.equal(body.workspaceId, workspaceId)
    assert.deepEqual(body.target, {
      type: 'agent',
      agentId: liveAgent.id,
      displayName: liveAgent.displayName,
      liveDeliveryPossible: true
    })
    assert.equal(body.acknowledgedByRecipient, false)

    const history = readPersistedChannelMessages(historyDir, { workspaceId, topic })
    assert.equal(history.messages.length, 1)
    assert.equal(history.messages[0].messageId, body.messageId)
  })
})
