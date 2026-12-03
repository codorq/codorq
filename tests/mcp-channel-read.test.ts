import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import type { ChannelMessage } from '../src/channel/socket.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function withRuntime<T>(fn: (base: string, dataDir: string) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-channel-read-'))
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: {
      enabled: false,
      provider: 'local-hash',
      model: 'test',
      dims: 384,
      minScore: 0.22,
      maxCandidates: 400,
      scoreWeight: 2,
      commandTimeoutMs: 8000
    }
  })
  const runtime = await startMcpHttpServer(
    service,
    {
      dataDir,
      memoryDir: join(dataDir, 'memory'),
      longTermMemoryPath: join(dataDir, 'MEMORY.md')
    },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  try {
    return await fn(`http://${runtime.host}:${runtime.port}${runtime.path}`, dataDir)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

function writeHistory(dataDir: string, messages: ChannelMessage[]): void {
  const historyDir = join(dataDir, 'channel-events')
  mkdirSync(historyDir, { recursive: true })
  writeFileSync(
    join(historyDir, '2026-07-26.jsonl'),
    `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`,
    'utf-8'
  )
}

async function mcpCall(
  base: string,
  sessionId: string | null,
  id: number,
  method: string,
  params: Record<string, unknown> = {}
) {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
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
  return JSON.parse(response.json.result.content[0].text)
}

test('channel_read exposes full messages and paginates with an opaque cursor', async () => {
  await withRuntime(async (base, dataDir) => {
    const topic = 'workspace/ws-read/agent/dev-1'
    const fullInstruction = `scope:${'x'.repeat(700)}:tail-marker`
    writeHistory(dataDir, [
      { type: 'message', topic, sender: 'lead', message: 'oldest', timestamp: '2026-07-26T08:00:00.000Z' },
      { type: 'message', topic, sender: 'lead', message: 'same-time-earlier', timestamp: '2026-07-26T08:01:00.000Z' },
      { type: 'message', topic, sender: 'lead', message: 'same-time-later', timestamp: '2026-07-26T08:01:00.000Z' },
      { type: 'message', topic, sender: 'lead', message: fullInstruction, timestamp: '2026-07-26T08:02:00.000Z' },
      { type: 'message', topic: 'workspace/other/lead', sender: 'other', message: 'do-not-return', timestamp: '2026-07-26T08:03:00.000Z' }
    ])

    const initialized = await mcpCall(base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'channel-read-test', version: '1' }
    })
    const sessionId = initialized.sessionId as string
    const listed = await mcpCall(base, sessionId, 2, 'tools/list')
    const tool = listed.json.result.tools.find((candidate: { name: string }) => candidate.name === 'channel_read')
    assert.ok(tool)
    assert.deepEqual(tool.inputSchema.required, ['workspaceId'])

    const first = toolPayload(await mcpCall(base, sessionId, 3, 'tools/call', {
      name: 'channel_read',
      arguments: { workspaceId: 'ws-read', topic, limit: 2 }
    }))
    assert.equal(first.kind, 'inline')
    assert.equal(first.data.messages[0].message, fullInstruction)
    assert.equal(first.data.messages[0].message.endsWith(':tail-marker'), true)
    assert.equal(first.data.messages[1].message, 'same-time-later')
    assert.equal(first.data.hasMore, true)
    assert.equal(typeof first.data.nextCursor, 'string')

    const second = toolPayload(await mcpCall(base, sessionId, 4, 'tools/call', {
      name: 'channel_read',
      arguments: { workspaceId: 'ws-read', topic, limit: 2, cursor: first.data.nextCursor }
    }))
    assert.deepEqual(
      second.data.messages.map((message: ChannelMessage) => message.message),
      ['same-time-earlier', 'oldest']
    )
    assert.equal(second.data.hasMore, false)
    assert.equal(second.data.nextCursor, null)

    const before = toolPayload(await mcpCall(base, sessionId, 5, 'tools/call', {
      name: 'channel_read',
      arguments: { workspaceId: 'ws-read', topic, before: '2026-07-26T08:01:00.000Z' }
    }))
    assert.deepEqual(before.data.messages.map((message: ChannelMessage) => message.message), ['oldest'])

    const workspaceTopics = toolPayload(await mcpCall(base, sessionId, 6, 'tools/call', {
      name: 'channel_read',
      arguments: { workspaceId: 'ws-read' }
    }))
    assert.equal(workspaceTopics.data.messages.length, 4)
    assert.equal(
      workspaceTopics.data.messages.every((message: ChannelMessage) => message.topic.startsWith('workspace/ws-read/')),
      true
    )

    const mismatch = await mcpCall(base, sessionId, 7, 'tools/call', {
      name: 'channel_read',
      arguments: { workspaceId: 'ws-read', topic: 'workspace/other/lead' }
    })
    assert.equal(mismatch.json.result?.isError, true)
    assert.match(mismatch.json.result.content[0].text, /channel_workspace_mismatch/)
  })
})

test('channel_read spills oversized full messages to a file-ref envelope', async () => {
  await withRuntime(async (base, dataDir) => {
    const topic = 'workspace/ws-large/lead'
    const fullMessage = `begin:${'z'.repeat(15_000)}:end`
    writeHistory(dataDir, [
      { type: 'message', topic, sender: 'lead', message: fullMessage, timestamp: '2026-07-26T09:00:00.000Z' }
    ])

    const initialized = await mcpCall(base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'channel-read-budget-test', version: '1' }
    })
    const response = toolPayload(await mcpCall(base, initialized.sessionId as string, 2, 'tools/call', {
      name: 'channel_read',
      arguments: { workspaceId: 'ws-large', topic }
    }))

    assert.equal(response.kind, 'file-ref')
    assert.equal(response.summary.count, 1)
    assert.equal(response.summary.messages, undefined)
    assert.equal(existsSync(response.cachedPath), true)
    const cached = JSON.parse(readFileSync(response.cachedPath, 'utf-8'))
    assert.equal(cached.messages[0].message, fullMessage)
    assert.equal(cached.messages[0].message.endsWith(':end'), true)
  })
})
