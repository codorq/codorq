import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Regression for the live incident on 2026-08-22: review_finding_create/update
// advertised a `blocking` flag in their MCP tool inputSchema, but the zod
// schemas that actually parsed tools/call arguments (ReviewFindingCreateSchema,
// ReviewFindingUpdateSchema in src/mcp/server.ts) did not declare the field, so
// zod silently stripped it before it ever reached the core findings code. The
// column was always written as NULL regardless of what the caller sent, and a
// reviewer's explicit blocking:false could not stop the open-finding sweep from
// demoting an ACCEPT to changes_required. Existing coverage of
// isReviewFindingNonBlocking() and the sqlite/postgres insert helpers called the
// core functions directly, bypassing the MCP boundary where the bug lived, so it
// passed while the real tool calls were broken. This drives the real MCP
// handler end to end against an isolated Postgres database (never the shared
// runtime store) to prove the whole path.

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
  let json: any
  if (text.startsWith('event: message')) {
    const dataLine = text.split('\n').find((l) => l.startsWith('data: '))
    json = dataLine ? JSON.parse(dataLine.replace('data: ', '')) : {}
  } else {
    json = JSON.parse(text)
  }
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

function toolResult(res: { json: any }): any {
  const parsed = JSON.parse(res.json.result.content[0].text)
  return parsed.data ?? parsed
}

async function withPostgresRuntime(fn: (base: string, sessionId: string, service: MemoryService) => Promise<void>) {
  const db = await createTestMemoryDb({
    dbEngine: 'postgres',
    postgres: {
      host: 'localhost',
      port: 5432,
      database: 'codorq-test',
      user: process.env.CODORQ_PG_USER
    }
  })
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    agentHeartbeatTtlMs: 300_000
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-finding-blocking-pg-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  const sessionId = initRes.sessionId as string
  try {
    await fn(base, sessionId, service)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('review_finding_create over the real MCP handler persists an explicit blocking:false on Postgres and the open-finding sweep honours it', async () => {
  await withPostgresRuntime(async (base, sessionId, service) => {
    const workspaceId = `ws-finding-blocking-pg-${Date.now()}`
    let reqId = 1
    await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId, title: workspaceId, paths: ['/tmp/' + workspaceId] } })

    const devRes = await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'agent_register', arguments: { workspaceId, family: 'human', roles: ['dev'] } })
    const devId = toolResult(devRes).agentId

    const reviewerRes = await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'agent_register', arguments: { workspaceId, family: 'human', roles: ['reviewer'] } })
    const reviewerId = toolResult(reviewerRes).agentId

    const taskRes = await mcpCall(base, sessionId, reqId++, 'tools/call', {
      name: 'task_create',
      arguments: {
        workspaceId,
        title: 'Implementation under review',
        status: 'ready',
        actorAgentId: devId,
        metadata: { workspaceId, assignedAgentId: devId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      }
    })
    const taskId = toolResult(taskRes).task.id
    await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'task_update', arguments: { taskId, status: 'in_progress', actorAgentId: devId } })
    await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'task_update', arguments: { taskId, status: 'ready_for_review', actorAgentId: devId } })
    await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'task_update', arguments: { taskId, status: 'review_in_progress', actorAgentId: reviewerId } })

    const createRes = await mcpCall(base, sessionId, reqId++, 'tools/call', {
      name: 'review_finding_create',
      arguments: {
        workspaceId,
        taskId,
        authorAgentId: reviewerId,
        severity: 'medium',
        category: 'risk',
        title: 'Non-blocking follow-up',
        detail: 'An honest medium/risk follow-up the reviewer does not consider blocking.',
        blocking: false
      }
    })
    const created = toolResult(createRes)
    assert.equal(created.ok, true)
    assert.equal(created.finding.blocking, false, 'the finding echoed by review_finding_create must report blocking:false, not drop it')

    const listFullRes = await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'review_finding_list', arguments: { workspaceId, taskId, detail: 'full' } })
    const listedFull = toolResult(listFullRes).findings.find((f: any) => f.id === created.finding.id)
    assert.equal(listedFull.blocking, false, 'review_finding_list detail:full must report the persisted blocking:false')

    const listSummaryRes = await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'review_finding_list', arguments: { workspaceId, taskId } })
    const listedSummary = toolResult(listSummaryRes).findings.find((f: any) => f.id === created.finding.id)
    assert.equal(listedSummary.blocking, false, 'review_finding_list summary mode must also report blocking, not omit it')

    const updateRes = await mcpCall(base, sessionId, reqId++, 'tools/call', {
      name: 'review_finding_update',
      arguments: { id: created.finding.id, blocking: true, status: 'fixed', actorAgentId: devId }
    })
    assert.equal(toolResult(updateRes).finding.blocking, true, 'review_finding_update must persist and echo an explicit blocking override')
    const timeline = await service.getTaskReviewTimelineAsync(workspaceId, taskId)
    const resolution = timeline?.entries.find((entry) => entry.kind === 'finding_resolved')
    assert.equal(resolution?.finding?.status, 'fixed')
    assert.equal(resolution?.actorAgentId, devId, 'the MCP zod boundary must preserve the resolving actor on the durable status event')

    const revertRes = await mcpCall(base, sessionId, reqId++, 'tools/call', {
      name: 'review_finding_update',
      arguments: { id: created.finding.id, blocking: false, status: 'open', actorAgentId: reviewerId }
    })
    assert.equal(toolResult(revertRes).finding.blocking, false)

    // Filing the non-blocking finding must not demote the task's review verdict.
    const finalTaskRes = await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'task_get', arguments: { taskId } })
    const finalTask = toolResult(finalTaskRes).task
    assert.notEqual(finalTask.status, 'changes_required', 'an explicit blocking:false finding must not trigger the open-finding demotion')
  })
})

test('review_finding_create without a blocking field leaves it unset, distinguishable from an explicit false', async () => {
  await withPostgresRuntime(async (base, sessionId) => {
    const workspaceId = `ws-finding-blocking-unset-${Date.now()}`
    let reqId = 1
    await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId, title: workspaceId, paths: ['/tmp/' + workspaceId] } })
    const reviewerRes = await mcpCall(base, sessionId, reqId++, 'tools/call', { name: 'agent_register', arguments: { workspaceId, family: 'human', roles: ['reviewer'] } })
    const reviewerId = toolResult(reviewerRes).agentId
    const taskRes = await mcpCall(base, sessionId, reqId++, 'tools/call', {
      name: 'task_create',
      arguments: { workspaceId, title: 'Task', status: 'ready', actorAgentId: reviewerId, metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } }
    })
    const taskId = toolResult(taskRes).task.id

    const createRes = await mcpCall(base, sessionId, reqId++, 'tools/call', {
      name: 'review_finding_create',
      arguments: { workspaceId, taskId, authorAgentId: reviewerId, severity: 'low', category: 'docs', title: 'Unset', detail: 'No blocking field supplied.' }
    })
    const created = toolResult(createRes)
    assert.equal(created.finding.blocking, null, 'an omitted blocking field must round-trip as null/unset, not coerced to false')
  })
})
