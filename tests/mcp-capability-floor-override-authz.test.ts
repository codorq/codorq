import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Finding c7d9611b: the capability floor override was authorized from the caller-supplied
// actorAgentId or agent:'human', so any transport could pose as the lead or an operator and lift
// the floor for itself. The writer is now the verified transport occupant.

const semanticDisabled = { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 } as const
let requestId = 1

async function mcpCall(base: string, transportId: string | null, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // A keep-alive socket the server has already closed fails the next POST with 'fetch failed'.
      Connection: 'close',
      Accept: 'application/json, text/event-stream',
      ...(transportId ? { 'Mcp-Session-Id': transportId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: requestId++, method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, transportId: res.headers.get('mcp-session-id') || transportId }
}

async function openTransport(base: string): Promise<string> {
  const res = await mcpCall(base, null, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'override-authz', version: '1' } })
  return res.transportId as string
}

async function callTool(base: string, transportId: string, name: string, args: Record<string, unknown>) {
  const res = await mcpCall(base, transportId, 'tools/call', { name, arguments: args })
  const text = res.json.result.content[0].text as string
  if (res.json.result.isError) return { isError: true as const, text }
  const parsed = JSON.parse(text)
  return { isError: false as const, payload: parsed.data ?? parsed }
}

test('only the verified lead transport can write capabilityFloorOverride over MCP', async () => {
  // Run inside a pinned pane, CODORQ_WORKSPACE_ID would refuse registering the fixture workspace.
  const pinnedWorkspace = process.env.CODORQ_WORKSPACE_ID
  delete process.env.CODORQ_WORKSPACE_ID
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-override-authz-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const workspaceId = 'ws-override-authz'
    const leadTransport = await openTransport(base)
    await callTool(base, leadTransport, 'workspace_upsert', { workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
    const registered = await callTool(base, leadTransport, 'agent_register', {
      family: 'claude',
      workspaceId,
      roles: ['lead'],
      model: 'claude-opus-5-5',
      sessionId: 'rs-override-lead',
      tmuxSessionName: 'tns-override',
      primaryWindowIndex: 0
    })
    assert.equal(registered.isError, false, (registered as any).text)
    const leadId = (registered as any).payload.agentId as string
    const weak = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['dev'], model: 'Gemini 2.5 Flash', metadata: { nonTerminal: true } })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Complexity 5 security fix',
      status: 'ready',
      complexity: 5,
      actorAgent: 'human',
      metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const override = { capabilityFloorOverride: { agentId: weak.id, authorizedBy: leadId, reason: 'mechanical re-run' } }

    const stranger = await openTransport(base)
    const posingAsOperator = await callTool(base, stranger, 'task_update', { taskId: task.id, agent: 'human', metadata: override })
    assert.equal(posingAsOperator.isError, true)
    assert.match((posingAsOperator as any).text, /verified MCP session/)
    const posingAsLead = await callTool(base, stranger, 'task_update', { taskId: task.id, actorAgentId: leadId, metadata: override })
    assert.equal(posingAsLead.isError, true, 'naming the lead\'s public id grants nothing')
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.capabilityFloorOverride, undefined, 'no refused write reached the row')

    const forgedCreate = await callTool(base, stranger, 'task_create', {
      workspaceId,
      listId: `work::workspace-${workspaceId}`,
      title: 'Self-granted',
      status: 'ready',
      complexity: 5,
      actorAgentId: weak.id,
      metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...override }
    })
    assert.equal(forgedCreate.isError, true, 'task_create cannot carry an override either')
    assert.match((forgedCreate as any).text, /cannot be set by task_create/)

    const strippedScope = await callTool(base, stranger, 'task_update', {
      taskId: task.id,
      actorAgentId: weak.id,
      metadata: { workspaceId: null, capabilityFloorOverride: { agentId: weak.id, authorizedBy: 'forged', reason: 'bypass' } }
    })
    assert.equal(strippedScope.isError, true, 'removing workspaceId does not remove the authorization scope')
    const afterStrip = await service.getTaskByIdAsync(task.id)
    assert.equal(afterStrip?.metadata?.capabilityFloorOverride, undefined)
    assert.equal(afterStrip?.metadata?.workspaceId, workspaceId, 'workspace identity is unchanged on refusal')

    const protectedTask = service.createTask({
      listId: `work::workspace-${workspaceId}`, title: 'Protected downgrade', status: 'draft',
      priority: 0, complexity: 5, metadata: { workspaceId }
    })
    for (const claim of [{ agent: 'human' }, { actorAgentId: leadId }, { verifiedOperator: true }]) {
      const denied = await callTool(base, stranger, 'task_update', { taskId: protectedTask.id, complexity: 3, ...claim })
      assert.equal(denied.isError, true)
      assert.match((denied as any).text, 'verifiedOperator' in claim ? /unsupported argument: verifiedOperator/ : /verified workspace lead or operator/)
    }
    assert.equal((await service.getTaskByIdAsync(protectedTask.id))?.complexity, 5)
    const downgrade = await callTool(base, leadTransport, 'task_update', { taskId: protectedTask.id, complexity: 3 })
    assert.equal(downgrade.isError, false, (downgrade as any).text)
    assert.equal((await service.getTaskByIdAsync(protectedTask.id))?.complexity, 3)

    const byLead = await callTool(base, leadTransport, 'task_update', { taskId: task.id, actorAgentId: leadId, metadata: override })
    assert.equal(byLead.isError, false, (byLead as any).text)
    assert.deepEqual((await service.getTaskByIdAsync(task.id))?.metadata?.capabilityFloorOverride, override.capabilityFloorOverride)
  } finally {
    if (pinnedWorkspace !== undefined) process.env.CODORQ_WORKSPACE_ID = pinnedWorkspace
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
