import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { readSodException } from '../src/core/sod-exception.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createDeliveryRepo, deliveryEvidence } from './support/delivery-receipt-fixture.js'

const semanticDisabled = { enabled: false, provider: 'local-hash' as const, model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
let requestId = 1

async function mcpCall(base: string, transportId: string | null, method: string, params: any = {}) {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      Accept: 'application/json, text/event-stream',
      ...(transportId ? { 'Mcp-Session-Id': transportId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: requestId++, method, params })
  })
  const body = await response.text()
  const json = body.startsWith('event: message')
    ? JSON.parse((body.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(body)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, transportId: response.headers.get('mcp-session-id') || transportId }
}

async function openTransport(base: string): Promise<string> {
  const opened = await mcpCall(base, null, 'initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'sod-exception-authz', version: '1' }
  })
  return opened.transportId as string
}

async function callTool(base: string, transportId: string, name: string, args: Record<string, unknown>) {
  const response = await mcpCall(base, transportId, 'tools/call', { name, arguments: args })
  const text = response.json.result.content[0].text as string
  return { isError: response.json.result.isError === true, text, payload: response.json.result.isError ? undefined : JSON.parse(text) }
}

async function registerBoundAgent(base: string, transportId: string, workspaceId: string, sessionId: string, roles: string[]) {
  const registered = await callTool(base, transportId, 'agent_register', {
    workspaceId, family: 'codex', roles, sessionId, metadata: { nonTerminal: true }, claimLeadIfMissing: roles.includes('lead')
  })
  assert.equal(registered.isError, false, registered.text)
  const payload = registered.payload?.data ?? registered.payload
  const agentId = payload.agentId ?? payload.agent?.id ?? payload.id
  assert.ok(agentId, 'agent_register returned an agent id')
  const started = await callTool(base, transportId, 'session_start', { workspaceId, agentId, sessionId })
  assert.equal(started.isError, false, started.text)
  return String(agentId)
}

test('task_update resolves the bound lead for SoD-only grants and revocations over MCP', async () => {
  const pinnedWorkspace = process.env.CODORQ_WORKSPACE_ID
  delete process.env.CODORQ_WORKSPACE_ID
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
  const repo = createDeliveryRepo()
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-sod-authz-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const workspaceId = 'ws-mcp-sod-authz'
    const foreignWorkspaceId = 'ws-mcp-sod-foreign'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [repo.repo] })
    await service.upsertWorkspaceAsync({ id: foreignWorkspaceId, title: foreignWorkspaceId, paths: [`/tmp/${foreignWorkspaceId}`] })

    const leadTransport = await openTransport(base)
    const leadId = await registerBoundAgent(base, leadTransport, workspaceId, 'sess-sod-lead', ['lead'])
    const workerTransport = await openTransport(base)
    const workerId = await registerBoundAgent(base, workerTransport, workspaceId, 'sess-sod-worker', ['dev', 'reviewer'])
    const task = await service.createTaskAsync({
      listId: `work::workspace-${workspaceId}`,
      title: 'MCP SoD transport test',
      status: 'ready',
      priority: 1,
      actorAgentId: leadId,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        assignedAgentId: workerId,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'git',
        ...deliveryEvidence(repo)
      }
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: workerId })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: workerId })
    const grant = { authorize: true, stage: 'review', agentId: workerId, reason: 'Lead accepts disclosed prior participation' }

    const forgedLeadTransport = workerTransport
    const forgedLeadBoundId = workerId
    assert.notEqual(forgedLeadBoundId, leadId)
    const unboundTransport = await openTransport(base)
    const foreignTransport = await openTransport(base)
    const foreignLeadId = await registerBoundAgent(base, foreignTransport, foreignWorkspaceId, 'sess-sod-foreign-lead', ['lead'])

    const sodOnly = await callTool(base, leadTransport, 'task_update', {
      taskId: task.id, actorAgentId: leadId, metadata: { routing: { sodException: grant } }
    })
    assert.equal(sodOnly.isError, false, sodOnly.text)
    assert.equal(readSodException((await service.getTaskByIdAsync(task.id))?.metadata)?.authorizedBy, leadId)

    const revokedForPriorityControl = await callTool(base, leadTransport, 'task_update', {
      taskId: task.id, actorAgentId: leadId, metadata: { routing: { sodException: null } }
    })
    assert.equal(revokedForPriorityControl.isError, false, revokedForPriorityControl.text)

    const unchangedPriorityControl = await callTool(base, leadTransport, 'task_update', {
      taskId: task.id,
      actorAgentId: leadId,
      priority: 1,
      metadata: { routing: { sodException: grant } }
    })
    assert.equal(unchangedPriorityControl.isError, false, unchangedPriorityControl.text)
    const afterGrant = await service.getTaskByIdAsync(task.id)
    assert.equal(afterGrant?.priority, 1, 'the successful authorized write must leave priority unchanged')
    assert.equal(readSodException(afterGrant?.metadata)?.authorizedBy, leadId)
    assert.equal(readSodException(afterGrant?.metadata)?.agentId, workerId)

    const forgedActor = await callTool(base, forgedLeadTransport, 'task_update', {
      taskId: task.id, actorAgentId: leadId,
      metadata: { routing: { sodException: { ...grant, agentId: forgedLeadBoundId } } }
    })
    assert.equal(forgedActor.isError, true, 'naming the lead in actorAgentId does not authorize a non-lead occupant')
    assert.match(forgedActor.text, /verified operator or active workspace lead/)

    const foreignActor = await callTool(base, foreignTransport, 'task_update', {
      taskId: task.id, actorAgentId: foreignLeadId,
      metadata: { routing: { sodException: null } }
    })
    assert.equal(foreignActor.isError, true, 'a lead from another workspace cannot revoke')
    assert.match(foreignActor.text, /verified operator or active workspace lead/)

    const unboundForgery = await callTool(base, unboundTransport, 'task_update', {
      taskId: task.id, actorAgentId: leadId,
      metadata: { routing: { sodException: null } }
    })
    assert.equal(unboundForgery.isError, true, 'a public lead id on an unbound transport does not authorize revocation')
    assert.match(unboundForgery.text, /verified operator or active workspace lead/)
    assert.equal(readSodException((await service.getTaskByIdAsync(task.id))?.metadata)?.authorizedBy, leadId)

    const revoked = await callTool(base, leadTransport, 'task_update', {
      taskId: task.id,
      actorAgentId: leadId,
      metadata: { routing: { sodException: null } }
    })
    assert.equal(revoked.isError, false, revoked.text)
    assert.equal(readSodException((await service.getTaskByIdAsync(task.id))?.metadata), null)
  } finally {
    if (pinnedWorkspace !== undefined) process.env.CODORQ_WORKSPACE_ID = pinnedWorkspace
    await runtime.close()
    await db.close()
    repo.cleanup()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
