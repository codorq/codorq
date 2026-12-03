import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { ContextUsage } from '../src/core/context-measurement.js'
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

async function setup() {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%900001', session: 'tns-codorq-ctx', window: 0, index: 1, family: 'claude' }])
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  const wsId = 'ws-ctx-usage'
  service.upsertWorkspace({ id: wsId, title: 'Context usage', paths: ['/tmp/ws-ctx-usage'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-ctx' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-ctx',
    tmuxSessionName: 'tns-codorq-ctx',
    primaryWindowIndex: 0,
    primaryPaneId: '%900001'
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-ctx',
    tmuxSessionName: 'tns-codorq-ctx',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })
  return { db, service, wsId, agent }
}

test('session heartbeat persists contextUsage onto the terminal binding row (round-trip)', async () => {
  const { db, service, wsId, agent } = await setup()
  try {
    const raw = db.raw()
    const readContextUsage = (): ContextUsage | null => {
      const row = raw.prepare(
        'SELECT context_usage_json as contextUsageJson FROM terminal_bindings WHERE agent_id = ? AND workspace_id = ?'
      ).get(agent.id, wsId) as { contextUsageJson: string | null } | undefined
      return row?.contextUsageJson ? JSON.parse(row.contextUsageJson) as ContextUsage : null
    }

    assert.equal(readContextUsage(), null, 'precondition: no contextUsage stored yet')

    const contextUsage: ContextUsage = {
      usedTokens: 47000,
      windowTokens: 200_000,
      pct: 23.5,
      source: 'claude-transcript',
      measuredAt: '2026-07-24T12:00:00.000Z'
    }
    service.heartbeatRuntimeSession({ sessionId: 'sess-ctx', agentId: agent.id, contextUsage })
    assert.deepEqual(readContextUsage(), contextUsage, 'heartbeat with contextUsage must round-trip onto the binding row')

    // A subsequent heartbeat WITHOUT contextUsage must not wipe the last sample (COALESCE).
    service.heartbeatRuntimeSession({ sessionId: 'sess-ctx', agentId: agent.id })
    assert.deepEqual(readContextUsage(), contextUsage, 'heartbeat without contextUsage must preserve the prior sample')

    // A newer sample overwrites.
    const next: ContextUsage = { pct: 61, source: 'status-line', measuredAt: '2026-07-24T13:00:00.000Z' }
    service.heartbeatRuntimeSession({ sessionId: 'sess-ctx', agentId: agent.id, contextUsage: next })
    assert.deepEqual(readContextUsage(), next, 'a newer contextUsage sample overwrites the prior one')
  } finally {
    await service.close()
  }
})
