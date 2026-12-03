import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function withRuntime<T>(fn: (base: string, service: MemoryService) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-act-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = 'http://' + runtime.host + ':' + runtime.port + runtime.path
  try {
    return await fn(base, service)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json', 
      'Accept': 'application/json, text/event-stream',
      // Under full-suite load the work between two calls can outlast the server's 5s keep-alive
      // idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
      'Connection': 'close',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) 
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await res.text()
  let json
  if (text.startsWith('event: message')) {
    const dataLine = text.split('\n').find(l => l.startsWith('data: '))
    if (dataLine) {
      json = JSON.parse(dataLine.replace('data: ', ''))
    } else {
      json = {}
    }
  } else {
    json = JSON.parse(text)
  }
  if (json.error) {
    throw new Error(JSON.stringify(json.error))
  }
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

test('agent_register payload stays under strict byte budget for large workspace', async () => {
  await withRuntime(async (base, service) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string
    
    await mcpCall(base, mcpSessionId, 1, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'ws-heavy', title: 'ws-heavy', paths: ['/'] } })

    // Create many agents to simulate a heavy workspace
    for (let i = 0; i < 20; i++) {
      await service.registerAgentInstance({
        workspaceId: 'ws-heavy',
        family: 'claude',
        roles: ['dev']
      })
    }

    // Create many tasks
    const listId = 'work::workspace-ws-heavy'
    for (let i = 0; i < 50; i++) {
      service.createTask({
        listId,
        title: 'Task ' + i,
        status: 'ready',
        metadata: {
          workspaceId: 'ws-heavy',
          requiredRoles: ['dev'],
          acceptanceCriteria: ['a'],
          testPlan: ['b']
        }
      })
    }

    const regRes = await mcpCall(base, mcpSessionId, 2, 'tools/call', { name: 'agent_register', arguments: { family: 'antigravity', workspaceId: 'ws-heavy', roles: ['dev'] } })
    const rawPayloadString = regRes.json.result.content[0].text
    const payloadBytes = Buffer.byteLength(rawPayloadString, 'utf8')
    
    // Strict byte budget: < 12000 bytes. The problem was that it used to embed the full bootstrap which was ~105KB.
    // The new response should be a simple compact summary or file-ref.
    assert.ok(payloadBytes < 12000, 'agent_register payload exceeded budget of 12000 bytes')
    
    const parsedPayload = JSON.parse(rawPayloadString)
    
    // In actual implementation, agent_register without includeBootstrap=true 
    // produces a very small summary, so deliverLargePayload naturally keeps it 'inline'.
    // If the tool payload size increases, deliverLargePayload will automatically make it 'file-ref'.
    if (parsedPayload.kind === 'inline') {
      assert.equal(parsedPayload.data.family, 'antigravity')
      assert.ok(!parsedPayload.data.bootstrap, 'agent_register inline data must not contain embedded bootstrap')
    } else if (parsedPayload.kind === 'file-ref') {
      assert.equal(parsedPayload.summary.family, 'antigravity')
      assert.ok(!parsedPayload.summary.bootstrap, 'agent_register summary must not contain embedded bootstrap')
    } else {
      assert.fail('Unexpected envelope kind: ' + parsedPayload.kind)
    }
  })
})
