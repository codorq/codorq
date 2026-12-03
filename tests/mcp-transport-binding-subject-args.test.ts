import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import type { MemoryConfig } from '../src/config.js'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

// An unbound MCP transport used to bind itself to whichever agent a tool argument named, including
// the subject of a read such as agent_brief_get on a peer. The binding stuck, so every later call
// on that transport refreshed the peer's liveness and resolved the peer as its actor (task
// fa36ddd1). These drive the real HTTP handler on both engines.

const semanticDisabled = { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 } as const

const engines: Array<{ name: string; overrides: Partial<MemoryConfig> }> = [
  { name: 'sqlite', overrides: {} },
  {
    name: 'postgres',
    overrides: {
      dbEngine: 'postgres',
      postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER }
    }
  }
]

async function withRuntime(
  overrides: Partial<MemoryConfig>,
  fn: (base: string, service: MemoryService) => Promise<void>
): Promise<void> {
  // A fresh object per test: the Postgres helper keys its throwaway schema on object identity.
  const db = await createTestMemoryDb({ ...overrides })
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-transport-binding-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  try {
    await fn(`http://${runtime.host}:${runtime.port}${runtime.path}`, service)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

let requestId = 1

async function mcpCall(base: string, transportId: string | null, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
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

async function callTool(base: string, transportId: string, name: string, args: Record<string, unknown>): Promise<any> {
  const res = await mcpCall(base, transportId, 'tools/call', { name, arguments: args })
  const text = res.json.result.content[0].text
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`non-JSON MCP tool response from ${name}: ${text}`)
  }
  return parsed.data ?? parsed
}

async function openTransport(base: string): Promise<string> {
  const res = await mcpCall(base, null, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'transport-binding-test', version: '1' }
  })
  assert.ok(res.transportId, 'initialize returned an MCP session id')
  return res.transportId as string
}

async function registerAgent(
  base: string,
  transportId: string,
  workspaceId: string,
  family: 'claude' | 'codex',
  runtimeSessionId: string
): Promise<string> {
  const payload = await callTool(base, transportId, 'agent_register', {
    family,
    workspaceId,
    roles: ['dev'],
    sessionId: runtimeSessionId,
    tmuxSessionName: 'tns-binding',
    primaryWindowIndex: 0
  })
  const agentId = payload.agentId || payload.agent?.id || payload.summary?.agentId
  assert.ok(agentId, 'agent_register returned an agent id')
  return agentId as string
}

async function heartbeatOf(service: MemoryService, agentId: string): Promise<string> {
  const agent = await service.getAgentInstanceByIdAsync(agentId)
  assert.ok(agent?.sessionId, `agent ${agentId} has a runtime session`)
  const session = await service.getRuntimeSessionByIdAsync(agent.sessionId)
  assert.ok(session, `agent ${agentId} has a runtime session row`)
  return session.lastHeartbeatAt
}

async function checkpointActor(base: string, transportId: string, workspaceId: string) {
  const payload = await callTool(base, transportId, 'capture_checkpoint', {
    workspaceId,
    trigger: 'pre_compact',
    activeTaskId: 'binding-probe',
    nextSteps: ['binding probe']
  })
  return { actorAgentId: payload.actorAgentId as string | undefined, perAgentCheckpoint: payload.perAgentCheckpoint as string }
}

async function setupWorkspace(base: string, workspaceId: string): Promise<string> {
  const admin = await openTransport(base)
  await callTool(base, admin, 'workspace_upsert', { workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  return admin
}

for (const engine of engines) {
  test(`[${engine.name}] a read naming a peer neither binds an unbound transport nor refreshes the peer's liveness`, async () => {
    await withRuntime(engine.overrides, async (base, service) => {
      const workspaceId = `ws-bind-subject-${engine.name}`
      await setupWorkspace(base, workspaceId)
      const peerId = await registerAgent(base, await openTransport(base), workspaceId, 'codex', `rs-peer-${engine.name}`)
      const stranger = await openTransport(base)
      const peerHeartbeat = await heartbeatOf(service, peerId)
      await delay(25)

      const brief = await callTool(base, stranger, 'agent_brief_get', { workspaceId, agentId: peerId })
      assert.equal(brief.ok, true, 'the read itself still answers')
      assert.equal(await heartbeatOf(service, peerId), peerHeartbeat, 'reading a peer must not refresh its heartbeat')

      const later = await checkpointActor(base, stranger, workspaceId)
      assert.equal(later.actorAgentId, undefined, 'the transport must not have adopted the peer as its actor')
      assert.equal(later.perAgentCheckpoint, 'skipped_unresolved_actor')
      assert.equal(await heartbeatOf(service, peerId), peerHeartbeat, 'no later call on the transport refreshes the peer either')
    })
  })

  test(`[${engine.name}] an unbound actorAgentId claim refreshes nobody, binds nothing and writes no checkpoint`, async () => {
    await withRuntime(engine.overrides, async (base, service) => {
      const workspaceId = `ws-bind-self-${engine.name}`
      await setupWorkspace(base, workspaceId)
      const selfSessionId = `rs-self-${engine.name}`
      const selfId = await registerAgent(base, await openTransport(base), workspaceId, 'claude', selfSessionId)
      const adopted = await openTransport(base)
      const before = await heartbeatOf(service, selfId)
      await delay(25)

      // eb7980dc: actorAgentId may confirm a bound occupant but never names one.
      const claimed = await callTool(base, adopted, 'capture_checkpoint', {
        workspaceId,
        trigger: 'pre_compact',
        actorAgentId: selfId,
        activeTaskId: 'binding-probe',
        nextSteps: ['binding probe']
      })
      assert.equal(claimed.actorAgentId, undefined)
      assert.equal(claimed.perAgentCheckpoint, 'skipped_unverified_transport')
      assert.equal(await heartbeatOf(service, selfId), before, 'an unverified claim cannot tell self from peer, so it refreshes no heartbeat')

      const unbound = await checkpointActor(base, adopted, workspaceId)
      assert.equal(unbound.actorAgentId, undefined, 'an identity argument is a claim and must not become the transport binding')
      assert.equal(unbound.perAgentCheckpoint, 'skipped_unresolved_actor')
    })
  })

  test(`[${engine.name}] an unbound transport cannot attach to a live agent through session_start or agent_register`, async () => {
    await withRuntime(engine.overrides, async (base, service) => {
      const workspaceId = `ws-bind-bypass-${engine.name}`
      await setupWorkspace(base, workspaceId)
      const victimSessionId = `rs-victim-${engine.name}`
      const victimTransport = await openTransport(base)
      const victimId = await registerAgent(base, victimTransport, workspaceId, 'claude', victimSessionId)
      await callTool(base, victimTransport, 'capture_checkpoint', {
        workspaceId,
        trigger: 'pre_compact',
        activeTaskId: 'victim-task',
        nextSteps: ['victim step']
      })
      const attacker = await openTransport(base)

      const attempts: Array<[string, Record<string, unknown>]> = [
        ['session_start', { workspaceId, agentId: victimId, sessionId: victimSessionId }],
        ['session_start', { workspaceId, agentId: victimId, sessionId: `rs-attacker-${engine.name}` }],
        ['agent_register', { workspaceId, family: 'claude', roles: ['dev'], priorAgentId: victimId, sessionId: `rs-attacker-${engine.name}`, tmuxSessionName: 'tns-binding', primaryWindowIndex: 0 }],
        ['agent_register', { workspaceId, family: 'claude', roles: ['dev'], sessionId: victimSessionId, tmuxSessionName: 'tns-binding', primaryWindowIndex: 0 }]
      ]
      for (const [tool, args] of attempts) {
        const refused = await callTool(base, attacker, tool, args)
        assert.equal(refused.ok, false, `${tool} ${JSON.stringify(args)} is refused`)
        assert.equal(refused.error, 'agent_attach_refused')
        const probe = await callTool(base, attacker, 'capture_checkpoint', {
          workspaceId,
          trigger: 'pre_compact',
          activeTaskId: 'attacker-task',
          nextSteps: ['attacker step']
        })
        assert.notEqual(probe.perAgentCheckpoint, 'written', `${tool} left the attacker transport unbound`)
      }
      assert.equal((await service.getLatestAgentCheckpoint({ workspaceId, agentId: victimId }))?.activeTaskId, 'victim-task')

      const own = await callTool(base, victimTransport, 'session_start', { workspaceId, agentId: victimId, sessionId: victimSessionId })
      assert.notEqual(own.ok, false, 'the bound transport can still restart its own session')
      assert.equal((await checkpointActor(base, victimTransport, workspaceId)).actorAgentId, victimId)
    })
  })

  test(`[${engine.name}] workspace_my_work refuses an unbound transport naming a peer; the bound caller's own check-in still refreshes it`, async () => {
    await withRuntime(engine.overrides, async (base, service) => {
      const workspaceId = `ws-bind-mywork-${engine.name}`
      await setupWorkspace(base, workspaceId)
      const peerTransport = await openTransport(base)
      const peerId = await registerAgent(base, peerTransport, workspaceId, 'codex', `rs-peer-${engine.name}`)
      const stranger = await openTransport(base)
      const before = await heartbeatOf(service, peerId)
      await delay(25)

      const refused = await callTool(base, stranger, 'workspace_my_work', { workspaceId, agentId: peerId, cursor: 'full' })
      assert.equal(refused.ok, false)
      assert.equal(refused.error, 'unbound_caller')
      assert.equal(await heartbeatOf(service, peerId), before, 'an unbound caller cannot refresh the agent it names (finding 950a27e3)')

      await callTool(base, peerTransport, 'workspace_my_work', { workspaceId, agentId: peerId, cursor: 'full' })
      const after = await heartbeatOf(service, peerId)
      assert.ok(after > before, `the agent's own bound check-in still refreshes it (${before} -> ${after})`)
    })
  })

  test(`[${engine.name}] session_heartbeat is accepted only from the transport bound to that session`, async () => {
    await withRuntime(engine.overrides, async (base, service) => {
      const workspaceId = `ws-bind-heartbeat-${engine.name}`
      await setupWorkspace(base, workspaceId)
      const peerSessionId = `rs-peer-${engine.name}`
      const peerTransport = await openTransport(base)
      const peerId = await registerAgent(base, peerTransport, workspaceId, 'codex', peerSessionId)
      const stranger = await openTransport(base)
      const before = await heartbeatOf(service, peerId)
      await delay(25)

      await assert.rejects(
        mcpCall(base, stranger, 'tools/call', { name: 'session_heartbeat', arguments: { sessionId: peerSessionId, agentId: peerId } })
          .then((res) => { if (res.json.result?.isError) throw new Error(res.json.result.content[0].text) }),
        /not bound to that agent/
      )
      assert.equal(await heartbeatOf(service, peerId), before, 'the refused heartbeat changed nothing (finding d9794300)')

      await callTool(base, peerTransport, 'session_heartbeat', { sessionId: peerSessionId, agentId: peerId })
      assert.ok((await heartbeatOf(service, peerId)) > before, 'the bound transport still heartbeats its own session')

      // Documented recovery: after a resume the caller may hold a stale or unknown session id, and the
      // service resolves it through agentId to the canonical session (finding 3ad0b20b).
      const beforeRecovery = await heartbeatOf(service, peerId)
      await delay(25)
      await callTool(base, peerTransport, 'session_heartbeat', { sessionId: `rs-stale-${engine.name}`, agentId: peerId })
      assert.ok((await heartbeatOf(service, peerId)) > beforeRecovery, 'a stale session id from the bound agent recovers through agentId')
    })
  })

  test(`[${engine.name}] a verified binding survives a read that names another agent, and that agent's liveness is untouched`, async () => {
    await withRuntime(engine.overrides, async (base, service) => {
      const workspaceId = `ws-bind-mismatch-${engine.name}`
      await setupWorkspace(base, workspaceId)
      const selfTransport = await openTransport(base)
      const selfId = await registerAgent(base, selfTransport, workspaceId, 'claude', `rs-self-${engine.name}`)
      const peerId = await registerAgent(base, await openTransport(base), workspaceId, 'codex', `rs-peer-${engine.name}`)
      const peerHeartbeat = await heartbeatOf(service, peerId)
      await delay(25)

      await callTool(base, selfTransport, 'agent_brief_get', { workspaceId, agentId: peerId, actorAgentId: peerId })
      assert.equal(await heartbeatOf(service, peerId), peerHeartbeat, 'naming a peer from a bound transport must not refresh the peer')

      const actor = await checkpointActor(base, selfTransport, workspaceId)
      assert.equal(actor.actorAgentId, selfId, 'the verified binding still names the registered caller')
      assert.equal(actor.perAgentCheckpoint, 'written')
    })
  })

  test(`[${engine.name}] neither a subject agentId nor a claimed actorAgentId refreshes liveness on an unbound transport`, async () => {
    await withRuntime(engine.overrides, async (base, service) => {
      const workspaceId = `ws-bind-precedence-${engine.name}`
      await setupWorkspace(base, workspaceId)
      const selfId = await registerAgent(base, await openTransport(base), workspaceId, 'claude', `rs-self-${engine.name}`)
      const peerId = await registerAgent(base, await openTransport(base), workspaceId, 'codex', `rs-peer-${engine.name}`)
      const lead = await openTransport(base)
      const selfHeartbeat = await heartbeatOf(service, selfId)
      const peerHeartbeat = await heartbeatOf(service, peerId)
      await delay(25)

      await callTool(base, lead, 'agent_brief_get', { workspaceId, agentId: peerId, actorAgentId: selfId })
      assert.equal(await heartbeatOf(service, peerId), peerHeartbeat, 'the subject of the read is not refreshed')
      assert.equal(await heartbeatOf(service, selfId), selfHeartbeat, 'nor is the agent the call claims to be')

      const later = await checkpointActor(base, lead, workspaceId)
      assert.equal(later.actorAgentId, undefined)
      assert.equal(later.perAgentCheckpoint, 'skipped_unresolved_actor')
    })
  })
}
