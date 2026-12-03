process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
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

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  return { db, service }
}

test('callsign slot stays reserved for a revivable TTL-expired holder and frees on deliberate unregister', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-callsign-unique'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Callsign WS', paths: ['/tmp/callsign-ws'] })

    service.upsertSession({ id: 'sess-holder-a', agent: 'claude' })
    const holderA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-holder-a',
      metadata: { displayName: 'label-holder-a' }
    })
    assert.ok(holderA.operatorLabel?.endsWith('-alpha'), `first registration takes the alpha slot, got ${holderA.operatorLabel}`)
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: holderA.id, sessionId: 'sess-holder-a' })

    // Drive the real TTL sweep instead of hand-writing the expiry: the reason it stamps is exactly
    // what decides whether the callsign stays reserved, so a fixture that writes its own status
    // proves nothing about the code under test.
    const stale = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, last_heartbeat_at = ? WHERE id = ?')
      .run(stale, stale, 'sess-holder-a')
    await service.expireStaleAgents(wsId)
    const expiredA = db.raw()
      .prepare('SELECT status FROM agent_instances WHERE id = ?')
      .get(holderA.id) as { status: string }
    assert.equal(expiredA.status, 'expired', 'precondition: the TTL sweep expired the holder')

    const holderB = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'label-holder-b' }
    })
    assert.notEqual(holderB.id, holderA.id, 'B must be a fresh identity, not a reclaim of the TTL-expired A')
    assert.notEqual(
      holderB.operatorLabel,
      holderA.operatorLabel,
      'a revivable TTL-expired holder must keep its callsign reserved'
    )

    // Deliberate unregister sets exit_reason -> the slot is genuinely free again.
    assert.equal(service.unregisterAgentInstance(holderA.id, 'exit'), true)
    const holderC = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'label-holder-c' }
    })
    assert.ok(
      holderC.operatorLabel?.endsWith('-alpha'),
      `deliberate unregister frees the alpha slot for reuse, got ${holderC.operatorLabel}`
    )
  } finally {
    await db.close()
  }
})

test('an explicit callsign hint cannot claim a suffix reserved by another family', async () => {
  const { resolveOperatorCallsign } = await import('../src/core/callsign.js')

  const resolved = resolveOperatorCallsign({
    family: 'antigravity',
    workspaceId: 'codorq-runtime',
    logicalName: 'antigravity-codorq-60',
    metadata: { operatorCallsign: 'ag-codorq-gamma' },
    activeOperatorLabels: ['cl-codorq-gamma']
  })

  assert.notEqual(resolved, 'ag-codorq-gamma')
  assert.notEqual(resolved.split('-').pop(), 'gamma')

  // Without a competing holder the same hint is honoured verbatim (stickiness).
  assert.equal(resolveOperatorCallsign({
    family: 'antigravity',
    workspaceId: 'codorq-runtime',
    logicalName: 'antigravity-codorq-60',
    metadata: { operatorCallsign: 'ag-codorq-gamma' },
    activeOperatorLabels: ['cl-codorq-alpha']
  }), 'ag-codorq-gamma')
})

test('cross-family registration cannot mint a duplicate Greek suffix and never renames the live holder', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'codorq-runtime'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const claude = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-claude-gamma',
      metadata: { operatorCallsign: 'cl-codorq-gamma' }
    })
    assert.equal(claude.operatorLabel, 'cl-codorq-gamma')

    // Live reproduction of c810e5cb: antigravity arrives carrying its own gamma hint.
    const antigravity = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'session-antigravity-gamma',
      metadata: { operatorCallsign: 'ag-codorq-gamma' }
    })

    assert.notEqual(
      callsignSuffix(antigravity.operatorLabel),
      'gamma',
      `antigravity must not reuse the gamma suffix, got ${antigravity.operatorLabel}`
    )
    assert.ok(antigravity.operatorLabel?.startsWith('ag-codorq-'))

    // AC3: the live holder keeps its callsign; only the newcomer advances.
    const claudeAfter = await service.getAgentInstanceByIdAsync(claude.id)
    assert.equal(claudeAfter?.operatorLabel || claudeAfter?.metadata?.operatorLabel, 'cl-codorq-gamma')
  } finally {
    await db.close()
  }
})

test('restart reclaim keeps cross-family callsigns stable and distinct', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'codorq-runtime'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    service.upsertSession({ id: 'session-claude-1', agent: 'claude' })
    service.upsertSession({ id: 'session-antigravity-1', agent: 'antigravity' })
    const claude = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-claude-1',
      metadata: { operatorCallsign: 'cl-codorq-gamma' }
    })
    const antigravity = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'session-antigravity-1'
    })
    assert.notEqual(callsignSuffix(claude.operatorLabel), callsignSuffix(antigravity.operatorLabel))
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: claude.id, sessionId: 'session-claude-1' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: antigravity.id, sessionId: 'session-antigravity-1' })

    // Runtime restart: both panes stop heartbeating and the real TTL sweep retires them. The sweep
    // owns the exit reason that decides revivability, so the fixture must not write it by hand.
    const stale = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, last_heartbeat_at = ? WHERE id IN (?, ?)')
      .run(stale, stale, 'session-claude-1', 'session-antigravity-1')
    await service.expireStaleAgents(wsId)
    for (const id of [claude.id, antigravity.id]) {
      const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(id) as { status: string }
      assert.equal(row.status, 'expired', 'precondition: the TTL sweep expired both identities')
    }

    const claudeBack = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-claude-2',
      metadata: { warmStartFrom: claude.id }
    })
    const antigravityBack = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'session-antigravity-2',
      metadata: { warmStartFrom: antigravity.id }
    })

    assert.equal(claudeBack.id, claude.id)
    assert.equal(antigravityBack.id, antigravity.id)
    assert.equal(claudeBack.operatorLabel, claude.operatorLabel)
    assert.equal(antigravityBack.operatorLabel, antigravity.operatorLabel)
    assert.notEqual(callsignSuffix(claudeBack.operatorLabel), callsignSuffix(antigravityBack.operatorLabel))
  } finally {
    await db.close()
  }
})

test('a deliberately unregistered other-family holder frees its suffix without touching live callsigns', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'codorq-runtime'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const live = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-live',
      metadata: { operatorCallsign: 'cl-codorq-gamma' }
    })
    const stale = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'session-stale'
    })
    const freedSuffix = callsignSuffix(stale.operatorLabel)
    assert.equal(service.unregisterAgentInstance(stale.id, 'exit'), true)

    const newcomer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer'],
      sessionId: 'session-newcomer'
    })

    assert.equal(callsignSuffix(newcomer.operatorLabel), freedSuffix)
    assert.notEqual(callsignSuffix(newcomer.operatorLabel), 'gamma')
    const liveAfter = await service.getAgentInstanceByIdAsync(live.id)
    assert.equal(liveAfter?.operatorLabel || liveAfter?.metadata?.operatorLabel, 'cl-codorq-gamma')
  } finally {
    await db.close()
  }
})

function callsignSuffix(label: string | undefined | null): string | null {
  return label ? label.trim().split('-').pop() || null : null
}
