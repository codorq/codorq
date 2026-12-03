import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Drives the registered approval_resolve handler over HTTP: the threat (P0-2) is an agent
// approving its own protected-command request with decidedBy "HUMAN", so the check has to hold
// at the transport boundary where the caller's identity is established, not only in the core.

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

function toolPayload(response: { json: any }): any {
  return JSON.parse(response.json.result.content[0].text)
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
  const payload = toolPayload(res)
  const agentId = payload.kind === 'file-ref'
    ? payload.summary.agentId
    : (payload.data?.agentId || payload.agentId || payload.data?.agent?.id || payload.agent?.id || payload.id)
  assert.ok(agentId, 'agent_register returned an agent id')
  // session_start is what binds this transport to the agent's runtime session; a real agent's
  // hooks do the same right after registration.
  await mcpCall(base, transportId, 3, 'tools/call', {
    name: 'session_start',
    arguments: { workspaceId, agentId, sessionId: runtimeSessionId }
  })
  return agentId as string
}

test('approval_resolve over MCP refuses self-approval, cross-workspace and human claims, and records agent decisions', async () => {
  const db = await createTestMemoryDb()
  // The host readers stand in for ioreg, tmux and ps, which approval authority does not depend on.
  // agent_register and session_start each sync the agent's pane title (server.ts:5500/5502, :5711),
  // which takes one identity pane snapshot. That is the only tmux command these pane-less agents
  // need, and it answers "no tmux server", so no title is written. Every other tmux, process-list
  // or process-start read is recorded, answered without host access, and must stay empty.
  const nativeCalls = { hostMachineId: 0, identitySnapshots: 0, unexpectedTmux: [] as string[], processLister: [] as number[], processStartTime: [] as number[] }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    hostMachineIdReader: () => {
      nativeCalls.hostMachineId++
      return 'approval-authz-host'
    },
    tmuxRunner: (args) => {
      const identitySnapshot = args.length === 4 && args[0] === 'list-panes' && args[1] === '-a' && args[2] === '-F' && args[3] === IDENTITY_PANE_FORMAT
      if (identitySnapshot) nativeCalls.identitySnapshots++
      else nativeCalls.unexpectedTmux.push(args.join(' '))
      return { status: 1, stdout: '', stderr: 'no tmux server in this fixture' }
    },
    processLister: (panePid) => {
      nativeCalls.processLister.push(panePid)
      return []
    },
    processStartTimeReader: (pid) => {
      nativeCalls.processStartTime.push(pid)
      return null
    }
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-approval-authz-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const wsId = 'ws-approval-authz'
    const otherWsId = 'ws-approval-authz-other'
    await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
    await service.upsertWorkspaceAsync({ id: otherWsId, title: otherWsId, paths: [`/tmp/${otherWsId}`] })

    const requesterTransport = await openTransport(base)
    const requesterId = await registerAgent(base, requesterTransport, wsId, 'sess-requester', ['dev'])
    const leadTransport = await openTransport(base)
    const leadId = await registerAgent(base, leadTransport, wsId, 'sess-lead', ['lead'])
    const outsiderTransport = await openTransport(base)
    await registerAgent(base, outsiderTransport, otherWsId, 'sess-outsider', ['lead'])
    const anonymousTransport = await openTransport(base)

    const previousWebBaseUrl = process.env.CODORQ_WEB_BASE_URL
    process.env.CODORQ_WEB_BASE_URL = 'http://127.0.0.1:4199'
    const created = toolPayload(await mcpCall(base, requesterTransport, 4, 'tools/call', {
      name: 'approval_create',
      arguments: { workspaceId: wsId, sessionId: 'sess-requester', agentId: requesterId, requestType: 'shell', description: 'run a protected command' }
    }))
    if (previousWebBaseUrl === undefined) delete process.env.CODORQ_WEB_BASE_URL
    else process.env.CODORQ_WEB_BASE_URL = previousWebBaseUrl
    const approvalId = created.approval.id as string
    // Task 3f6ec8e2: the requester gets the exact Cockpit link to hand the operator. Run from
    // source there is no built CLI, so no command is invented.
    assert.equal(created.operatorLinks.url, `http://127.0.0.1:4199/app?namespace=work&workspaceId=${wsId}&approvalId=${approvalId}#home/needs-you`)
    assert.equal(created.operatorLinks.approveCommand, undefined)
    assert.match(created.operatorLinks.commandsUnavailableReason, /no built CLI/)

    const attempt = async (transport: string, args: Record<string, unknown>) => {
      const res = await mcpCall(base, transport, 5, 'tools/call', { name: 'approval_resolve', arguments: { id: approvalId, status: 'approved', ...args } })
      return toolText(res)
    }

    assert.match(await attempt(requesterTransport, { decidedBy: 'HUMAN' }), /refused \(self_approval\)/)
    assert.match(await attempt(requesterTransport, { decidedBy: 'HUMAN', actorAgentId: leadId }), /refused \((actor_mismatch|self_approval)\)/)
    assert.match(await attempt(outsiderTransport, { decidedBy: 'outsider' }), /refused \(cross_workspace\)/)
    assert.match(await attempt(anonymousTransport, { decidedBy: 'nobody' }), /refused \(unbound_agent\)/)
    // A never-registered transport naming another live agent must not become that agent: the
    // argument-based identity bootstrap may keep liveness working, but it is not an occupant.
    assert.match(await attempt(anonymousTransport, { decidedBy: 'nobody', actorAgentId: leadId }), /refused \(unbound_agent\)/)
    assert.match(await attempt(anonymousTransport, { decidedBy: 'nobody' }), /refused \(unbound_agent\)/, 'the inferred binding does not become verified on the next call')
    assert.match(await attempt(anonymousTransport, { decidedBy: 'nobody', actorAgentId: requesterId }), /refused \(unbound_agent\)/)
    assert.match(await attempt(leadTransport, { decidedBy: 'operator' }), /refused \(human_claim\)/)
    assert.equal((await service.getApprovalRequestByIdAsync(approvalId))?.status, 'pending', 'every refusal left the request pending')

    const resolved = toolPayload(await mcpCall(base, leadTransport, 6, 'tools/call', {
      name: 'approval_resolve',
      arguments: { id: approvalId, status: 'approved', decidedBy: 'cx-lead', actorAgentId: leadId }
    }))
    assert.equal(resolved.ok, true)
    assert.equal(resolved.approval.status, 'approved')
    assert.equal(resolved.approval.decidedByKind, 'agent')
    assert.equal(resolved.approval.metadata.decidedByAgentId, leadId)

    assert.equal(nativeCalls.hostMachineId > 0, true, 'session_start read the injected host machine id')
    assert.equal(nativeCalls.identitySnapshots, 6, 'one pane-title identity snapshot per agent_register and session_start of the 3 registered agents')
    assert.equal(JSON.stringify(nativeCalls.unexpectedTmux), '[]', 'no other tmux command was reached')
    assert.equal(JSON.stringify(nativeCalls.processLister), '[]', 'no pane process listing was reached')
    assert.equal(JSON.stringify(nativeCalls.processStartTime), '[]', 'no process start time was read')
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
