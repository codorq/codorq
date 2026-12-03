import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
      'Connection': 'close',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await res.text()
  let json: any
  if (text.startsWith('event: message')) {
    const dataLine = text.split('\n').find(l => l.startsWith('data: '))
    json = dataLine ? JSON.parse(dataLine.replace('data: ', '')) : {}
  } else {
    json = JSON.parse(text)
  }
  if (json.error) {
    throw new Error(JSON.stringify(json.error))
  }
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

function readPayload(call: any): { kind: string; data?: any; summary?: any } {
  return JSON.parse(call.json.result.content[0].text)
}

function hasOwnKeyDeep(value: unknown, key: string): boolean {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some((item) => hasOwnKeyDeep(item, key))
  if (Object.prototype.hasOwnProperty.call(value, key)) return true
  return Object.values(value as Record<string, unknown>).some((item) => hasOwnKeyDeep(item, key))
}

async function withRuntime<T>(fn: (base: string, service: MemoryService) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    // This fixture measures MCP payload projection, not autonomous wake dispatch.
    // Seeding hundreds of tasks must not queue a scheduler scan for every write.
    schedulerDisabled: true,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-bootstrap-default-'))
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

async function seedHeavyWorkspace(service: MemoryService, workspaceId: string) {
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, namespace: 'work', paths: ['/' + workspaceId], primaryPath: '/' + workspaceId })
  for (let i = 0; i < 5; i++) {
    await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
  }
  const listId = 'work::workspace-' + workspaceId
  for (let i = 0; i < 50; i++) {
    service.createTask({
      listId,
      title: 'Task ' + i,
      status: 'ready',
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
  }
}

async function seedHeavyCheckInWorkspace(service: MemoryService, workspaceId: string) {
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, namespace: 'work', paths: ['/' + workspaceId], primaryPath: '/' + workspaceId })
  const agent = await service.registerAgentInstance({
    workspaceId,
    family: 'codex',
    roles: ['dev']
  })
  const lead = await service.registerAgentInstance({
    workspaceId,
    family: 'codex',
    roles: ['lead'],
    claimLeadIfMissing: true
  })
  const listId = 'work::workspace-' + workspaceId
  const longText = 'x'.repeat(2000)
  const assigned = service.createTask({
    listId,
    title: 'Assigned compact task',
    status: 'ready',
    metadata: {
      workspaceId,
      assignedAgentId: agent.id,
      requiredRoles: ['dev'],
      acceptanceCriteria: [longText],
      testPlan: [longText],
      leadInstructions: longText
    }
  })
  service.updateTask({ id: assigned.id, status: 'in_progress', actorAgentId: agent.id })
  service.createTask({
    listId,
    title: 'Ready compact task',
    status: 'ready',
    metadata: {
      workspaceId,
      requiredRoles: ['dev'],
      acceptanceCriteria: [longText],
      testPlan: [longText],
      leadInstructions: longText
    }
  })
  await service.captureCheckpoint({
    workspaceId,
    trigger: 'manual_clear',
    recentChanges: [longText],
    openBlockers: [longText],
    handoffs: [longText],
    nextSteps: [longText]
  })
  return agent
}

test('workspace_bootstrap default returns compact payload (no agents/reviews/qa)', async () => {
  await withRuntime(async (base, service) => {
    await seedHeavyWorkspace(service, 'ws-default-compact')
    const init = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const sid = init.sessionId as string

    const call = await mcpCall(base, sid, 2, 'tools/call', {
      name: 'workspace_bootstrap',
      arguments: { workspaceId: 'ws-default-compact' }
    })
    const payload = readPayload(call)
    const bootstrap = payload.kind === 'inline' ? payload.data?.bootstrap : payload.summary
    assert.ok(bootstrap, 'bootstrap envelope must contain workspace fields')

    if (payload.kind === 'inline') {
      const data = payload.data
      assert.ok(data.bootstrap, 'inline bootstrap object present')
      assert.equal(data.bootstrap.agents, undefined, 'default compact must not include agents roster')
      assert.ok(data.bootstrap.tasks, 'default compact includes compact tasks block')
      assert.equal(data.bootstrap.reviews, undefined, 'default compact must not include reviews block')
      assert.equal(data.bootstrap.qa, undefined, 'default compact must not include qa block')
    }
  })
})

test('workspace_bootstrap default keeps check-in payload compact and task-focused', async () => {
  await withRuntime(async (base, service) => {
    const agent = await seedHeavyCheckInWorkspace(service, 'ws-check-in-compact')
    const init = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const sid = init.sessionId as string

    const call = await mcpCall(base, sid, 2, 'tools/call', {
      name: 'workspace_bootstrap',
      arguments: { workspaceId: 'ws-check-in-compact', agentId: agent.id }
    })
    const payloadText = call.json.result.content[0].text
    const payload = readPayload(call)
    assert.ok(
      Buffer.byteLength(payloadText, 'utf8') < 12000,
      'default bootstrap check-in payload exceeded 12KB: ' + Buffer.byteLength(payloadText, 'utf8')
    )

    const bootstrap = payload.kind === 'inline' ? payload.data?.bootstrap : payload.summary
    assert.ok(bootstrap, 'compact bootstrap is present')
    assert.equal(bootstrap.brief, undefined, 'default compact must not include long workspace brief')
    assert.equal(bootstrap.agentBrief, undefined, 'default compact must not include long agent brief')
    assert.equal(bootstrap.roleBriefs, undefined, 'default compact must not include role briefs')
    assert.equal(bootstrap.preferences, undefined, 'default compact must not include memory preferences')
    assert.equal(bootstrap.memoryDigests, undefined, 'default compact must not include memory digests')
    assert.ok(bootstrap.tasks, 'default compact includes task queue')
    assert.equal(bootstrap.tasks.myInProgressCount, 1)
    assert.equal(bootstrap.tasks.readyForMyRolesCount, 1)
    assert.equal(bootstrap.tasks.assignedToMe[0].title, 'Assigned compact task')
    assert.equal(bootstrap.tasks.assignedToMe[0].metadata, undefined, 'task metadata is hidden behind task_get')
  })
})

test('workspace_my_work compact omits empty sections and assignment explanation noise over MCP', async () => {
  await withRuntime(async (base, service) => {
    await service.upsertWorkspaceAsync({ id: 'ws-my-work-compact-mcp', title: 'My Work Compact MCP', namespace: 'work', paths: ['/ws-my-work-compact-mcp'], primaryPath: '/ws-my-work-compact-mcp' })
    const init = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const sid = init.sessionId as string

    const regCall = await mcpCall(base, sid, 2, 'tools/call', {
      name: 'agent_register',
      arguments: { workspaceId: 'ws-my-work-compact-mcp', family: 'codex', roles: ['dev'] }
    })
    const regPayload = readPayload(regCall)
    const agentId = regPayload.kind === 'inline'
      ? regPayload.data?.agentId
      : regPayload.summary?.agentId
    assert.ok(agentId, 'agent_register returned agent id')
    await mcpCall(base, sid, 3, 'tools/call', {
      name: 'session_start',
      arguments: { workspaceId: 'ws-my-work-compact-mcp', agentId }
    })

    const listId = 'work::workspace-ws-my-work-compact-mcp'
    const task = service.createTask({
      listId,
      title: 'Assigned tiny payload',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-my-work-compact-mcp',
        assignedAgentId: agentId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const call = await mcpCall(base, sid, 4, 'tools/call', {
      name: 'workspace_my_work',
      arguments: { workspaceId: 'ws-my-work-compact-mcp', agentId }
    })
    const payload = readPayload(call)
    const work = payload.kind === 'inline' ? payload.data : payload.summary
    assert.ok(work.assignedToMe, 'assigned task is present')
    assert.equal(work.assignedToMe[0].id, task.id)
    assert.equal(work.assignedToMe[0].queueReasons, undefined)
    assert.equal(work.assignedToMe[0].visibilityReason, undefined)
    assert.equal(work.myInProgress, undefined)
    assert.equal(work.myBlocked, undefined)
    assert.equal(work.readyForMyRoles, undefined)
    assert.equal(work.openFindings, undefined)
    assert.equal(work.recentResults, undefined)
    assert.ok(work.channelAttention, 'non-empty channel attention is retained')
    assert.equal(work.channelAttention[0].metadata, undefined)
    assert.equal(work.openFindingsTotal, undefined)
    // P1.2: even though the empty queue arrays are stripped, explicit queue counts
    // stay present (including 0) so an agent can resolve a routine `c` check-in
    // (resume / claim / idle) from compact alone without escalating to detail:"full".
    assert.equal(work.assignedToMeCount, 1, 'compact keeps an explicit assigned count')
    assert.equal(work.myInProgressCount, 0, 'compact keeps explicit zero in-progress count')
    assert.equal(work.readyForMyRolesCount, 0, 'compact keeps explicit zero ready count')
  })
})

test('workspace_my_work compact file-ref summary omits identity and debug fields', async () => {
  await withRuntime(async (base, service) => {
    const workspaceId = 'ws-my-work-summary-compact-mcp'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'My Work Summary Compact MCP', namespace: 'work', paths: ['/ws-my-work-summary-compact-mcp'], primaryPath: '/ws-my-work-summary-compact-mcp' })
    const init = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const sid = init.sessionId as string

    const regCall = await mcpCall(base, sid, 2, 'tools/call', {
      name: 'agent_register',
      arguments: { workspaceId, family: 'codex', roles: ['dev'] }
    })
    const regPayload = readPayload(regCall)
    const agentId = regPayload.kind === 'inline'
      ? regPayload.data?.agentId
      : regPayload.summary?.agentId
    assert.ok(agentId, 'agent_register returned agent id')
    await mcpCall(base, sid, 3, 'tools/call', {
      name: 'session_start',
      arguments: { workspaceId, agentId }
    })

    const listId = `work::workspace-${workspaceId}`
    const assigned = service.createTask({
      listId,
      title: 'Assigned compact summary payload',
      status: 'ready',
      metadata: {
        workspaceId,
        assignedAgentId: agentId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: assigned.id, status: 'in_progress', actorAgentId: agentId })

    const longTitle = 'Active compact summary payload '.repeat(20)
    for (let i = 0; i < 120; i++) {
      const task = service.createTask({
        listId,
        title: `${longTitle}${i}`,
        status: 'ready',
        metadata: {
          workspaceId,
          assignedAgentId: agentId,
          requiredRoles: ['dev'],
          acceptanceCriteria: ['a'],
          testPlan: ['b']
        }
      })
      service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: agentId })
    }

    const call = await mcpCall(base, sid, 4, 'tools/call', {
      name: 'workspace_my_work',
      arguments: { workspaceId, agentId }
    })
    const payload = readPayload(call)
    assert.equal(payload.kind, 'file-ref', 'large compact workspace_my_work should use a summary envelope')
    const summary = payload.summary
    assert.ok(summary, 'file-ref summary is present')
    assert.ok(assigned.id, 'active task fixture is valid')

    for (const key of ['workspaceId', 'agentId', 'agentInstanceId', 'logicalName', 'detail', 'worktreePath']) {
      assert.equal(hasOwnKeyDeep(summary, key), false, `summary must omit ${key}`)
    }
    assert.equal(summary.refs?.full, 'workspace_my_work detail:"full"')
  })
})

test('workspace_bootstrap with detail:"full" still returns heavy sections', async () => {
  await withRuntime(async (base, service) => {
    await seedHeavyWorkspace(service, 'ws-explicit-full')
    const init = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const sid = init.sessionId as string

    const call = await mcpCall(base, sid, 2, 'tools/call', {
      name: 'workspace_bootstrap',
      arguments: { workspaceId: 'ws-explicit-full', detail: 'full' }
    })
    const payload = readPayload(call)
    if (payload.kind === 'inline') {
      const bootstrap = payload.data?.bootstrap
      assert.ok(bootstrap, 'full inline bootstrap present')
      assert.ok(Array.isArray(bootstrap.agents), 'detail:full must include agents roster')
    } else {
      assert.equal(payload.kind, 'file-ref', 'large full payloads are delivered as file-ref')
      assert.ok(payload.summary, 'file-ref summary present')
    }
  })
})

test('onboarding c flow stays within byte budget without firing default-full workspace_bootstrap', async () => {
  await withRuntime(async (base, service) => {
    await seedHeavyWorkspace(service, 'ws-onboarding')
    const init = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const sid = init.sessionId as string

    const regCall = await mcpCall(base, sid, 2, 'tools/call', {
      name: 'agent_register',
      arguments: { workspaceId: 'ws-onboarding', family: 'antigravity', roles: ['dev'] }
    })
    const regBytes = Buffer.byteLength(regCall.json.result.content[0].text, 'utf8')
    const regParsed = JSON.parse(regCall.json.result.content[0].text)
    const agentId = regParsed.kind === 'inline'
      ? (regParsed.data?.agentId ?? regParsed.data?.agent?.id ?? regParsed.data?.data?.agentId)
      : (regParsed.summary?.agentId ?? regParsed.summary?.agent?.id)
    assert.ok(agentId, 'agent_register returned agentId')

    const myWorkCall = await mcpCall(base, sid, 3, 'tools/call', {
      name: 'workspace_my_work',
      arguments: { workspaceId: 'ws-onboarding', agentId }
    })
    const myWorkBytes = Buffer.byteLength(myWorkCall.json.result.content[0].text, 'utf8')

    const bootstrapCall = await mcpCall(base, sid, 4, 'tools/call', {
      name: 'workspace_bootstrap',
      arguments: { workspaceId: 'ws-onboarding', agentId }
    })
    const bootstrapBytes = Buffer.byteLength(bootstrapCall.json.result.content[0].text, 'utf8')

    const totalBytes = regBytes + myWorkBytes + bootstrapBytes
    assert.ok(
      totalBytes < 18000,
      'full c-onboarding (register + my_work + default bootstrap) exceeded budget: ' + totalBytes + ' bytes'
    )
  })
})
