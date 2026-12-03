import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function withRuntime<T>(fn: (base: string, service: MemoryService) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? defaultTmuxRunner(args)
  })
  providers.set(service, provider)
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-prior-agent-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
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

async function initializeMcp(base: string): Promise<string> {
  const response = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    })
  })
  const id = response.headers.get('mcp-session-id')
  assert.ok(id)
  return id!
}

async function mcpCall(base: string, sid: string, id: number, name: string, args: Record<string, unknown>) {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
      'connection': 'close',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': sid
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  const line = text.split('\n').find((entry) => entry.startsWith('data: '))
  assert.ok(line, text)
  return JSON.parse(line.slice('data: '.length))
}

// agent_unregister acts only for the verified transport occupant (finding d9794300), so the
// transport is bound the way the agent's own session_start binds it before it unregisters itself.
async function bindTransportToAgent(base: string, sid: string, workspaceId: string, agentId: string, sessionId: string) {
  const payload = readToolJson(await mcpCall(base, sid, 2, 'session_start', { workspaceId, agentId, sessionId }))
  assert.equal(payload.ok, true, 'the owning transport must rebind successfully')
}

function readToolJson(envelope: { result?: { isError?: boolean; content?: Array<{ type: string; text: string }> } }): Record<string, unknown> {
  assert.notEqual(envelope.result?.isError, true, JSON.stringify(envelope.result))
  const content = envelope.result?.content
  assert.ok(content && content.length > 0)
  const parsed = JSON.parse(content[0].text) as Record<string, unknown>
  if (parsed.kind === 'inline' && parsed.data && typeof parsed.data === 'object') return parsed.data as Record<string, unknown>
  if (parsed.kind === 'file-ref' && parsed.summary && typeof parsed.summary === 'object') return parsed.summary as Record<string, unknown>
  return parsed
}

// Lifecycle tests act through the transport that originally registered the identity. A new
// transport cannot acquire an existing identity from public ids after eb7980dc.
async function registerAgentOnTransport(base: string, sid: string, input: Record<string, unknown>) {
  const payload = readToolJson(await mcpCall(base, sid, 3, 'agent_register', input))
  assert.equal(payload.ok, true, 'fixture registration must succeed')
  assert.equal(typeof payload.agentId, 'string')
  return { id: payload.agentId as string }
}

test('agent_register honors explicit priorAgentId hint to reclaim stopped slot', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const sid = await initializeMcp(base)
    const seed = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'seed-session',
      metadata: { displayName: 'claude-1' }
    })
    const sibling = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sibling-session',
      metadata: { displayName: 'claude-2' }
    })
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id IN (?, ?)").run(seed.id, sibling.id)

    const envelope = await mcpCall(base, sid, 10, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      priorAgentId: seed.id
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.agentId, seed.id, 'priorAgentId hint must reclaim the named slot in place even when multiple expired siblings exist')

    const reclaimed = await service.getAgentInstanceByIdAsync(seed.id)
    assert.equal(reclaimed?.status, 'active')
    const untouched = await service.getAgentInstanceByIdAsync(sibling.id)
    assert.equal(untouched?.status, 'expired', 'unrelated expired sibling must not be reclaimed')
  })
})

test('agent_register priorAgentId plus session_start clears rotated stale state', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws-rotate-rebind', title: 'Rotate Rebind', paths: ['/tmp/ws-rotate-rebind'] })

    // The rotated slot is reclaimed by the transport that registered it: since task f97337d3 a
    // fresh transport cannot reclaim a lapsed identity by priorAgentId alone.
    const sid = await initializeMcp(base)
    const seed = { id: readToolJson(await mcpCall(base, sid, 14, 'agent_register', {
      workspaceId: 'ws-rotate-rebind',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'rotate-seed-session',
      metadata: { displayName: 'codex-rotate' }
    })).agentId as string }
    await service.unregisterAgentInstanceAsync(seed.id, 'rotate')
    const rotated = await service.getAgentInstanceByIdAsync(seed.id)
    assert.equal(rotated?.status, 'expired')
    assert.equal(rotated?.exitReason, 'rotate')

    providers.get(service)!.declare({ id: '%99999', session: 'tns-codorq-ws-rotate-rebind', window: 1, index: 99999, family: 'codex' })
    const registered = readToolJson(await mcpCall(base, sid, 15, 'agent_register', {
      workspaceId: 'ws-rotate-rebind',
      family: 'codex',
      roles: ['dev'],
      priorAgentId: seed.id,
      pid: process.pid,
      tmuxSessionName: 'tns-codorq-ws-rotate-rebind',
      primaryWindowIndex: 1,
      tmuxPaneIndex: 99999,
      primaryPaneId: '%99999'
    }))
    assert.equal(registered.agentId, seed.id, 'priorAgentId must reclaim the rotated slot in place')
    assert.equal(registered.presenceRemediation, undefined, 'primaryPaneId/session_start evidence must satisfy presence remediation')
    assert.equal(typeof registered.sessionId, 'string')

    const compactSessionStart = readToolJson(await mcpCall(base, sid, 16, 'session_start', {
      workspaceId: 'ws-rotate-rebind',
      agentId: seed.id,
      sessionId: registered.sessionId
    }))
    assert.equal(compactSessionStart.detail, 'compact')
    const compactSession = compactSessionStart.session as Record<string, unknown>
    assert.equal(compactSession.agentId, seed.id)
    assert.equal(compactSession.sessionId, registered.sessionId)
    assert.equal(compactSession.startedAt, undefined, 'default session_start must not echo lifecycle history')
    assert.equal(compactSession.metadata, undefined, 'default session_start must not echo arbitrary session metadata')

    const fullSessionStart = readToolJson(await mcpCall(base, sid, 17, 'session_start', {
      workspaceId: 'ws-rotate-rebind',
      agentId: seed.id,
      sessionId: registered.sessionId,
      detail: 'full'
    }))
    assert.equal(fullSessionStart.detail, 'full')
    assert.equal(typeof (fullSessionStart.session as Record<string, unknown>).startedAt, 'string')
    assert.ok(JSON.stringify(compactSessionStart).length < JSON.stringify(fullSessionStart).length)

    await mcpCall(base, sid, 18, 'session_heartbeat', {
      sessionId: registered.sessionId,
      agentId: seed.id,
      pid: process.pid
    })

    const compactUpdate = readToolJson(await mcpCall(base, sid, 19, 'agent_update', {
      agentId: seed.id,
      metadata: { activityState: 'active' }
    }))
    assert.equal(compactUpdate.ok, true)
    assert.equal(compactUpdate.detail, 'compact')
    const compactAgent = compactUpdate.agent as Record<string, unknown>
    assert.equal(compactAgent.id, seed.id)
    assert.equal(compactAgent.status, 'active')
    assert.equal(compactAgent.registeredAt, undefined, 'default agent_update must not echo lifecycle history')
    assert.equal(compactAgent.metadata, undefined, 'default agent_update must not echo arbitrary agent metadata')

    const update = readToolJson(await mcpCall(base, sid, 20, 'agent_update', {
      agentId: seed.id,
      detail: 'full'
    }))
    const agent = update.agent as Record<string, unknown>
    assert.equal(update.ok, true)
    assert.equal(update.detail, 'full')
    assert.equal(agent.id, seed.id)
    assert.equal(agent.status, 'active')
    assert.equal(agent.exitReason, undefined, 'reactivated rotated slot must not keep exitReason=rotate')
    assert.ok(JSON.stringify(compactUpdate).length < JSON.stringify(update).length)
    assert.equal(agent.isLive, true, 'agent_update liveness view must agree with fresh session_start/session_heartbeat state')
    assert.notEqual(agent.livenessSignal, 'stale')

    const reloaded = await service.getAgentInstanceByIdAsync(seed.id)
    assert.equal(reloaded?.status, 'active')
    assert.equal(reloaded?.exitReason, undefined)
    assert.equal(reloaded?.isLive, true)
  })
})

test('agent_register: caller-supplied warmStartFrom wins over priorAgentId hint', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const slotA = await service.registerAgentInstance({
      workspaceId: 'ws1', family: 'claude', roles: ['dev'],
      sessionId: 'a', metadata: { displayName: 'claude-A' }
    })
    const sid = await initializeMcp(base)
    const slotB = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws1', family: 'claude', roles: ['dev'],
      sessionId: 'b', metadata: { displayName: 'claude-B' }
    })
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id IN (?, ?)").run(slotA.id, slotB.id)

    const envelope = await mcpCall(base, sid, 11, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      priorAgentId: slotA.id,
      metadata: { warmStartFrom: slotB.id }
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.agentId, slotB.id, 'explicit metadata.warmStartFrom must take precedence over priorAgentId')
  })
})

test('agent_register honors metadata.priorAgentId legacy alias to reclaim stopped slot', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const sid = await initializeMcp(base)
    const seed = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws1', family: 'claude', roles: ['dev'],
      sessionId: 'seed-session', metadata: { displayName: 'claude-1' }
    })
    const sibling = await service.registerAgentInstance({
      workspaceId: 'ws1', family: 'claude', roles: ['dev'],
      sessionId: 'sibling-session', metadata: { displayName: 'claude-2' }
    })
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id IN (?, ?)").run(seed.id, sibling.id)

    const envelope = await mcpCall(base, sid, 12, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { priorAgentId: seed.id }
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.agentId, seed.id, 'legacy metadata.priorAgentId must map to warmStartFrom and reclaim the named slot')

    const reclaimed = await service.getAgentInstanceByIdAsync(seed.id)
    assert.equal(reclaimed?.status, 'active')
  })
})

test('agent_register: metadata.warmStartFrom wins over metadata.priorAgentId legacy alias', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const slotA = await service.registerAgentInstance({
      workspaceId: 'ws1', family: 'claude', roles: ['dev'],
      sessionId: 'a', metadata: { displayName: 'claude-A' }
    })
    const sid = await initializeMcp(base)
    const slotB = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws1', family: 'claude', roles: ['dev'],
      sessionId: 'b', metadata: { displayName: 'claude-B' }
    })
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id IN (?, ?)").run(slotA.id, slotB.id)

    const envelope = await mcpCall(base, sid, 13, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { warmStartFrom: slotB.id, priorAgentId: slotA.id }
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.agentId, slotB.id, 'explicit metadata.warmStartFrom must beat legacy metadata.priorAgentId')
  })
})

test('agent_register: top-level priorAgentId beats metadata.priorAgentId legacy alias', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const sid = await initializeMcp(base)
    const slotA = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws1', family: 'claude', roles: ['dev'],
      sessionId: 'a', metadata: { displayName: 'claude-A' }
    })
    const slotB = await service.registerAgentInstance({
      workspaceId: 'ws1', family: 'claude', roles: ['dev'],
      sessionId: 'b', metadata: { displayName: 'claude-B' }
    })
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id IN (?, ?)").run(slotA.id, slotB.id)

    const envelope = await mcpCall(base, sid, 14, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      priorAgentId: slotA.id,
      metadata: { priorAgentId: slotB.id }
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.agentId, slotA.id, 'top-level priorAgentId must beat legacy metadata.priorAgentId when metadata.warmStartFrom absent')
  })
})

test('agent_unregister accepts reason=exit and returns it in the response envelope', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const sid = await initializeMcp(base)
    const agent = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'unreg-session'
    })

    await bindTransportToAgent(base, sid, 'ws1', agent.id, 'unreg-session')
    const envelope = await mcpCall(base, sid, 20, 'agent_unregister', {
      agentId: agent.id,
      reason: 'exit'
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.ok, true)
    assert.equal(payload.reason, 'exit')

    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.status, 'expired')
  })
})

test('agent_unregister is idempotent: repeated calls keep the slot expired and do not throw', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const sid = await initializeMcp(base)
    const agent = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'idempotent-session'
    })

    await bindTransportToAgent(base, sid, 'ws1', agent.id, 'idempotent-session')
    const first = readToolJson(await mcpCall(base, sid, 30, 'agent_unregister', { agentId: agent.id, reason: 'exit' }))
    assert.equal(first.ok, true)
    const afterFirst = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(afterFirst?.status, 'expired')

    // Unregister closes transport authority; public ids cannot authenticate a second MCP call.
    const second = await mcpCall(base, sid, 31, 'agent_unregister', { agentId: agent.id, reason: 'exit' })
    assert.equal(second.result?.isError, true)
    assert.match(second.result?.content?.[0]?.text || '', /^agent_unregister refused \(unbound_caller\)/)
    assert.deepEqual(await service.getAgentInstanceByIdAsync(agent.id), afterFirst, 'the refused transport cannot revive or mutate the slot')
    // Idempotent service cleanup remains a separate contract from transport authentication.
    assert.equal(await service.unregisterAgentInstanceAsync(agent.id, 'exit'), true)
    const afterSecond = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(afterSecond?.id, agent.id)
    assert.equal(afterSecond?.exitReason, 'exit')
    assert.equal(afterSecond?.status, 'expired', 'slot stays expired across repeated unregister calls')
    assert.deepEqual(afterSecond, afterFirst)
  })
})

test('agent_unregister rejects bogus reason via Zod schema', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'reject-session'
    })
    const sid = await initializeMcp(base)
    const envelope = await mcpCall(base, sid, 40, 'agent_unregister', { agentId: agent.id, reason: 'banana' })
    assert.equal(envelope.result?.isError, true, 'invalid reason must surface as a tool error')
  })
})

test('agent_unregister with rotate hands off compatible tasks to replaced agent', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws-rotate', title: 'Rotate WS', paths: ['/tmp/ws-rotate'] })

    const sid = await initializeMcp(base)
    const staleAgent = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws-rotate', family: 'codex', roles: ['dev'], sessionId: 'old-session'
    })
    const rotatedAgent = await service.registerAgentInstance({
      workspaceId: 'ws-rotate', family: 'claude', roles: ['dev'], sessionId: 'new-session'
    })
    // Bound before the task exists: session_start triggers an idle scan whose pin repair would
    // otherwise clear the fixture's assignment before the rotate runs.
    await bindTransportToAgent(base, sid, 'ws-rotate', staleAgent.id, 'old-session')

    const now = new Date().toISOString()
    service['db'].prepare(`
      INSERT INTO task_lists (id, title, agent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('work::workspace-ws-rotate', 'Rotate Workspace', 'codex', now, now)
    service['db'].prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, owner_agent, tags, created_at, updated_at, metadata_json, last_mcp_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'rotate-task-ready',
      'work::workspace-ws-rotate',
      'Task ready for rotated agent',
      'ready',
      2,
      1,
      'codex',
      '',
      now,
      now,
      JSON.stringify({
        workspaceId: 'ws-rotate',
        assignedAgentId: staleAgent.id,
        requiredRoles: ['dev'],
        namespace: 'work'
      }),
      null
    )

    const payload = readToolJson(await mcpCall(base, sid, 50, 'agent_unregister', {
      agentId: staleAgent.id,
      reason: 'rotate',
      replacedByAgentId: rotatedAgent.id
    }))
    assert.equal(payload.ok, true)

    const recoveredTask = await service['getTaskById']('rotate-task-ready')
    assert.equal(recoveredTask?.metadata?.assignedAgentId, rotatedAgent.id)
    assert.equal(recoveredTask?.metadata?.assignmentRecoveredFrom, staleAgent.id)
    assert.equal(recoveredTask?.metadata?.assignmentRecoveredTo, rotatedAgent.id)

    const oldAgent = await service['getAgentInstanceById'](staleAgent.id)
    assert.equal(oldAgent?.status, 'expired')
    assert.equal(oldAgent?.metadata?.replacedByAgentId, rotatedAgent.id)
  })
})

test('agent_unregister rotate keeps incompatible task unassigned', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws-rotate-fail', title: 'Rotate WS Fail', paths: ['/tmp/ws-rotate-fail'] })

    const sid = await initializeMcp(base)
    const staleAgent = await registerAgentOnTransport(base, sid, {
      workspaceId: 'ws-rotate-fail', family: 'codex', roles: ['dev'], sessionId: 'old-session-fail'
    })
    const rotatedAgent = await service.registerAgentInstance({
      workspaceId: 'ws-rotate-fail', family: 'claude', roles: ['dev'], sessionId: 'new-session-fail'
    })
    // Bound before the task exists: session_start triggers an idle scan whose pin repair would
    // otherwise clear the fixture's assignment before the rotate runs.
    await bindTransportToAgent(base, sid, 'ws-rotate-fail', staleAgent.id, 'old-session-fail')

    const now = new Date().toISOString()
    service['db'].prepare(`
      INSERT INTO task_lists (id, title, agent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('work::workspace-ws-rotate-fail', 'Rotate Workspace Fail', 'codex', now, now)
    service['db'].prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, owner_agent, tags, created_at, updated_at, metadata_json, last_mcp_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'rotate-task-incompatible',
      'work::workspace-ws-rotate-fail',
      'Task requiring lead should not rotate',
      'ready',
      2,
      1,
      'codex',
      '',
      now,
      now,
      JSON.stringify({
        workspaceId: 'ws-rotate-fail',
        assignedAgentId: staleAgent.id,
        requiredRoles: ['lead'],
        namespace: 'work'
      }),
      null
    )

    const payload = readToolJson(await mcpCall(base, sid, 51, 'agent_unregister', {
      agentId: staleAgent.id,
      reason: 'rotate',
      replacedByAgentId: rotatedAgent.id
    }))
    assert.equal(payload.ok, true)

    const recoveredTask = await service['getTaskById']('rotate-task-incompatible')
    assert.equal(recoveredTask?.metadata?.assignedAgentId, undefined)
    assert.equal(recoveredTask?.metadata?.assignmentRecoveredFrom, staleAgent.id)
    assert.equal(recoveredTask?.metadata?.assignmentRecoveredTo, undefined)
  })
})
