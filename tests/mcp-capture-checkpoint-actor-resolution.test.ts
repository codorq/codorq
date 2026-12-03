import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

// These tests drive the registered MCP tool handler over HTTP (name + rawArgs), not the
// resolver helper: the live regression in task 7d7a55e6 lived in the handler layer — a
// diverged local Zod copy stripped the structured fields, and the transport->runtime binding
// only existed in memory, so a reconnect or a runtime restart lost the actor.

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

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
      'Connection': 'close',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

function toolPayload(response: { json: any }): any {
  return JSON.parse(response.json.result.content[0].text)
}

async function withHarness<T>(
  fn: (harness: {
    service: MemoryService
    startRuntime: () => Promise<{ base: string; close: () => Promise<void> }>
  }) => Promise<T>
): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-cp-actor-'))
  const started: Array<{ close: () => Promise<void> }> = []
  const startRuntime = async () => {
    const runtime = await startMcpHttpServer(
      service,
      { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
      { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
    )
    const entry = { close: () => runtime.close() }
    started.push(entry)
    return { base: `http://${runtime.host}:${runtime.port}${runtime.path}`, close: entry.close }
  }
  try {
    return await fn({ service, startRuntime })
  } finally {
    for (const entry of started) {
      try {
        await entry.close()
      } catch {
        // a runtime already closed by the test is fine
      }
    }
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function registerAgent(base: string, transportId: string, workspaceId: string, runtimeSessionId: string) {
  await mcpCall(base, transportId, 2, 'tools/call', {
    name: 'workspace_upsert',
    arguments: { workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] }
  })
  const res = await mcpCall(base, transportId, 3, 'tools/call', {
    name: 'agent_register',
    arguments: {
      family: 'claude',
      workspaceId,
      roles: ['dev'],
      sessionId: runtimeSessionId,
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 0
    }
  })
  const payload = toolPayload(res)
  const agentId = payload.kind === 'file-ref'
    ? payload.summary.agentId
    : (payload.data?.agentId || payload.agentId || payload.data?.agent?.id || payload.agent?.id || payload.id)
  assert.ok(agentId, 'agent_register returned an agent id')
  return agentId as string
}

test('capture_checkpoint resolves the actor from the durable transport binding across a runtime restart', async () => {
  await withHarness(async ({ service, startRuntime }) => {
    const workspaceId = 'ws-cp-restart'
    const runtimeSessionId = 'runtime-sess-cp-restart'

    const first = await startRuntime()
    const init = await mcpCall(first.base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    })
    const transportId = init.sessionId as string
    const agentId = await registerAgent(first.base, transportId, workspaceId, runtimeSessionId)

    // Runtime restart: the process dies, so the in-memory transport->runtime map is gone. The
    // client reconnects with the SAME Mcp-Session-Id, which is why the HTTP layer restores
    // unknown transport ids at all.
    await first.close()
    const second = await startRuntime()

    const res = await mcpCall(second.base, transportId, 4, 'tools/call', {
      name: 'capture_checkpoint',
      arguments: {
        workspaceId,
        trigger: 'pre_compact',
        activeTaskId: 'task-after-restart',
        status: 'in_progress',
        touchedFiles: ['src/mcp/server.ts'],
        nextSteps: ['resume implementation'],
        openQuestions: ['none']
      }
    })
    const payload = toolPayload(res)
    assert.equal(payload.ok, true)
    assert.equal(payload.perAgentCheckpoint, 'written', JSON.stringify(payload))
    assert.equal(payload.actorAgentId, agentId)

    const checkpoint = await service.getLatestAgentCheckpoint({ workspaceId, agentId })
    assert.ok(checkpoint, 'per-agent row written under the backend agent id')
    assert.equal(checkpoint!.activeTaskId, 'task-after-restart')
    assert.equal(checkpoint!.status, 'in_progress')
    assert.deepEqual(checkpoint!.touchedFiles, ['src/mcp/server.ts'])
    assert.deepEqual(checkpoint!.nextSteps, ['resume implementation'])
    assert.deepEqual(checkpoint!.openQuestions, ['none'])

    // The transport id must never become a checkpoint key.
    assert.equal(await service.getLatestAgentCheckpoint({ workspaceId, agentId: transportId }), null)
    assert.equal(await service.getLatestAgentCheckpoint({ workspaceId, agentId: runtimeSessionId }), null)

    await second.close()
  })
})

test('capture_checkpoint accepts trigger=operator and every structured field advertised in its tool schema', async () => {
  await withHarness(async ({ service, startRuntime }) => {
    const workspaceId = 'ws-cp-schema'
    const runtime = await startRuntime()
    const init = await mcpCall(runtime.base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    })
    const transportId = init.sessionId as string
    const agentId = await registerAgent(runtime.base, transportId, workspaceId, 'runtime-sess-cp-schema')

    const res = await mcpCall(runtime.base, transportId, 4, 'tools/call', {
      name: 'capture_checkpoint',
      arguments: {
        workspaceId,
        trigger: 'operator',
        actorAgentId: agentId,
        activeTaskId: 'task-operator',
        status: 'ready_for_review',
        touchedFiles: ['a.ts', 'b.ts'],
        openQuestions: ['who reviews?']
      }
    })
    const payload = toolPayload(res)
    assert.equal(payload.perAgentCheckpoint, 'written', JSON.stringify(payload))

    const checkpoint = await service.getLatestAgentCheckpoint({ workspaceId, agentId })
    assert.equal(checkpoint!.activeTaskId, 'task-operator')
    assert.equal(checkpoint!.status, 'ready_for_review')
    assert.deepEqual(checkpoint!.touchedFiles, ['a.ts', 'b.ts'])
    assert.deepEqual(checkpoint!.openQuestions, ['who reviews?'])
  })
})

test('capture_checkpoint reports skipped_unresolved_actor instead of a bare ok when the actor cannot be resolved', async () => {
  await withHarness(async ({ service, startRuntime }) => {
    const workspaceId = 'ws-cp-unresolved'
    const runtime = await startRuntime()
    const init = await mcpCall(runtime.base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    })
    const transportId = init.sessionId as string
    await mcpCall(runtime.base, transportId, 2, 'tools/call', {
      name: 'workspace_upsert',
      arguments: { workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] }
    })

    const res = await mcpCall(runtime.base, transportId, 3, 'tools/call', {
      name: 'capture_checkpoint',
      arguments: { workspaceId, trigger: 'pre_compact', activeTaskId: 'orphan', nextSteps: ['must not persist per-agent'] }
    })
    const payload = toolPayload(res)
    assert.equal(payload.ok, true)
    assert.equal(payload.perAgentCheckpoint, 'skipped_unresolved_actor')
    assert.equal(payload.actorAgentId, undefined)
    assert.match(payload.hint, /identity_adopt/)
    // The workspace digest still writes; only the per-agent keying is skipped. The compact
    // response reports the write instead of echoing it back (task 9360bbad), so assert the
    // durable row rather than the payload.
    assert.equal(payload.receipt.digestWritten, true)
    assert.ok((await service.getLastActivityDigest(workspaceId))!.nextSteps.length > 0)
    assert.equal(await service.getLatestAgentCheckpoint({ workspaceId, agentId: transportId }), null)
  })
})

test('capture_checkpoint distinguishes a digest-only call from a skipped actor', async () => {
  await withHarness(async ({ startRuntime }) => {
    const workspaceId = 'ws-cp-digest-only'
    const runtime = await startRuntime()
    const init = await mcpCall(runtime.base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    })
    const transportId = init.sessionId as string
    const agentId = await registerAgent(runtime.base, transportId, workspaceId, 'runtime-sess-cp-digest-only')

    const res = await mcpCall(runtime.base, transportId, 4, 'tools/call', {
      name: 'capture_checkpoint',
      arguments: { workspaceId, trigger: 'session_end', actorAgentId: agentId, recentChanges: ['free-form only'] }
    })
    const payload = toolPayload(res)
    assert.equal(payload.perAgentCheckpoint, 'skipped_no_structured_fields')
    assert.equal(payload.actorAgentId, agentId)
  })
})
