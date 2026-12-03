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

test('workspace_set_status updates status without requiring title or paths', async () => {
  await withRuntime(async (base, service) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string

    await mcpCall(base, mcpSessionId, 2, 'tools/call', {
      name: 'workspace_upsert',
      arguments: { workspaceId: 'ws-status', title: 'Workspace Status', paths: ['/tmp/ws-status'] }
    })

    const statusRes = await mcpCall(base, mcpSessionId, 3, 'tools/call', {
      name: 'workspace_set_status',
      arguments: { workspaceId: 'ws-status', status: 'paused' }
    })
    const payload = JSON.parse(statusRes.json.result.content[0].text)
    assert.equal(payload.ok, true)
    assert.equal(payload.workspace.status, 'paused')

    const workspace = await service.getWorkspaceByIdAsync('ws-status')
    assert.equal(workspace?.title, 'Workspace Status')
    assert.deepEqual(workspace?.paths, ['/tmp/ws-status'])
    assert.equal(workspace?.status, 'paused')
  })
})

test('agent_update rejects invalid activityState metadata instead of silently missing attention signals', async () => {
  await withRuntime(async (base) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string

    await mcpCall(base, mcpSessionId, 2, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'ws-activity', title: 'ws-activity', paths: ['/'] } })
    const regRes = await mcpCall(base, mcpSessionId, 3, 'tools/call', { name: 'agent_register', arguments: { family: 'codex', workspaceId: 'ws-activity', roles: ['dev'] } })
    const regPayload = JSON.parse(regRes.json.result.content[0].text)
    const agentId = regPayload.kind === 'file-ref' ? regPayload.summary.agentId : (regPayload.data?.agentId || regPayload.agentId || regPayload.data?.agent?.id || regPayload.agent?.id || regPayload.id)

    const invalid = await mcpCall(base, mcpSessionId, 4, 'tools/call', {
      name: 'agent_update',
      arguments: {
        agentId,
        metadata: {
          activityState: 'waitingForHuman'
        }
      }
    })
    assert.equal(invalid.json.result.isError, true)
    assert.match(
      invalid.json.result.content[0].text,
      /activityState must be one of: waiting_for_human, blocked, idle, active/
    )

    await mcpCall(base, mcpSessionId, 5, 'tools/call', {
      name: 'agent_update',
      arguments: {
        agentId,
        metadata: {
          activityState: 'waiting_for_human',
          activityReason: 'needs operator approval'
        }
      }
    })
  })
})

test('tool call advances sessions.updated_at without explicit heartbeat', async () => {
  await withRuntime(async (base, service) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string
    
    await mcpCall(base, mcpSessionId, 1, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'ws1', title: 'ws1', paths: ['/'] } })

    const regRes = await mcpCall(base, mcpSessionId, 2, 'tools/call', { name: 'agent_register', arguments: { family: 'claude', workspaceId: 'ws1', roles: ['dev'] } })
    const regPayload = JSON.parse(regRes.json.result.content[0].text)
    const agentId = regPayload.kind === 'file-ref' ? regPayload.summary.agentId : (regPayload.data?.agentId || regPayload.agentId || regPayload.data?.agent?.id || regPayload.agent?.id || regPayload.id)
    
    const startRes = await mcpCall(base, mcpSessionId, 3, 'tools/call', { name: 'session_start', arguments: { workspaceId: 'ws1', agentId } })
    const startPayload = JSON.parse(startRes.json.result.content[0].text)
    const rtSessionId = startPayload.data?.session?.sessionId || startPayload.session?.sessionId || startPayload.sessionId
    
    const past = new Date(Date.now() - 10000).toISOString()
    const db = service.getAdapter().requireSqlite()
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(past, rtSessionId)
    
    await mcpCall(base, mcpSessionId, 4, 'tools/call', { name: 'workspace_my_work', arguments: { workspaceId: 'ws1', agentId } })
    
    const touchedSession = await service.getRuntimeSessionByIdAsync(rtSessionId)
    assert.ok(touchedSession!.updatedAt > past, 'updatedAt should advance after tool call')
  })
})

test('silent tool-call activity prevents reaper expiry, simulated transport disconnect stops touches and reaper expires the agent', async () => {
  await withRuntime(async (base, service) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string

    await mcpCall(base, mcpSessionId, 1, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'ws2', title: 'ws2', paths: ['/'] } })

    const regRes = await mcpCall(base, mcpSessionId, 2, 'tools/call', { name: 'agent_register', arguments: { family: 'claude', workspaceId: 'ws2', roles: ['dev'] } })
    const regPayload = JSON.parse(regRes.json.result.content[0].text)
    const agentId = regPayload.kind === 'file-ref' ? regPayload.summary.agentId : (regPayload.data?.agentId || regPayload.agentId || regPayload.data?.agent?.id || regPayload.agent?.id || regPayload.id)
    
    const startRes = await mcpCall(base, mcpSessionId, 3, 'tools/call', { name: 'session_start', arguments: { workspaceId: 'ws2', agentId } })
    const startPayload = JSON.parse(startRes.json.result.content[0].text)
    const rtSessionId = startPayload.data?.session?.sessionId || startPayload.session?.sessionId || startPayload.sessionId
    
    const past = new Date(Date.now() - 2400000).toISOString()
    const db = service.getAdapter().requireSqlite()
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(past, rtSessionId)
    
    await mcpCall(base, mcpSessionId, 5, 'tools/call', { name: 'workspace_my_work', arguments: { workspaceId: 'ws2', agentId } })
    
    await service.expireAllStaleAgents()
    let agent = await service.getAgentInstanceByIdAsync(agentId)
    assert.equal(agent!.status, 'active', 'agent should stay active due to recent tool call')
    
    const wayPast = new Date(Date.now() - 2700000).toISOString()
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(wayPast, rtSessionId)
    
    await service.expireAllStaleAgents()
    agent = await service.getAgentInstanceByIdAsync(agentId)
    assert.equal(agent!.status, 'expired', 'agent should expire when transport disconnects (no tool calls)')
    
    const initRes2 = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId2 = initRes2.sessionId as string
    
    const regRes2 = await mcpCall(base, mcpSessionId2, 2, 'tools/call', { name: 'agent_register', arguments: { family: 'claude', workspaceId: 'ws2', roles: ['dev'] } })
    const regPayload2 = JSON.parse(regRes2.json.result.content[0].text)
    const newAgentId = regPayload2.kind === 'file-ref' ? regPayload2.summary.agentId : (regPayload2.data?.agentId || regPayload2.agentId || regPayload2.data?.agent?.id || regPayload2.agent?.id || regPayload2.id)
    // A fresh transport cannot prove it is the lapsed agent, so it registers anew (task f97337d3).
    assert.notEqual(newAgentId, agentId, 'a fresh transport must not reclaim the expired agent id')
    assert.equal((await service.getAgentInstanceByIdAsync(agentId))!.status, 'expired')
  })
})

test('task_update advances liveness and prevents reaper expiry mid-transition', async () => {
  await withRuntime(async (base, service) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string
    
    await mcpCall(base, mcpSessionId, 1, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'ws3', title: 'ws3', paths: ['/'] } })
    const regRes = await mcpCall(base, mcpSessionId, 2, 'tools/call', { name: 'agent_register', arguments: { family: 'claude', workspaceId: 'ws3', roles: ['dev'] } })
    const regPayload = JSON.parse(regRes.json.result.content[0].text)
    const agentId = regPayload.kind === 'file-ref' ? regPayload.summary.agentId : (regPayload.data?.agentId || regPayload.agentId || regPayload.data?.agent?.id || regPayload.agent?.id || regPayload.id)
    
    const startRes = await mcpCall(base, mcpSessionId, 3, 'tools/call', { name: 'session_start', arguments: { workspaceId: 'ws3', agentId } })
    const startPayload = JSON.parse(startRes.json.result.content[0].text)
    const rtSessionId = startPayload.data?.session?.sessionId || startPayload.session?.sessionId || startPayload.sessionId
    
    // Create a task
    const taskRes = await mcpCall(base, mcpSessionId, 4, 'tools/call', { 
      name: 'task_create', 
      arguments: { 
        workspaceId: 'ws3', 
        title: 'Work task', 
        status: 'ready',
        acceptanceCriteria: 'Done',
        testPlan: 'Test',
        metadata: {
          ownerAgent: 'claude'
        }
      } 
    })
    const taskPayload = JSON.parse(taskRes.json.result.content[0].text)
    const taskId = taskPayload.id || taskPayload.task?.id

    // Mark in_progress
    await mcpCall(base, mcpSessionId, 5, 'tools/call', { name: 'task_update', arguments: { taskId, status: 'in_progress', actorAgentId: agentId } })

    // Set updated_at to the past
    const past = new Date(Date.now() - 2400000).toISOString()
    const db = service.getAdapter().requireSqlite()
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(past, rtSessionId)
    
    // Transition to ready_for_review - this tool call should touch liveness
    await mcpCall(base, mcpSessionId, 6, 'tools/call', { name: 'task_update', arguments: { taskId, status: 'ready_for_review', actorAgentId: agentId } })
    
    // Check reaper
    await service.expireAllStaleAgents()
    const agent = await service.getAgentInstanceByIdAsync(agentId)
    assert.equal(agent!.status, 'active', 'agent should not be expired because task_update touched liveness')
    
    const touchedSession = await service.getRuntimeSessionByIdAsync(rtSessionId)
    assert.ok(touchedSession!.updatedAt > past, 'updatedAt should have advanced during task_update')
  })
})

test('task_create/task_update accept string testPlan and normalize it for ready-gate validation', async () => {
  await withRuntime(async (base, service) => {
    const initRes = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const mcpSessionId = initRes.sessionId as string

    await mcpCall(base, mcpSessionId, 1, 'tools/call', { name: 'workspace_upsert', arguments: { workspaceId: 'ws4', title: 'ws4', paths: ['/'] } })
    const regRes = await mcpCall(base, mcpSessionId, 2, 'tools/call', { name: 'agent_register', arguments: { family: 'claude', workspaceId: 'ws4', roles: ['dev'] } })
    const regPayload = JSON.parse(regRes.json.result.content[0].text)
    const agentId = regPayload.kind === 'file-ref' ? regPayload.summary.agentId : (regPayload.data?.agentId || regPayload.agentId || regPayload.data?.agent?.id || regPayload.agent?.id || regPayload.id)

    const createRes = await mcpCall(base, mcpSessionId, 3, 'tools/call', {
      name: 'task_create',
      arguments: {
        workspaceId: 'ws4',
        title: 'String testPlan create',
        status: 'ready',
        acceptanceCriteria: 'Done',
        testPlan: 'Verify',
        metadata: {
          ownerAgent: 'claude'
        }
      }
    })
    const createPayload = JSON.parse(createRes.json.result.content[0].text)
    const createdTask = createPayload.task || createPayload.data?.task
    const createdTaskId = createPayload.task?.id || createPayload.data?.task?.id || createPayload.id
    assert.equal(createdTask.metadata.testPlan.length, 1)
    assert.equal(createdTask.metadata.testPlan[0], 'Verify')

    const arrayRes = await mcpCall(base, mcpSessionId, 4, 'tools/call', {
      name: 'task_create',
      arguments: {
        workspaceId: 'ws4',
        title: 'Array testPlan create',
        status: 'ready',
        acceptanceCriteria: ['Done'],
        testPlan: ['step 1', 'step 2'],
        metadata: {
          ownerAgent: 'claude'
        }
      }
    })
    const arrayPayload = JSON.parse(arrayRes.json.result.content[0].text)
    const arrayTaskId = arrayPayload.task?.id || arrayPayload.data?.task?.id || arrayPayload.id

    const draftRes = await mcpCall(base, mcpSessionId, 5, 'tools/call', {
      name: 'task_create',
      arguments: {
        workspaceId: 'ws4',
        title: 'String testPlan update',
        status: 'draft',
        metadata: {
          ownerAgent: 'claude'
        }
      }
    })
    const draftPayload = JSON.parse(draftRes.json.result.content[0].text)
    const draftTaskId = draftPayload.task?.id || draftPayload.data?.task?.id || draftPayload.id

    await mcpCall(base, mcpSessionId, 6, 'tools/call', {
      name: 'task_update',
      arguments: {
        taskId: draftTaskId,
        status: 'ready',
        actorAgentId: agentId,
        acceptanceCriteria: 'Ready now',
        testPlan: 'Check now',
        metadata: {
          ownerAgent: 'claude'
        }
      }
    })

    const created = await service.getTaskByIdAsync(createdTaskId)
    const arrayTask = await service.getTaskByIdAsync(arrayTaskId)
    const updated = await service.getTaskByIdAsync(draftTaskId)
    assert.deepEqual(created?.metadata?.testPlan, ['Verify'])
    assert.deepEqual(arrayTask?.metadata?.testPlan, ['step 1', 'step 2'])
    assert.equal(arrayTask?.status, 'ready')
    assert.deepEqual(updated?.metadata?.testPlan, ['Check now'])
    assert.equal(updated?.status, 'ready')
  })
})
