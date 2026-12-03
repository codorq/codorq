import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { ensureMemoryFiles } from '../src/memory/files.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function withRuntime<T>(fn: (base: string, service: MemoryService) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-memory-candidates-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  ensureMemoryFiles(memoryDir, longTermMemoryPath)
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    memoryDir,
    longTermMemoryPath,
    curatedMemoryBudgetChars: 1200,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
  } as any)
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir, longTermMemoryPath },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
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
    const dataLine = text.split('\n').find((line) => line.startsWith('data: '))
    json = dataLine ? JSON.parse(dataLine.replace('data: ', '')) : {}
  } else {
    json = JSON.parse(text)
  }
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

function toolPayload(response: Awaited<ReturnType<typeof mcpCall>>) {
  return JSON.parse(response.json.result.content[0].text)
}

test('MCP memory candidate tools expose create/list/get/reject/accept flow with curated apply', async () => {
  await withRuntime(async (base, service) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string

    const tools = await mcpCall(base, mcpSessionId, 2, 'tools/list')
    const toolNames = tools.json.result.tools.map((tool: { name: string }) => tool.name)
    for (const expected of ['memory_candidate_create', 'memory_candidate_list', 'memory_candidate_get', 'memory_candidate_update']) {
      assert.ok(toolNames.includes(expected), `expected ${expected} to be listed`)
    }

    await mcpCall(base, mcpSessionId, 3, 'tools/call', {
      name: 'workspace_upsert',
      arguments: { workspaceId: 'ws-memory-candidates', title: 'Memory Candidates', paths: ['/tmp/ws-memory-candidates'] }
    })
    await service.createDistillRunAsync({ id: 'distill-run-current', workspaceId: 'ws-memory-candidates' })
    await service.createDistillRunAsync({ id: 'distill-run-legacy', workspaceId: 'ws-memory-candidates' })

    const createDistill = toolPayload(await mcpCall(base, mcpSessionId, 20, 'tools/call', {
      name: 'memory_candidate_create',
      arguments: {
        source: 'distill',
        workspaceId: 'ws-memory-candidates',
        scope: 'workspace',
        candidateType: 'lesson',
        summary: 'Current distill candidate.',
        distillRunId: 'distill-run-current'
      }
    }))
    assert.equal(createDistill.candidate.source, 'distill')
    assert.equal(createDistill.candidate.distillRunId, 'distill-run-current')
    assert.equal(createDistill.candidate.dreamRunId, undefined)

    const createLegacyDistill = toolPayload(await mcpCall(base, mcpSessionId, 21, 'tools/call', {
      name: 'memory_candidate_create',
      arguments: {
        source: 'dream',
        workspaceId: 'ws-memory-candidates',
        scope: 'workspace',
        candidateType: 'lesson',
        summary: 'Legacy dream candidate.',
        dreamRunId: 'distill-run-legacy'
      }
    }))
    assert.equal(createLegacyDistill.candidate.source, 'distill')
    assert.equal(createLegacyDistill.candidate.distillRunId, 'distill-run-legacy')

    const listedDistillRun = toolPayload(await mcpCall(base, mcpSessionId, 22, 'tools/call', {
      name: 'memory_candidate_list',
      arguments: { workspaceId: 'ws-memory-candidates', distillRunId: 'distill-run-current' }
    }))
    assert.deepEqual(listedDistillRun.candidates.map((candidate: { id: string }) => candidate.id), [createDistill.candidate.id])

    const listedLegacyRun = toolPayload(await mcpCall(base, mcpSessionId, 23, 'tools/call', {
      name: 'memory_candidate_list',
      arguments: { workspaceId: 'ws-memory-candidates', dreamRunId: 'distill-run-legacy' }
    }))
    assert.deepEqual(listedLegacyRun.candidates.map((candidate: { id: string }) => candidate.id), [createLegacyDistill.candidate.id])

    const createAccepted = toolPayload(await mcpCall(base, mcpSessionId, 4, 'tools/call', {
      name: 'memory_candidate_create',
      arguments: {
        source: 'operator',
        workspaceId: 'ws-memory-candidates',
        scope: 'workspace',
        candidateType: 'preference',
        summary: 'Prefer reviewed candidate memory for bootstrap context.',
        evidenceRefs: ['task:memory-release'],
        curatedTarget: {
          scope: 'workspace',
          projectPath: '/tmp/ws-memory-candidates',
          key: 'candidate-review-flow',
          topic: 'memory'
        }
      }
    }))
    const acceptedCandidateId = createAccepted.candidate.id
    assert.equal(createAccepted.candidate.status, 'candidate')

    const createRejected = toolPayload(await mcpCall(base, mcpSessionId, 5, 'tools/call', {
      name: 'memory_candidate_create',
      arguments: {
        source: 'operator',
        workspaceId: 'ws-memory-candidates',
        scope: 'workspace',
        candidateType: 'risk',
        summary: 'Transient rejected candidate.'
      }
    }))
    const rejectedCandidateId = createRejected.candidate.id

    const listed = toolPayload(await mcpCall(base, mcpSessionId, 6, 'tools/call', {
      name: 'memory_candidate_list',
      arguments: { workspaceId: 'ws-memory-candidates', status: 'candidate' }
    }))
    assert.ok(listed.candidates.some((candidate: { id: string }) => candidate.id === acceptedCandidateId))
    assert.ok(listed.candidates.some((candidate: { id: string }) => candidate.id === rejectedCandidateId))

    const inspected = toolPayload(await mcpCall(base, mcpSessionId, 7, 'tools/call', {
      name: 'memory_candidate_get',
      arguments: { id: acceptedCandidateId }
    }))
    assert.equal(inspected.candidate.metadata.curatedTarget.key, 'candidate-review-flow')

    const rejected = toolPayload(await mcpCall(base, mcpSessionId, 8, 'tools/call', {
      name: 'memory_candidate_update',
      arguments: { id: rejectedCandidateId, status: 'rejected', decidedBy: 'operator' }
    }))
    assert.equal(rejected.candidate.status, 'rejected')
    assert.equal(rejected.candidate.decidedBy, 'operator')
    assert.ok(rejected.candidate.decidedAt)
    assert.equal(rejected.candidate.appliedMemoryRefs, undefined)

    const accepted = toolPayload(await mcpCall(base, mcpSessionId, 9, 'tools/call', {
      name: 'memory_candidate_update',
      arguments: { id: acceptedCandidateId, status: 'accepted', decidedBy: 'operator' }
    }))
    assert.equal(accepted.candidate.status, 'accepted')
    assert.equal(accepted.candidate.decidedBy, 'operator')
    assert.ok(accepted.candidate.decidedAt)
    assert.match(accepted.candidate.appliedMemoryRefs[0], /^memory\/curated\/workspace\//)
    assert.equal(accepted.candidate.metadata.curatedApplied.path, accepted.candidate.appliedMemoryRefs[0])
    assert.equal(accepted.candidate.metadata.curatedApplied.scope, 'workspace')

    const bootstrap = await service.workspaceBootstrap('ws-memory-candidates', undefined, { sections: ['workspace', 'preferences'] })
    const curated = bootstrap?.memory?.curated?.workspace
    assert.ok(curated)
    assert.match(curated.content, /## candidate-review-flow/)
    assert.match(curated.content, new RegExp(acceptedCandidateId))
  })
})
