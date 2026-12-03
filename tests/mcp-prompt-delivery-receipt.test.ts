import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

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

test('authenticated MCP prompt preserves partial-delivery receipts without claiming success', async () => {
  const db = await createTestMemoryDb()
  let failure: 'unverified' | 'write' = 'unverified'
  let pasted = false
  let input = ''
  const provider = providerProcessFixture()
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work', wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {},
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: args => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'codex', stderr: '' }
      if (args[0] === 'set-buffer') input = args[args.length - 1]
      if (args[0] === 'paste-buffer') pasted = true
      if (args[0] === 'send-keys' && failure === 'write') return { status: 1, stdout: '', stderr: 'simulated Enter failure' }
      if (args[0] === 'capture-pane') return { status: 0, stdout: !pasted
        ? 'Worked for 1m\n› '
        : failure === 'unverified' ? 'clipped composer without input marker' : `Worked for 1m\n› ${input}`, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  }))
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-prompt-receipt-'))
  const runtime = await startMcpHttpServer(service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' })
  try {
    const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
    const workspaceId = 'ws-mcp-receipt'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/ws-mcp-receipt'] })
    const transport = await openTransport(base)
    await registerLeadClaimingAgent(base, transport, workspaceId, 'sess-receipt-lead')
    const target = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'sess-receipt-target' })
    provider.declare({ id: '%900074', session: 'tns-receipt', window: 1, index: 74, family: 'codex' })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: target.id, sessionId: 'sess-receipt-target', tmuxSessionName: 'tns-receipt', primaryWindowIndex: 1, primaryPaneId: '%900074' })
    await service.createTerminalBinding({ workspaceId, agentId: target.id, sessionId: 'sess-receipt-target', tmuxSessionName: 'tns-receipt', tmuxWindowIndex: 1, tmuxPaneIndex: 74 })
    for (const mode of ['unverified', 'write'] as const) {
      failure = mode
      pasted = false
      const receipt = toolPayload(await mcpCall(base, transport, 9, 'tools/call', {
        name: 'workspace_agent_prompt', arguments: { workspaceId, agentIds: [target.id], prompt: 'c' }
      }))
      assert.deepEqual(receipt.sent, [])
      assert.equal(receipt.refused[0]?.reason, mode === 'unverified' ? 'prompt_insertion_unverified' : 'delivery_write_failed')
      assert.match(receipt.refused[0].nextStep, /inspect/i)
      assert.doesNotMatch(receipt.refused[0].nextStep, /nothing arrived|push again/i)
    }
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
