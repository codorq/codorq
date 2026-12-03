import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function withRuntime(fn: (base: string, service: MemoryService) => Promise<void>) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    agentHeartbeatTtlMs: 300_000
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-guard-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    await fn(base, service)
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
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
      'Connection': 'close',
      'Accept': 'application/json, text/event-stream',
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
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

test('boundary guard: no bound session, no env override -> allows any workspace (no CWD fallback)', async () => {
  await withRuntime(async (base, service) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string
    
    await mcpCall(base, mcpSessionId, 1, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'other-ws', title: 'other-ws', paths: ['/'] } })

    // This used to fail because process.cwd() (the project root) resolved to 'codorq-runtime'
    // and 'other-ws' did not match.
    const res = await mcpCall(base, mcpSessionId, 2, 'tools/call', { 
      name: 'agent_register', 
      arguments: { workspaceId: 'other-ws', family: 'claude', roles: ['dev'] } 
    })
    
    if (res.json.result?.isError) {
      console.log('UNEXPECTED ERROR:', res.json.result.content[0].text)
    }
    assert.equal(res.json.error, undefined, 'Should not throw protocol-level error')
    assert.notEqual(res.json.result?.isError, true, 'Should not return tool-level error')
  })
})

test('boundary guard: bound session + explicit workspaceId mismatch -> ALLOWS (explicit intent honored)', async () => {
  await withRuntime(async (base) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string

    await mcpCall(base, mcpSessionId, 1, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'wsA', title: 'wsA', paths: ['/'] } })
    await mcpCall(base, mcpSessionId, 2, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'wsB', title: 'wsB', paths: ['/'] } })
    const regRes = await mcpCall(base, mcpSessionId, 3, 'tools/call', { name: 'agent_register', arguments: { family: 'claude', workspaceId: 'wsA', roles: ['dev'] } })
    const regPayload = JSON.parse(regRes.json.result.content[0].text)
    const agentIdA = regPayload.data?.agentId || regPayload.agentId || regPayload.data?.agent?.id || regPayload.agent?.id || regPayload.id

    await mcpCall(base, mcpSessionId, 4, 'tools/call', { name: 'session_start', arguments: { workspaceId: 'wsA', agentId: agentIdA } })

    const bootstrapRes = await mcpCall(base, mcpSessionId, 5, 'tools/call', {
      name: 'workspace_bootstrap',
      arguments: { workspaceId: 'wsB' }
    })
    assert.notEqual(bootstrapRes.json.result?.isError, true, `bootstrap across explicit workspaceId must succeed even when session bound to wsA, got: ${JSON.stringify(bootstrapRes.json.result?.content?.[0]?.text)}`)

    const regLeadRes = await mcpCall(base, mcpSessionId, 6, 'tools/call', {
      name: 'agent_register',
      arguments: { family: 'claude', workspaceId: 'wsB', roles: ['lead', 'reviewer', 'qa'] }
    })
    assert.notEqual(regLeadRes.json.result?.isError, true, `agent_register with lead role + explicit workspaceId must succeed; got: ${JSON.stringify(regLeadRes.json.result?.content?.[0]?.text)}`)
  })
})

test('boundary guard: CODORQ_WORKSPACE_ID env mismatch -> returns workspace_env_pin_mismatch (distinct)', async () => {
  const originalWsId = process.env.CODORQ_WORKSPACE_ID
  process.env.CODORQ_WORKSPACE_ID = 'wsA'
  try {
    await withRuntime(async (base) => {
      const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
      const mcpSessionId = initRes.sessionId as string

      const res = await mcpCall(base, mcpSessionId, 1, 'tools/call', {
        name: 'workspace_bootstrap',
        arguments: { workspaceId: 'wsB' }
      })

      assert.equal(res.json.result?.isError, true, 'Should return tool error when env pin mismatches explicit workspaceId')
      const errorText = res.json.result.content[0].text
      assert.ok(errorText.includes('workspace_env_pin_mismatch'), `Error message should include workspace_env_pin_mismatch, got: ${errorText}`)
      assert.ok(errorText.includes('CODORQ_WORKSPACE_ID'), `Error message should mention CODORQ_WORKSPACE_ID env var, got: ${errorText}`)
    })
  } finally {
    process.env.CODORQ_WORKSPACE_ID = originalWsId
  }
})

test('boundary guard: CODORQ_WORKSPACE_ID env match -> allows', async () => {
  const originalWsId = process.env.CODORQ_WORKSPACE_ID
  process.env.CODORQ_WORKSPACE_ID = 'wsPinned'
  try {
    await withRuntime(async (base) => {
      const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
      const mcpSessionId = initRes.sessionId as string

      await mcpCall(base, mcpSessionId, 1, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'wsPinned', title: 'wsPinned', paths: ['/'] } })

      const res = await mcpCall(base, mcpSessionId, 2, 'tools/call', {
        name: 'workspace_bootstrap',
        arguments: { workspaceId: 'wsPinned' }
      })
      assert.notEqual(res.json.result?.isError, true, `bootstrap with matching env pin must succeed; got: ${JSON.stringify(res.json.result?.content?.[0]?.text)}`)
    })
  } finally {
    process.env.CODORQ_WORKSPACE_ID = originalWsId
  }
})
