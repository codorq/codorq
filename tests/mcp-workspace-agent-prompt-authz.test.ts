import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

// The pane-prompt authorization has to hold at the transport boundary, where the caller's identity
// is established, not only in classifyWorkspaceAgentPromptCaller. The bypass this file pins
// (finding 7802b633) was invisible to a unit test of the classifier: an unregistered transport
// named another live agent in an ordinary argument and the dispatcher turned that claim into an
// occupant, so the classifier was handed a perfectly valid lead identity.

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
      Connection: 'close',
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
  const parsed = JSON.parse(response.json.result.content[0].text)
  return parsed.kind === 'inline' ? parsed.data : parsed
}

async function openTransport(base: string): Promise<string> {
  const init = await mcpCall(base, null, 1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' }
  })
  return init.sessionId as string
}

async function registerLeadClaimingAgent(base: string, transportId: string, workspaceId: string, runtimeSessionId: string) {
  const res = await mcpCall(base, transportId, 3, 'tools/call', {
    name: 'agent_register',
    arguments: {
      family: 'claude',
      workspaceId,
      roles: ['lead'],
      sessionId: runtimeSessionId,
      claimLeadIfMissing: true,
      metadata: { nonTerminal: true }
    }
  })
  const payload = toolPayload(res)
  const agentId = payload.summary?.agentId || payload.agentId || payload.agent?.id || payload.id
  assert.ok(agentId, `agent_register returned an agent id: ${JSON.stringify(payload).slice(0, 300)}`)
  await mcpCall(base, transportId, 3, 'tools/call', {
    name: 'session_start',
    arguments: { workspaceId, agentId, sessionId: runtimeSessionId }
  })
  return agentId as string
}

async function registerAgent(base: string, transportId: string, workspaceId: string, runtimeSessionId: string, roles: string[]) {
  const res = await mcpCall(base, transportId, 3, 'tools/call', {
    name: 'agent_register',
    arguments: { family: 'claude', workspaceId, roles, sessionId: runtimeSessionId, metadata: { nonTerminal: true } }
  })
  const payload = toolPayload(res)
  const agentId = payload.summary?.agentId || payload.agentId || payload.agent?.id || payload.id
  assert.ok(agentId, `agent_register returned an agent id: ${JSON.stringify(payload).slice(0, 300)}`)
  await mcpCall(base, transportId, 3, 'tools/call', {
    name: 'session_start',
    arguments: { workspaceId, agentId, sessionId: runtimeSessionId }
  })
  return agentId as string
}

test('workspace_agent_prompt resolves its caller from an earned transport binding, never from the call arguments', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-pane-prompt-authz-'))
  // Bind to an ephemeral port directly: probing for a free port first and binding afterwards
  // races with any other test file that probes in the same window.
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const wsId = 'ws-pane-prompt-authz'
    await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })

    const leadTransport = await openTransport(base)
    const leadId = await registerAgent(base, leadTransport, wsId, 'sess-lead', ['lead'])
    const devTransport = await openTransport(base)
    const devId = await registerAgent(base, devTransport, wsId, 'sess-dev', ['dev'])
    const targetTransport = await openTransport(base)
    const targetId = await registerAgent(base, targetTransport, wsId, 'sess-target', ['dev'])
    await mcpCall(base, leadTransport, 4, 'tools/call', {
      name: 'workspace_claim_lead',
      arguments: { workspaceId: wsId, agentId: leadId }
    })

    const prompt = async (transport: string | null, agentIds: string[], args: Record<string, unknown> = {}) => {
      const res = await mcpCall(base, transport, 5, 'tools/call', {
        name: 'workspace_agent_prompt',
        arguments: { workspaceId: wsId, agentIds, prompt: 'c', dryRun: true, ...args }
      })
      return toolPayload(res).refused?.[0]?.reason
    }

    // An unregistered transport has no identity, with or without a claim, and one preceding call
    // naming a live agent must not manufacture one.
    const anonymous = await openTransport(base)
    assert.equal(await prompt(anonymous, [targetId]), 'prompt_caller_unresolved')
    assert.equal(await prompt(anonymous, [targetId], { actorAgentId: leadId }), 'prompt_caller_unresolved')
    await mcpCall(base, anonymous, 6, 'tools/call', {
      name: 'workspace_my_work',
      arguments: { workspaceId: wsId, agentId: leadId }
    }).catch(() => undefined)
    assert.equal(
      await prompt(anonymous, [targetId]),
      'prompt_caller_unresolved',
      'an inferred binding must not ripen into an occupant on the next call'
    )
    assert.equal(await prompt(anonymous, [targetId], { actorAgentId: leadId }), 'prompt_caller_unresolved')

    // A registered non-lead may prompt itself but not a peer.
    assert.notEqual(await prompt(devTransport, [devId]), 'prompt_caller_unresolved')
    assert.notEqual(await prompt(devTransport, [devId]), 'prompt_caller_not_authorized')
    assert.equal(await prompt(devTransport, [targetId]), 'prompt_caller_not_authorized')
    assert.equal(await prompt(devTransport, [targetId], { actorAgentId: leadId }), 'prompt_caller_mismatch')

    // The lead may prompt a peer: authorization passes and only the missing pane stops delivery.
    const leadToTarget = await prompt(leadTransport, [targetId])
    assert.ok(
      leadToTarget && !leadToTarget.startsWith('prompt_caller'),
      `the lead must clear caller authorization, got ${leadToTarget}`
    )
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// A lead elected through agent_register lands as 'provisional', never 'locked' — only a warm
// reclaim of an existing lock keeps 'locked' (decideRegisterLeadElection). That is the ordinary
// shape of a lead after a runtime restart, and it was refused as prompt_caller_not_authorized,
// so the workspace's own current lead could wake nobody.
test('a provisional lead is the workspace lead and may prompt a peer', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-provisional-lead-prompt-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const wsId = 'ws-provisional-lead-prompt'
    await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })

    const leadTransport = await openTransport(base)
    const leadId = await registerLeadClaimingAgent(base, leadTransport, wsId, 'sess-provisional-lead')
    const targetTransport = await openTransport(base)
    const targetId = await registerAgent(base, targetTransport, wsId, 'sess-provisional-target', ['dev'])

    const workspace = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(workspace?.leadAgentId, leadId, 'the registered lead must hold the workspace lock')
    assert.equal(
      workspace?.leadState,
      'provisional',
      'a register-time election lands provisional; if this ever becomes locked the regression below stops testing anything'
    )

    const res = await mcpCall(base, leadTransport, 5, 'tools/call', {
      name: 'workspace_agent_prompt',
      arguments: { workspaceId: wsId, agentIds: [targetId], prompt: 'c', dryRun: true }
    })
    const reason = toolPayload(res).refused?.[0]?.reason
    assert.ok(
      !reason || !reason.startsWith('prompt_caller'),
      `a provisional lead must clear caller authorization, got ${reason}`
    )
  } finally {
    await runtime.close()
    rmSync(dataDir, { recursive: true, force: true })
    await db.close()
  }
})
