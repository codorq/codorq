import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { resolveOnboardingRoles, resolvePlainCheckInOnboarding } from '../src/agents/onboarding.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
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

test('plain c onboarding resolves safe default roles without lead', () => {
  assert.deepEqual(
    resolveOnboardingRoles({ model: 'gpt-5.5' }),
    { roles: ['dev'], roleSource: 'general_default', modelClass: 'general' }
  )
  assert.deepEqual(
    resolveOnboardingRoles({ model: 'gpt-5.3-codex-spark' }),
    { roles: ['docs_dev', 'maintenance_dev'], roleSource: 'helper_model_default', modelClass: 'helper' }
  )
  assert.deepEqual(
    resolveOnboardingRoles({ requestedRoles: ['lead', 'dev'], model: 'gpt-5.3-codex-spark' }),
    { roles: ['lead', 'dev'], roleSource: 'explicit' }
  )
  assert.deepEqual(
    resolveOnboardingRoles({ reclaimedRoles: ['lead', 'frontend_dev'], model: 'gpt-5.5' }),
    { roles: ['frontend_dev'], roleSource: 'reclaimed' }
  )
  assert.deepEqual(
    resolveOnboardingRoles({
      reclaimedRoles: ['lead', 'frontend_dev'],
      launchRosterRoles: ['backend_dev'],
      model: 'gpt-5.3-codex-spark'
    }),
    { roles: ['frontend_dev'], roleSource: 'reclaimed' }
  )
  assert.deepEqual(
    resolveOnboardingRoles({ launchRosterRoles: ['backend_dev'], model: 'gpt-5.3-codex-spark' }),
    { roles: ['backend_dev'], roleSource: 'launch_roster' }
  )
})

test('plain c onboarding refuses ambiguous family instead of guessing', () => {
  const resolved = resolvePlainCheckInOnboarding({
    model: 'gpt-5.5'
  })

  assert.equal(resolved.ok, false)
  if (!resolved.ok) {
    assert.deepEqual(resolved.missing, ['family'])
    assert.match(resolved.message, /CODORQ_AGENT_FAMILY/)
  }
})

test('MCP agent_register accepts omitted roles and reports default source', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws-plain-c', title: 'Plain C', paths: ['/tmp/ws-plain-c'] })
    const sessionId = await initializeSession(base)

    const envelope = await mcpCall(base, sessionId, 2, 'agent_register', {
      workspaceId: 'ws-plain-c',
      family: 'codex',
      model: 'gpt-5.3-codex-spark'
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.roles, ['docs_dev', 'maintenance_dev'])
    assert.deepEqual((payload.onboarding as any).roleSource, 'helper_model_default')
    assert.equal(payload.isLead, false)
  })
})

test('MCP agent_register preserves explicit roles when roles are supplied', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws-explicit', title: 'Explicit', paths: ['/tmp/ws-explicit'] })
    const sessionId = await initializeSession(base)

    const envelope = await mcpCall(base, sessionId, 2, 'agent_register', {
      workspaceId: 'ws-explicit',
      family: 'claude',
      model: 'claude-haiku-4-5',
      roles: ['dev']
    })
    const payload = readToolJson(envelope)
    assert.deepEqual(payload.roles, ['dev'])
    assert.deepEqual((payload.onboarding as any).roleSource, 'explicit')
  })
})

test('MCP agent_register with omitted roles preserves prior non-lead roles on reclaim and can bind a session', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws-reclaim', title: 'Reclaim', paths: ['/tmp/ws-reclaim'] })
    const mcpSessionId = await initializeSession(base)
    const prior = readToolJson(await mcpCall(base, mcpSessionId, 2, 'agent_register', {
      workspaceId: 'ws-reclaim',
      family: 'codex',
      roles: ['lead', 'frontend_dev'],
      sessionId: 'old-session',
      metadata: { displayName: 'codex-reclaim' }
    }))
    assert.ok(prior.agentId, 'the original transport must own the identity before reclaim')
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(prior.agentId)

    const envelope = await mcpCall(base, mcpSessionId, 2, 'agent_register', {
      workspaceId: 'ws-reclaim',
      family: 'codex',
      priorAgentId: prior.agentId
    })
    const payload = readToolJson(envelope)
    assert.deepEqual(payload.roles, ['frontend_dev'])
    assert.deepEqual((payload.onboarding as any).roleSource, 'reclaimed')
    assert.equal(payload.isLead, false)

    await mcpCall(base, mcpSessionId, 3, 'session_start', {
      workspaceId: 'ws-reclaim',
      agentId: payload.agentId,
      sessionId: payload.sessionId,
      projectPath: '/tmp/ws-reclaim'
    })
    const runtimeSession = await service.getRuntimeSessionByIdAsync(String(payload.sessionId))
    assert.equal(runtimeSession?.agentId, payload.agentId)
  })
})

test('MCP agent_register lets launch-roster metadata override default roles', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws-roster', title: 'Roster', paths: ['/tmp/ws-roster'] })
    const sessionId = await initializeSession(base)

    const envelope = await mcpCall(base, sessionId, 2, 'agent_register', {
      workspaceId: 'ws-roster',
      family: 'antigravity',
      model: 'Gemini 3.5 Flash (Low)',
      metadata: { launchRosterRole: 'backend_dev' }
    })
    const payload = readToolJson(envelope)
    assert.deepEqual(payload.roles, ['backend_dev'])
    assert.deepEqual((payload.onboarding as any).roleSource, 'launch_roster')
  })
})

test('MCP agent_register with omitted roles preserves reclaimed roles over launch-roster metadata', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws-reclaim-roster', title: 'Reclaim Roster', paths: ['/tmp/ws-reclaim-roster'] })
    const sessionId = await initializeSession(base)
    const prior = readToolJson(await mcpCall(base, sessionId, 2, 'agent_register', {
      workspaceId: 'ws-reclaim-roster',
      family: 'codex',
      roles: ['lead', 'frontend_dev'],
      sessionId: 'old-reclaim-roster-session',
      metadata: { displayName: 'codex-reclaim-roster' }
    }))
    assert.ok(prior.agentId, 'the original transport must own the identity before reclaim')
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(prior.agentId)

    const envelope = await mcpCall(base, sessionId, 2, 'agent_register', {
      workspaceId: 'ws-reclaim-roster',
      family: 'codex',
      priorAgentId: prior.agentId,
      metadata: { launchRosterRole: 'backend_dev' }
    })
    const payload = readToolJson(envelope)
    assert.deepEqual(payload.roles, ['frontend_dev'])
    assert.deepEqual((payload.onboarding as any).roleSource, 'reclaimed')
    assert.equal(payload.isLead, false)
  })
})

async function withRuntime<T>(fn: (base: string, service: MemoryService) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-plain-c-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir, longTermMemoryPath },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  try {
    return await fn(`http://${runtime.host}:${runtime.port}${runtime.path}`, service)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function initializeSession(base: string): Promise<string> {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'plain-c-test', version: '1.0.0' }
      }
    })
  })
  assert.equal(response.status, 200)
  const sessionId = response.headers.get('mcp-session-id')
  assert.ok(sessionId)
  return sessionId
}

async function mcpCall(
  base: string,
  mcpSessionId: string,
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<{ result?: { content?: Array<{ type: string; text: string }>; isError?: boolean }; error?: unknown }> {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
      'connection': 'close',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': mcpSessionId
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  const line = text.split('\n').find((entry) => entry.startsWith('data: '))
  assert.ok(line, text)
  return JSON.parse(line.slice('data: '.length))
}

function readToolJson(envelope: { result?: { content?: Array<{ type: string; text: string }>; isError?: boolean } }): Record<string, unknown> {
  const content = envelope.result?.content
  assert.ok(content && content.length > 0, 'tool result missing content')
  const first = content[0]
  assert.equal(first.type, 'text')
  assert.notEqual(envelope.result?.isError, true, first.text)
  const parsed = JSON.parse(first.text) as Record<string, unknown>
  if (parsed.kind === 'inline' && parsed.data && typeof parsed.data === 'object') {
    return parsed.data as Record<string, unknown>
  }
  if (parsed.kind === 'file-ref' && parsed.summary && typeof parsed.summary === 'object') {
    return parsed.summary as Record<string, unknown>
  }
  return parsed
}
