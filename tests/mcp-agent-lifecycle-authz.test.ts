import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Drives the registered agent_update / agent_unregister handlers over HTTP. Finding d9794300:
// an unbound transport naming a peer granted it the lead role and expired it, because both tools
// trusted the target agentId with no caller authorization. The caller must come from the verified
// transport occupant, exactly as approval_resolve and workspace_agent_prompt already require.

const semanticDisabled = {
  enabled: false,
  provider: 'local-hash' as const,
  model: 'test',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }

async function openDb(t: TestContext, engine: 'sqlite' | 'postgres') {
  if (engine === 'sqlite') return createTestMemoryDb()
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return null
    }
    throw error
  } finally {
    await probe.end()
  }
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connection': 'close',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

function toolText(response: { json: any }): string {
  return String(response.json.result.content[0].text)
}

async function openTransport(base: string): Promise<string> {
  const init = await mcpCall(base, null, 1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' }
  })
  return init.sessionId as string
}

async function registerAgent(base: string, transportId: string, workspaceId: string, runtimeSessionId: string, roles: string[]) {
  const res = await mcpCall(base, transportId, 3, 'tools/call', {
    name: 'agent_register',
    arguments: { family: 'claude', workspaceId, roles, sessionId: runtimeSessionId, metadata: { nonTerminal: true } }
  })
  const payload = JSON.parse(toolText(res))
  const agentId = payload.kind === 'file-ref'
    ? payload.summary.agentId
    : (payload.data?.agentId || payload.agentId || payload.data?.agent?.id || payload.agent?.id || payload.id)
  assert.ok(agentId, 'agent_register returned an agent id')
  await mcpCall(base, transportId, 3, 'tools/call', {
    name: 'session_start',
    arguments: { workspaceId, agentId, sessionId: runtimeSessionId }
  })
  return agentId as string
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: agent_update and agent_unregister authorize the verified caller, not the target agentId`, async (t) => {
    const db = await openDb(t, engine)
    if (!db) return
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled
    })
    const dataDir = mkdtempSync(join(tmpdir(), 'codorq-agent-lifecycle-authz-'))
    const runtime = await startMcpHttpServer(
      service,
      { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
      { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
    )
    const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
    try {
      const wsId = `ws-agent-lifecycle-authz-${engine}`
      const otherWsId = `${wsId}-other`
      await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
      await service.upsertWorkspaceAsync({ id: otherWsId, title: otherWsId, paths: [`/tmp/${otherWsId}`] })

      const leadTransport = await openTransport(base)
      const leadId = await registerAgent(base, leadTransport, wsId, `sess-lead-${engine}`, ['lead', 'reviewer'])
      await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: leadId, actorAgentId: leadId, trigger: 'manual', leadState: 'locked' })
      const devTransport = await openTransport(base)
      const devId = await registerAgent(base, devTransport, wsId, `sess-dev-${engine}`, ['dev'])
      const peerTransport = await openTransport(base)
      const peerId = await registerAgent(base, peerTransport, wsId, `sess-peer-${engine}`, ['dev'])
      const outsiderTransport = await openTransport(base)
      await registerAgent(base, outsiderTransport, otherWsId, `sess-outsider-${engine}`, ['lead'])
      const anonymousTransport = await openTransport(base)

      const update = async (transport: string, args: Record<string, unknown>) =>
        toolText(await mcpCall(base, transport, 5, 'tools/call', { name: 'agent_update', arguments: args }))
      const unregister = async (transport: string, args: Record<string, unknown>) =>
        toolText(await mcpCall(base, transport, 6, 'tools/call', { name: 'agent_unregister', arguments: args }))
      const rolesOf = async (agentId: string) => (await service.getAgentInstanceByIdAsync(agentId))?.roles ?? []
      const statusOf = async (agentId: string) => (await service.getAgentInstanceByIdAsync(agentId))?.status

      // The reviewer's probes: an unbound transport grants a peer lead and expires it.
      assert.match(await update(anonymousTransport, { agentId: devId, roles: ['dev', 'lead'] }), /agent_update refused \(unbound_caller\)/)
      assert.match(await unregister(anonymousTransport, { agentId: devId, reason: 'operator' }), /agent_unregister refused \(unbound_caller\)/)
      assert.match(await update(anonymousTransport, { agentId: devId, roles: ['reviewer'] }), /refused \(unbound_caller\)/, 'the inferred binding does not become verified on the next call')

      // A verified non-lead agent cannot change or remove a peer; nobody adds lead over MCP.
      assert.match(await update(peerTransport, { agentId: devId, roles: ['reviewer'] }), /agent_update refused \(not_self_or_lead\)/)
      assert.match(await unregister(peerTransport, { agentId: devId, reason: 'operator' }), /agent_unregister refused \(not_self_or_lead\)/)
      assert.match(await update(outsiderTransport, { agentId: devId, roles: ['reviewer'] }), /agent_update refused \(cross_workspace\)/)
      assert.match(await update(devTransport, { agentId: devId, roles: ['dev', 'lead'] }), /agent_update refused \(lead_role_grant\)/)
      assert.match(await update(leadTransport, { agentId: devId, roles: ['dev', 'lead'] }), /agent_update refused \(lead_role_grant\)/)

      assert.deepEqual(await rolesOf(devId), ['dev'], 'every refusal left the target roles unchanged')
      assert.equal(await statusOf(devId), 'active', 'every refusal left the target registered')

      // Legitimate flows: self from its own transport, and the lead for others.
      assert.match(await update(devTransport, { agentId: devId, roles: ['dev', 'reviewer'], model: 'claude-opus-5-5' }), /"ok": ?true/)
      assert.deepEqual(await rolesOf(devId), ['dev', 'reviewer'])
      assert.match(await update(leadTransport, { agentId: peerId, roles: ['dev', 'qa'] }), /"ok": ?true/)
      assert.deepEqual(await rolesOf(peerId), ['dev', 'qa'])
      assert.match(await update(leadTransport, { agentId: leadId, roles: ['lead', 'reviewer', 'qa'] }), /"ok": ?true/, 'keeping an existing lead role is not a grant')
      assert.match(await unregister(leadTransport, { agentId: peerId, reason: 'operator' }), /"ok": ?true/)
      assert.notEqual(await statusOf(peerId), 'active')
      assert.match(await update(leadTransport, { agentId: leadId, roles: ['reviewer'] }), /"ok": ?true/, 'dropping its own lead role stays allowed')
      assert.deepEqual(await rolesOf(leadId), ['reviewer'])
      assert.match(await unregister(devTransport, { agentId: devId, reason: 'exit' }), /"ok": ?true/)
      assert.notEqual(await statusOf(devId), 'active')
    } finally {
      await runtime.close()
      await db.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
}
