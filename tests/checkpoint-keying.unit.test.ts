import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { resolveActorAgentIdFromMcpSession } from '../src/mcp/server.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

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

// The MCP transport session id (from the mcp-session-id header) is NOT a runtime session id.
const TRANSPORT = 'b288edfe-c6fa-4c1d-b202-df08214655ab'
const RUNTIME = 'runtime-sess-5e47442b'

async function setup() {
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
  const wsId = 'ws-keying'
  service.upsertWorkspace({ id: wsId, title: 'Keying', paths: ['/tmp/ws-keying'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: RUNTIME })
  provider.declare({ id: '%900001', session: 'tns-codorq', window: 0, index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId, agentId: agent.id, sessionId: RUNTIME,
    tmuxSessionName: 'tns-codorq', primaryWindowIndex: 0, primaryPaneId: '%900001'
  })
  return { db, service, wsId, agent }
}

test('resolveActorAgentIdFromMcpSession resolves via the transport->runtime binding, never keys off the bogus transport id', async () => {
  const { service, wsId, agent } = await setup()
  try {
    // (a) The bound runtime session id resolves the real backend agent, even though the
    //     transport id has no sessions row.
    assert.equal(await resolveActorAgentIdFromMcpSession(service, TRANSPORT, wsId, RUNTIME), agent.id)
    // No binding + only the bogus transport id -> undefined (must NOT mis-key to the transport id).
    assert.equal(await resolveActorAgentIdFromMcpSession(service, TRANSPORT, wsId, undefined), undefined)
    // Transport id == runtime id (client did not pass CODORQ_SESSION_ID) still resolves.
    assert.equal(await resolveActorAgentIdFromMcpSession(service, RUNTIME, wsId), agent.id)
    // Workspace mismatch is rejected.
    assert.equal(await resolveActorAgentIdFromMcpSession(service, TRANSPORT, 'other-ws', RUNTIME), undefined)
  } finally {
    await service.close()
  }
})

test('captureCheckpoint keys the per-agent row to the resolved backend agent id; unresolved -> no polluting row', async () => {
  const { service, wsId, agent } = await setup()
  try {
    // Resolved agent id -> per-agent row keyed to the backend agent id (what SessionStart reads).
    await service.captureCheckpoint({ workspaceId: wsId, trigger: 'pre_compact', actorAgentId: agent.id, activeTaskId: 't1', nextSteps: ['continue'] })
    const cp = await service.getLatestAgentCheckpoint({ workspaceId: wsId, agentId: agent.id })
    assert.ok(cp, 'per-agent checkpoint stored under the backend agent id')
    assert.equal(cp!.activeTaskId, 't1')

    // Unresolved (actorAgentId undefined, as the fixed handler passes when it cannot resolve)
    // + structured fields -> NO per-agent row is written (no transport-id pollution).
    await service.captureCheckpoint({ workspaceId: wsId, trigger: 'pre_compact', activeTaskId: 't2', nextSteps: ['should not persist per-agent'] })
    assert.equal(await service.getLatestAgentCheckpoint({ workspaceId: wsId, agentId: TRANSPORT }), null, 'no row keyed to a transport id')
    const cp2 = await service.getLatestAgentCheckpoint({ workspaceId: wsId, agentId: agent.id })
    assert.equal(cp2!.activeTaskId, 't1', 'the real agent row is untouched by the unresolved capture')
  } finally {
    await service.close()
  }
})
