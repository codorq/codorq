import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { resolveHookIdentity } from '../scripts/lib/capture-hook.mjs'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { ContextUsage } from '../src/core/context-measurement.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

function writeChannelState(stateDir: string, family: string, sessionId: string, body: Record<string, unknown>) {
  const key = `${family}-${sessionId}`.replace(/[^a-zA-Z0-9._-]/g, '_')
  writeFileSync(join(stateDir, `${key}.json`), JSON.stringify(body))
}

test('resolveHookIdentity uses env session/agent when set and never reads state', () => {
  let readCalled = false
  const identity = resolveHookIdentity({
    env: { CODORQ_SESSION_ID: 'sess-env', CODORQ_AGENT_ID: 'claude-runtime-42' },
    payload: { session_id: 'sess-payload' },
    family: 'claude',
    channelStateDir: '/does/not/exist',
    readState: () => {
      readCalled = true
      return null
    }
  })
  assert.deepEqual(identity, { sessionId: 'sess-env', agentId: 'claude-runtime-42' })
  assert.equal(readCalled, false, 'env-set path must not touch the channel-state file')
})

test('resolveHookIdentity falls back to payload session + state-file agentId when env is unset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-hook-id-'))
  try {
    writeChannelState(dir, 'claude', 'sess-lead', { agentId: 'claude-runtime-521', workspaceId: 'codorq-runtime' })
    const identity = resolveHookIdentity({
      env: {},
      payload: { session_id: 'sess-lead' },
      family: 'claude',
      channelStateDir: dir
    })
    assert.deepEqual(identity, { sessionId: 'sess-lead', agentId: 'claude-runtime-521' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveHookIdentity resolves agentId from env even when session comes from payload', () => {
  const identity = resolveHookIdentity({
    env: { CODORQ_AGENT_ID: 'claude-runtime-7' },
    payload: { conversation_id: 'sess-mixed' },
    family: 'claude',
    channelStateDir: '/does/not/exist'
  })
  assert.deepEqual(identity, { sessionId: 'sess-mixed', agentId: 'claude-runtime-7' })
})

test('resolveHookIdentity yields null agentId (hook no-op) when env unset and no state file exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-hook-id-'))
  try {
    const identity = resolveHookIdentity({
      env: {},
      payload: { session_id: 'sess-orphan' },
      family: 'claude',
      channelStateDir: dir
    })
    assert.equal(identity.sessionId, 'sess-orphan')
    assert.equal(identity.agentId, null, 'no attribution target → hook must no-op')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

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

test('env-unset identity (payload + state file) attributes contextUsage onto the binding row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-hook-id-'))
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
  try {
    const wsId = 'ws-hook-id'
    service.upsertWorkspace({ id: wsId, title: 'Hook identity', paths: [join(dir, 'ws')] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
    provider.declare({ id: '%900001', session: 'tns-codorq-lead', window: 0, index: 1, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-lead',
      primaryWindowIndex: 0,
      primaryPaneId: '%900001'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-lead',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    // The lead session has NO CODORQ_SESSION_ID / CODORQ_AGENT_ID in env; the durable
    // channel-state file (written earlier in the same post-response hook) is the only
    // attribution source. Its agentId must be the real backend id.
    writeChannelState(dir, 'claude', 'sess-lead', { agentId: agent.id, workspaceId: wsId })
    const { sessionId, agentId } = resolveHookIdentity({
      env: {},
      payload: { session_id: 'sess-lead' },
      family: 'claude',
      channelStateDir: dir
    })
    assert.equal(sessionId, 'sess-lead')
    assert.equal(agentId, agent.id)

    const raw = db.raw()
    const readContextUsage = (): ContextUsage | null => {
      const row = raw.prepare(
        'SELECT context_usage_json as contextUsageJson FROM terminal_bindings WHERE agent_id = ? AND workspace_id = ?'
      ).get(agentId, wsId) as { contextUsageJson: string | null } | undefined
      return row?.contextUsageJson ? JSON.parse(row.contextUsageJson) as ContextUsage : null
    }
    assert.equal(readContextUsage(), null, 'precondition: env-less binding has no sample yet')

    const contextUsage: ContextUsage = { pct: 70.06, source: 'claude-transcript', measuredAt: '2026-07-25T10:00:00.000Z' }
    service.heartbeatRuntimeSession({ sessionId, agentId, contextUsage })
    assert.deepEqual(readContextUsage(), contextUsage, 'env-less resolved identity must populate the binding row (auto-compact target)')
  } finally {
    await service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
