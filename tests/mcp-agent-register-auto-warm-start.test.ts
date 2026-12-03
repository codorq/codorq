import { randomUUID } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import {
  recordActiveChannelSocket,
  startChannelServer
} from '../src/channel/socket.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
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

import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

function paneRunner(panes: Array<{ paneId: string; session: string; window: number; pane: number; title?: string }>): TmuxRunner {
  return (args: ReadonlyArray<string>) => {
    if (args[0] === 'list-panes') {
      const stdout = panes
        .map((pane) => `${pane.paneId}\t${pane.session}\t${pane.window}\t${pane.pane}\t${pane.title || ''}\t/tmp/ws1`)
        .join('\n')
      return { status: 0, stdout, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

async function withRuntime<T>(
  fn: (base: string, service: MemoryService) => Promise<T>,
  opts: { tmuxRunner?: TmuxRunner; withChannel?: boolean } = {}
): Promise<T> {
  const db = await createTestMemoryDb()
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-auto-warm-'))
  const provider = providerProcessFixture()
  const configuredRunner = opts.tmuxRunner
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: configuredRunner ? (args) => provider.merge(args, configuredRunner(args)) : undefined,
    dataDir
  })
  providers.set(service, provider)
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const channelSocketPath = join('/tmp', `cdq-test-${randomUUID()}.sock`)
  const channelServer = opts.withChannel
    ? await startChannelServer({
        socketPath: channelSocketPath,
        historySize: 20,
        persistenceDir: join(dataDir, 'channel-events')
      })
    : undefined
  if (channelServer) recordActiveChannelSocket(dataDir, channelSocketPath, 'channel-server')
  const previousChannelSocket = process.env.CODORQ_CHANNEL_SOCKET
  if (channelServer) process.env.CODORQ_CHANNEL_SOCKET = channelSocketPath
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
    channelServer?.close()
    if (channelServer) {
      if (previousChannelSocket) process.env.CODORQ_CHANNEL_SOCKET = previousChannelSocket
      else delete process.env.CODORQ_CHANNEL_SOCKET
    }
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

function initializeMcp(base: string): Promise<Response> {
  return fetch(base, {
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
        clientInfo: { name: 'test-client', version: '1.0.0' }
      }
    })
  })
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
  const parsed = JSON.parse(first.text) as Record<string, unknown>
  if (parsed.kind === 'inline' && parsed.data && typeof parsed.data === 'object') {
    return parsed.data as Record<string, unknown>
  }
  if (parsed.kind === 'file-ref' && parsed.summary && typeof parsed.summary === 'object') {
    return parsed.summary as Record<string, unknown>
  }
  return parsed
}

async function bootstrapBoundAgent(base: string, service: MemoryService): Promise<{ mcpSessionId: string; agentId: string }> {
  const init = await initializeMcp(base)
  const mcpSessionId = init.headers.get('mcp-session-id')
  assert.ok(mcpSessionId)

  const registerEnvelope = await mcpCall(base, mcpSessionId, 2, 'agent_register', {
    workspaceId: 'ws1',
    family: 'claude',
    roles: ['dev']
  })
  const registerPayload = readToolJson(registerEnvelope)
  const agentId = registerPayload.agentId as string
  assert.ok(agentId)

  await mcpCall(base, mcpSessionId, 3, 'session_start', {
    workspaceId: 'ws1',
    agentId,
    projectPath: '/tmp/ws1',
    title: 'bootstrap session'
  })

  // Cross-check that the runtime session is bound to the agent. Since 3a8b877 the
  // MCP transport id is deliberately decoupled from the runtime session id, so the
  // binding is resolved through the durable transport mapping, not by id equality.
  const runtimeSession = await service.getRuntimeSessionByMcpTransportIdAsync(mcpSessionId)
  assert.equal(runtimeSession?.agentId, agentId)

  return { mcpSessionId, agentId }
}

test('agent_register auto-injects warmStartFrom when bound runtime session points to an expired agent', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const { mcpSessionId, agentId } = await bootstrapBoundAgent(base, service)

    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(agentId)

    const envelope = await mcpCall(base, mcpSessionId, 10, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.agentId, agentId, 'expected daemon to reclaim expired id via auto-injected warmStartFrom')
  })
})

test('an explicit different runtime session does not inherit the expired agent bound to the MCP transport', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const init = await initializeMcp(base)
    const mcpSessionId = init.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    providers.get(service)?.declare({ id: '%900628', session: 'tns-codorq', window: 1, index: 900628, family: 'opencode' })
    const strong = readToolJson(await mcpCall(base, mcpSessionId, 2, 'agent_register', {
      workspaceId: 'ws1',
      family: 'opencode',
      roles: ['dev'],
      sessionId: 'opencode-go-strong-v1',
      model: 'opencode-go/qwen3.8-max',
      primaryPaneId: '%900628',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      metadata: { displayName: 'oc-codorq-strong' }
    }))
    const strongAgentId = strong.agentId as string
    assert.ok(strongAgentId)
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(strongAgentId)

    providers.get(service)?.declare({ id: '%900627', session: 'tns-codorq', window: 1, index: 900627, family: 'opencode' })
    const fast = readToolJson(await mcpCall(base, mcpSessionId, 3, 'agent_register', {
      workspaceId: 'ws1',
      family: 'opencode',
      roles: ['dev'],
      sessionId: 'opencode-go-fast-v1',
      model: 'opencode-go/gpt-5.6-luna',
      primaryPaneId: '%900627',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      metadata: { displayName: 'oc-codorq-fast' }
    }))
    const fastAgentId = fast.agentId as string

    assert.notEqual(
      fastAgentId,
      strongAgentId,
      'a caller-supplied different runtime session is new identity evidence, not an implicit warm restart'
    )
    const strongAfter = await service.getAgentInstanceByIdAsync(strongAgentId)
    assert.equal(strongAfter?.displayName, 'oc-codorq-strong')
    assert.equal(strongAfter?.model, 'opencode-go/qwen3.8-max')
    const fastWork = readToolJson(await mcpCall(base, mcpSessionId, 4, 'workspace_my_work', {
      workspaceId: 'ws1',
      agentId: fastAgentId,
      detail: 'compact'
    }))
    assert.equal(fastWork.ok, true)
  }, {
    tmuxRunner: paneRunner([
      { paneId: '%900627', session: 'tns-codorq', window: 1, pane: 900627, title: 'oc-codorq-fast dev' },
      { paneId: '%900628', session: 'tns-codorq', window: 1, pane: 900628, title: 'oc-codorq-strong dev' }
    ])
  })
})

test('agent_register preserves caller-supplied warmStartFrom and does not overwrite it', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const { mcpSessionId, agentId: boundId } = await bootstrapBoundAgent(base, service)

    // Stand up a separate expired agent with an explicit displayName so it does
    // not collide with the bound agent's derived displayName.
    const otherCandidate = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'durable-session-C',
      metadata: { displayName: 'claude-extra' }
    })

    service['db']
      .prepare("UPDATE agent_instances SET status = 'expired' WHERE id IN (?, ?)")
      .run(boundId, otherCandidate.id)

    const envelope = await mcpCall(base, mcpSessionId, 10, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { warmStartFrom: otherCandidate.id }
    })
    const payload = readToolJson(envelope)
    assert.equal(payload.agentId, otherCandidate.id, 'caller-supplied warmStartFrom must win over auto-injection')
  })
})

test('agent_register does not auto-inject warmStartFrom when bound agent is still active', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const { mcpSessionId, agentId } = await bootstrapBoundAgent(base, service)

    const envelope = await mcpCall(base, mcpSessionId, 10, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    const payload = readToolJson(envelope)
    assert.ok(typeof payload.agentId === 'string' && (payload.agentId as string).length > 0)

    // The original active bound agent must still be live and unmodified — my fix
    // must not silently transition it through expired or alter its warmStartFrom.
    const bound = await service.getAgentInstanceByIdAsync(agentId)
    assert.equal(bound?.status, 'active', 'bound active agent must remain active')
    assert.equal(
      bound?.metadata?.warmStartFrom,
      undefined,
      'bound agent metadata must not be polluted with auto-injected warmStartFrom'
    )
  })
})

test('agent_register on stale active bound session remains idempotent for same pane', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const { mcpSessionId, agentId } = await bootstrapBoundAgent(base, service)
    const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString()

    service['db']
      .prepare("UPDATE sessions SET updated_at = ? WHERE id = ?")
      .run(staleAt, mcpSessionId)

    const envelope = await mcpCall(base, mcpSessionId, 10, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    const payload = readToolJson(envelope)

    assert.equal(payload.agentId, agentId, 'stale waiting pane must keep its backend agent id')
    const rows = service['db']
      .prepare("SELECT id FROM agent_instances WHERE workspace_id = 'ws1' AND family = 'claude'")
      .all() as Array<{ id: string }>
    assert.deepEqual(rows.map((row) => row.id), [agentId], 'stale check-in must not mint a sibling agent')
  })
})

test('agent_register with pane id rejects a different live owner until explicit retirement', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const prior = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'runtime-session-166',
      metadata: { displayName: 'cx-codorq-beta' }
    })
    providers.get(service)?.declare({ id: '%900684', session: 'tns-codorq-runtime', window: 0, index: 8, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: prior.id,
      sessionId: 'runtime-session-166',
      primaryPaneId: '%900684',
      tmuxSessionName: 'tns-codorq-runtime'
    })

    const init = await initializeMcp(base)
    const mcpSessionId = init.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    // The newcomer is a Codex CLI now running in the pane the prior identity still claims.
    providers.get(service)?.configure('%900684', { family: 'codex' })
    const rejected = await mcpCall(base, mcpSessionId, 10, 'agent_register', {
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'runtime-session-171',
      metadata: { displayName: 'cx-codorq-545' },
      primaryPaneId: '%900684',
      tmuxSessionName: 'tns-codorq-runtime'
    })
    assert.match(JSON.stringify(rejected), /already bound/)
    const currentBinding = await service.getTerminalBinding(prior.id, 'ws1')
    assert.equal(currentBinding?.status, 'live')
    assert.equal(currentBinding?.tmuxPaneIndex, 8)
    const allBindings = await service.listTerminalBindings('ws1')
    const replacedPrior = allBindings.find((binding) => binding.agentId === prior.id)
    assert.equal(replacedPrior?.status, 'live')
    assert.equal(replacedPrior?.replacedByAgentId, undefined)
    const liveSamePane = allBindings.filter((binding) =>
      binding.status === 'live' &&
      binding.tmuxSessionName === 'tns-codorq-runtime' &&
      binding.tmuxWindowIndex === 0 &&
      binding.tmuxPaneIndex === 8
    )
    assert.deepEqual(liveSamePane.map((binding) => binding.agentId), [prior.id])
  }, {
    tmuxRunner: paneRunner([
      { paneId: '%900684', session: 'tns-codorq-runtime', window: 0, pane: 8, title: 'cx-codorq-545 dev' }
    ])
  })
})

test('agent_register without bound runtime session still mints fresh id on cold register', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const init = await initializeMcp(base)
    const mcpSessionId = init.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    const envelope = await mcpCall(base, mcpSessionId, 2, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    const payload = readToolJson(envelope)
    assert.ok(typeof payload.agentId === 'string' && (payload.agentId as string).length > 0)

    const claudeRows = service['db']
      .prepare("SELECT id FROM agent_instances WHERE workspace_id = 'ws1' AND family = 'claude' AND status = 'active'")
      .all() as Array<{ id: string }>
    assert.equal(claudeRows.length, 1)
    assert.equal(claudeRows[0].id, payload.agentId)
  })
})

test('agent_register reclaims the expired bound id even when followed by another agent_register on the same transport', async () => {
  // Repro-style: after the bound agent expires, the client may call agent_register
  // back-to-back (e.g. retry after an error). Both calls must converge on the same id.
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const { mcpSessionId, agentId } = await bootstrapBoundAgent(base, service)

    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(agentId)

    const first = readToolJson(await mcpCall(base, mcpSessionId, 10, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    }))
    assert.equal(first.agentId, agentId, 'first retry must reclaim the expired id via auto-injected warmStartFrom')

    const second = readToolJson(await mcpCall(base, mcpSessionId, 11, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    }))
    assert.equal(second.agentId, agentId, 'subsequent retry must still resolve to the same id')

    const claudeRows = service['db']
      .prepare("SELECT id FROM agent_instances WHERE workspace_id = 'ws1' AND family = 'claude'")
      .all() as Array<{ id: string }>
    assert.equal(claudeRows.length, 1, 'no extra agent rows should be minted across retries')
  })
})

test('two first-time OpenCode transports on distinct panes keep separate identities through check-in and reclaim', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const initFast = await initializeMcp(base)
    const initStrong = await initializeMcp(base)
    const fastTransportId = initFast.headers.get('mcp-session-id')
    const strongTransportId = initStrong.headers.get('mcp-session-id')
    assert.ok(fastTransportId)
    assert.ok(strongTransportId)
    assert.notEqual(fastTransportId, strongTransportId)

    const fastArgs = {
      workspaceId: 'ws1',
      family: 'opencode',
      roles: ['dev'],
      sessionId: 'opencode-go-fast-v1',
      model: 'opencode-go/gpt-5.6-luna',
      primaryPaneId: '%900627',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      metadata: { displayName: 'oc-codorq-fast' }
    }
    const strongArgs = {
      workspaceId: 'ws1',
      family: 'opencode',
      roles: ['dev'],
      sessionId: 'opencode-go-strong-v1',
      model: 'opencode-go/qwen3.8-max',
      primaryPaneId: '%900628',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      metadata: { displayName: 'oc-codorq-strong' }
    }

    providers.get(service)?.declare({ id: '%900627', session: 'tns-codorq', window: 1, index: 900627, family: 'opencode' })
    providers.get(service)?.declare({ id: '%900628', session: 'tns-codorq', window: 1, index: 900628, family: 'opencode' })
    const fast = readToolJson(await mcpCall(base, fastTransportId, 2, 'agent_register', fastArgs))
    const strong = readToolJson(await mcpCall(base, strongTransportId, 2, 'agent_register', strongArgs))
    const fastAgentId = fast.agentId as string
    const strongAgentId = strong.agentId as string
    assert.ok(fastAgentId)
    assert.ok(strongAgentId)
    assert.notEqual(fastAgentId, strongAgentId, 'same family and role must not collapse distinct live panes')

    await mcpCall(base, fastTransportId, 3, 'session_start', {
      workspaceId: 'ws1',
      agentId: fastAgentId,
      sessionId: fastArgs.sessionId,
      projectPath: '/tmp/ws1-fast',
      title: 'OpenCode fast session',
      primaryPaneId: fastArgs.primaryPaneId,
      tmuxSessionName: fastArgs.tmuxSessionName,
      primaryWindowIndex: fastArgs.primaryWindowIndex
    })
    await mcpCall(base, strongTransportId, 3, 'session_start', {
      workspaceId: 'ws1',
      agentId: strongAgentId,
      sessionId: strongArgs.sessionId,
      projectPath: '/tmp/ws1-strong',
      title: 'OpenCode strong session',
      primaryPaneId: strongArgs.primaryPaneId,
      tmuxSessionName: strongArgs.tmuxSessionName,
      primaryWindowIndex: strongArgs.primaryWindowIndex
    })

    const fastSession = await service.getRuntimeSessionByMcpTransportIdAsync(fastTransportId)
    const strongSession = await service.getRuntimeSessionByMcpTransportIdAsync(strongTransportId)
    assert.equal(fastSession?.agentId, fastAgentId)
    assert.equal(strongSession?.agentId, strongAgentId)

    const assertPeerState = async () => {
      const fastAgent = await service.getAgentInstanceByIdAsync(fastAgentId)
      const strongAgent = await service.getAgentInstanceByIdAsync(strongAgentId)
      assert.equal(fastAgent?.displayName, 'oc-codorq-fast')
      assert.equal(fastAgent?.model, 'opencode-go/gpt-5.6-luna')
      assert.equal(fastAgent?.sessionId, fastArgs.sessionId)
      assert.equal(strongAgent?.displayName, 'oc-codorq-strong')
      assert.equal(strongAgent?.model, 'opencode-go/qwen3.8-max')
      assert.equal(strongAgent?.sessionId, strongArgs.sessionId)

      const fastBinding = await service.getTerminalBinding(fastAgentId, 'ws1')
      const strongBinding = await service.getTerminalBinding(strongAgentId, 'ws1')
      assert.equal(fastBinding?.status, 'live')
      assert.equal(fastBinding?.sessionId, fastArgs.sessionId)
      assert.equal(fastBinding?.tmuxSessionName, 'tns-codorq')
      assert.equal(fastBinding?.tmuxWindowIndex, 1)
      assert.equal(fastBinding?.tmuxPaneIndex, 900627)
      assert.equal(strongBinding?.status, 'live')
      assert.equal(strongBinding?.sessionId, strongArgs.sessionId)
      assert.equal(strongBinding?.tmuxSessionName, 'tns-codorq')
      assert.equal(strongBinding?.tmuxWindowIndex, 1)
      assert.equal(strongBinding?.tmuxPaneIndex, 900628)
    }
    await assertPeerState()

    const fastAgain = readToolJson(await mcpCall(base, fastTransportId, 4, 'agent_register', {
      ...fastArgs,
      priorAgentId: fastAgentId
    }))
    assert.equal(fastAgain.agentId, fastAgentId)
    await assertPeerState()

    const strongAgain = readToolJson(await mcpCall(base, strongTransportId, 4, 'agent_register', {
      ...strongArgs,
      priorAgentId: strongAgentId
    }))
    assert.equal(strongAgain.agentId, strongAgentId)
    await assertPeerState()

    const active = await service.listActiveAgentInstancesAsync('ws1')
    assert.deepEqual(
      active.filter((agent) => agent.family === 'opencode').map((agent) => agent.id).sort(),
      [fastAgentId, strongAgentId].sort(),
      're-registering either transport must not replace or unregister its peer'
    )

    const fastToken = 'directed-token-fast-6f94'
    const strongToken = 'directed-token-strong-8ca1'
    const fastPost = readToolJson(await mcpCall(base, fastTransportId, 5, 'channel_post', {
      workspaceId: 'ws1',
      topic: `workspace/ws1/agent/${fastAgentId}`,
      sender: 'qa-test',
      message: fastToken
    }))
    const strongPost = readToolJson(await mcpCall(base, strongTransportId, 5, 'channel_post', {
      workspaceId: 'ws1',
      topic: `workspace/ws1/agent/${strongAgentId}`,
      sender: 'qa-test',
      message: strongToken
    }))
    assert.equal(fastPost.ok, true)
    assert.equal(strongPost.ok, true)
    // workspace_my_work caches file-backed channel history for two seconds. Wait past that
    // bounded cache window so this assertion exercises eventual directed delivery rather than
    // observing the presence-only snapshot populated during registration.
    await new Promise((resolve) => setTimeout(resolve, 2_050))

    const fastHistory = readToolJson(await mcpCall(base, fastTransportId, 6, 'channel_read', {
      workspaceId: 'ws1',
      topic: `workspace/ws1/agent/${fastAgentId}`
    }))
    const strongHistory = readToolJson(await mcpCall(base, strongTransportId, 6, 'channel_read', {
      workspaceId: 'ws1',
      topic: `workspace/ws1/agent/${strongAgentId}`
    }))
    assert.deepEqual(
      (fastHistory.messages as Array<{ message: string }>).map((item) => item.message),
      [fastToken]
    )
    assert.deepEqual(
      (strongHistory.messages as Array<{ message: string }>).map((item) => item.message),
      [strongToken]
    )
    assert.deepEqual(
      service.listChannelHistory(`workspace/ws1/agent/${fastAgentId}`).map((item) => item.message),
      [fastToken]
    )
    assert.deepEqual(
      service.listChannelHistory(`workspace/ws1/agent/${strongAgentId}`).map((item) => item.message),
      [strongToken]
    )

    const fastWork = readToolJson(await mcpCall(base, fastTransportId, 7, 'workspace_my_work', {
      workspaceId: 'ws1',
      agentId: fastAgentId,
      detail: 'compact'
    }))
    const strongWork = readToolJson(await mcpCall(base, strongTransportId, 7, 'workspace_my_work', {
      workspaceId: 'ws1',
      agentId: strongAgentId,
      detail: 'compact'
    }))
    assert.ok(Array.isArray(fastWork.channelAttention), JSON.stringify(fastWork))
    assert.ok(Array.isArray(strongWork.channelAttention), JSON.stringify(strongWork))
    const fastMessages = (fastWork.channelAttention as Array<{ message: string }>).map((item) => item.message)
    const strongMessages = (strongWork.channelAttention as Array<{ message: string }>).map((item) => item.message)
    assert.ok(fastMessages.includes(fastToken), 'fast identity must consume its directed token')
    assert.ok(!fastMessages.includes(strongToken), 'fast identity must not consume the strong token')
    assert.ok(strongMessages.includes(strongToken), 'strong identity must consume its directed token')
    assert.ok(!strongMessages.includes(fastToken), 'strong identity must not consume the fast token')
  }, {
    withChannel: true,
    tmuxRunner: paneRunner([
      { paneId: '%900627', session: 'tns-codorq', window: 1, pane: 900627, title: 'oc-codorq-fast dev' },
      { paneId: '%900628', session: 'tns-codorq', window: 1, pane: 900628, title: 'oc-codorq-strong dev' }
    ])
  })
})
