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

async function newWorkspace(service: MemoryService, id: string) {
  await service.upsertWorkspaceAsync({ id, title: id, paths: [`/tmp/${id}`] })
}

test('an explicit operator-callsign displayName is applied at register instead of a free-slot label', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'orb2'
    await newWorkspace(service, wsId)

    // The slot that plain allocation would hand out next is beta; the caller asks for gamma.
    const holder = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-holder'
    })
    assert.equal(holder.operatorLabel, 'cl-orb2-alpha')

    const explicit = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'session-explicit',
      metadata: { displayName: 'cl-orb2-gamma' }
    })

    assert.equal(explicit.operatorLabel, 'cl-orb2-gamma', 'register must honour the explicit label')
    assert.equal(explicit.displayName, 'cl-orb2-gamma', 'the returned label is the applied one')

    const stored = await service.getAgentInstanceByIdAsync(explicit.id)
    assert.equal(stored?.metadata?.operatorLabel, 'cl-orb2-gamma')
    assert.equal(stored?.metadata?.operatorCallsign, 'cl-orb2-gamma')
    assert.equal(stored?.logicalName, 'cl-orb2-gamma')
  } finally {
    await db.close()
  }
})

test('an explicit displayName that collides with a live label still falls through to allocation', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'orb2'
    await newWorkspace(service, wsId)

    const live = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-live',
      metadata: { displayName: 'cl-orb2-gamma' }
    })
    assert.equal(live.operatorLabel, 'cl-orb2-gamma')

    const newcomer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-newcomer',
      metadata: { displayName: 'cl-orb2-gamma' }
    })

    assert.notEqual(newcomer.id, live.id)
    assert.notEqual(newcomer.operatorLabel, 'cl-orb2-gamma', 'a live holder keeps its callsign')

    const liveAfter = await service.getAgentInstanceByIdAsync(live.id)
    assert.equal(liveAfter?.operatorLabel, 'cl-orb2-gamma')
  } finally {
    await db.close()
  }
})

test('priorAgentId reclaims the prior label without a follow-up agent_update', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'orb2'
    await newWorkspace(service, wsId)

    // A peer occupies alpha so a fall-through to allocation would be visible as a label change.
    await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-peer'
    })
    const first = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-first',
      metadata: { displayName: 'cl-orb2-gamma' }
    })
    assert.equal(first.operatorLabel, 'cl-orb2-gamma')

    // Restart: the pane's process is gone, the identity stays revivable.
    db.raw().prepare(`
      UPDATE agent_instances SET status = 'expired', expires_at = ?, exit_reason = NULL, session_id = NULL WHERE id = ?
    `).run(new Date().toISOString(), first.id)
    db.raw().prepare(`UPDATE sessions SET status = 'ended' WHERE id = ?`).run('session-first')

    const back = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-second',
      // What the MCP layer's priorAgentId alias normalizes to.
      metadata: { warmStartFrom: first.id }
    })

    assert.equal(back.id, first.id, 'priorAgentId must reclaim the same identity')
    assert.equal(back.operatorLabel, 'cl-orb2-gamma', 'the reclaimed identity keeps its label')
    assert.equal(back.displayName, 'cl-orb2-gamma')
  } finally {
    await db.close()
  }
})

test('an explicit displayName outranks the reclaimed stored label on re-register', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'orb2'
    await newWorkspace(service, wsId)

    const first = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-first',
      metadata: { displayName: 'cl-orb2-delta' }
    })
    assert.equal(first.operatorLabel, 'cl-orb2-delta')

    db.raw().prepare(`
      UPDATE agent_instances SET status = 'expired', expires_at = ?, exit_reason = NULL, session_id = NULL WHERE id = ?
    `).run(new Date().toISOString(), first.id)
    db.raw().prepare(`UPDATE sessions SET status = 'ended' WHERE id = ?`).run('session-first')

    const renamed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-second',
      metadata: { warmStartFrom: first.id, displayName: 'cl-orb2-gamma' }
    })

    assert.equal(renamed.id, first.id)
    assert.equal(renamed.operatorLabel, 'cl-orb2-gamma', 'the caller-supplied label wins over the stored one')
    assert.equal(renamed.logicalName, 'cl-orb2-gamma')
  } finally {
    await db.close()
  }
})

test('a restarted session with neither a session id nor a prior agent id recovers its identity from its label', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'orb2'
    await newWorkspace(service, wsId)

    const before = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'session-before',
      metadata: { displayName: 'cl-orb2-gamma' }
    })
    assert.equal(before.operatorLabel, 'cl-orb2-gamma')

    // Runtime restart: no CODORQ_SESSION_ID survives and the agent id was never persisted
    // anywhere the new process can read. All it still knows is what the operator calls it.
    db.raw().prepare(`
      UPDATE agent_instances SET status = 'expired', expires_at = ?, exit_reason = NULL, session_id = NULL WHERE id = ?
    `).run(new Date().toISOString(), before.id)
    db.raw().prepare(`UPDATE sessions SET status = 'ended' WHERE id = ?`).run('session-before')

    const after = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      metadata: { displayName: 'cl-orb2-gamma' }
    })

    assert.equal(after.id, before.id, 'the label must recover the identity instead of minting a new record')
    assert.equal(after.operatorLabel, 'cl-orb2-gamma')
  } finally {
    await db.close()
  }
})

test('a terminal binding pane title is relabelled when the agent display name changes', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'orb2'
    await newWorkspace(service, wsId)

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'session-bound',
      metadata: { displayName: 'cl-orb2-beta' }
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      tmuxSessionName: 'tns-codorq-host2',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 3,
      paneTitle: 'cl-orb2-beta DR opus'
    })

    await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { displayName: 'cl-orb2-gamma', operatorLabel: 'cl-orb2-gamma' }
    })

    const binding = await service.getTerminalBinding(agent.id, wsId)
    const renamed = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(renamed?.displayName, 'cl-orb2-gamma')
    assert.equal(
      binding?.paneTitle?.split(/\s+/)[0],
      'cl-orb2-gamma',
      `stored pane title must not keep naming the old label, got ${binding?.paneTitle}`
    )
    assert.equal(binding?.paneTitle, 'cl-orb2-gamma DR opus', 'only the label token is rewritten')
  } finally {
    await db.close()
  }
})

test('a rename applied by the agent_register reclaim path also relabels the binding pane title', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'orb2'
    await newWorkspace(service, wsId)

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'session-bound',
      metadata: { displayName: 'cl-orb2-beta' }
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      tmuxSessionName: 'tns-codorq-host2',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 3,
      paneTitle: 'cl-orb2-beta DR opus'
    })

    // The flow from the bug report: the same session re-registers under a new callsign.
    const renamed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'session-bound',
      metadata: { displayName: 'cl-orb2-gamma' }
    })

    assert.equal(renamed.id, agent.id, 'the same identity must be reclaimed, not a new record')
    assert.equal(renamed.operatorLabel, 'cl-orb2-gamma')

    const binding = await service.getTerminalBinding(agent.id, wsId)
    assert.equal(
      binding?.paneTitle?.split(/\s+/)[0],
      'cl-orb2-gamma',
      `stored pane title must not keep naming the old label, got ${binding?.paneTitle}`
    )
    assert.equal(binding?.paneTitle, 'cl-orb2-gamma DR opus', 'only the label token is rewritten')
  } finally {
    await db.close()
  }
})
