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

// Make an agent's bound session look stale to the reclaim slices (so a slice would
// select it) while keeping its process alive (so the identity guard must still refuse).
function ageSessionButKeepProcessAlive(db: any, sessionId: string) {
  const sixMinAgo = new Date(Date.now() - 6 * 60 * 1000).toISOString()
  db.raw().prepare(`UPDATE sessions SET pid = ?, updated_at = ? WHERE id = ?`).run(process.pid, sixMinAgo, sessionId)
}

test('a second live terminal cannot reclaim an active agent id held by another session', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idguard'
    service.upsertWorkspace({ id: wsId, title: 'Identity guard', paths: ['/tmp/ws-idguard'] })

    const first = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-A'
    })
    // First terminal's process is alive but its MCP heartbeat has lapsed, which is the
    // exact window in which a slice would otherwise hand its id to a second terminal.
    ageSessionButKeepProcessAlive(db, 'sess-A')

    // Second terminal cold-registers requesting the same displayName (no sessionId).
    const second = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], metadata: { displayName: first.displayName }
    })

    assert.notEqual(second.id, first.id, 'guard must mint a fresh id rather than share the live agent id')
    assert.notEqual(second.displayName, first.displayName, 'guard must mint a distinct displayName, not reuse the live owner callsign')

    const firstAfter = await service.getAgentInstanceByIdAsync(first.id)
    assert.equal(firstAfter?.status, 'active', 'the live owner must remain active and untouched')
    assert.equal(firstAfter?.sessionId, 'sess-A', 'the live owner keeps its session binding')

    // No two active agents may share a displayName or operator-facing callsign/operatorLabel.
    const activeAgents = (await service.listActiveAgentInstancesAsync(wsId)).filter((a) => a.status === 'active')
    const displayNames = activeAgents.map((a) => a.displayName)
    assert.equal(new Set(displayNames).size, displayNames.length, 'active agents must have unique displayNames')
    const callsigns = activeAgents.map((a) =>
      (typeof a.metadata?.operatorLabel === 'string' && a.metadata.operatorLabel) ||
      (typeof a.metadata?.operatorCallsign === 'string' && a.metadata.operatorCallsign) ||
      a.displayName
    )
    assert.equal(new Set(callsigns).size, callsigns.length, 'active agents must have unique operator callsigns')
  } finally {
    await db.close()
  }
})

test('warmStartFrom reclaim of the same id is refused while the owner is live', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idguard-warm'
    service.upsertWorkspace({ id: wsId, title: 'Identity guard warm', paths: ['/tmp/ws-idguard-warm'] })

    const first = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-A'
    })
    ageSessionButKeepProcessAlive(db, 'sess-A')

    // "Refused" now means the call fails, not that it quietly returns a different agent. A caller
    // that named this identity asked to resume it; minting a sibling answers a question it did not
    // ask and hides the duplicate resume (task b629f49a, AC1).
    await assert.rejects(
      () => service.registerAgentInstance({
        workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-B',
        metadata: { warmStartFrom: first.id }
      }),
      /already live on session sess-A/,
      'a different live session must not warm-start onto a live owner id'
    )

    const firstAfter = await service.getAgentInstanceByIdAsync(first.id)
    assert.equal(firstAfter?.status, 'active')
    assert.equal(firstAfter?.sessionId, 'sess-A')

    const active = (await service.listActiveAgentInstancesAsync(wsId)).filter((a) => a.status === 'active')
    assert.equal(active.length, 1, 'the refused resume created no second identity')
  } finally {
    await db.close()
  }
})

test('concurrent cold registrations with the same displayName mint unique live identities', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idguard-concurrent'
    service.upsertWorkspace({ id: wsId, title: 'Identity guard concurrent', paths: ['/tmp/ws-idguard-concurrent'] })

    const [first, second] = await Promise.all([
      service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['dev'],
        sessionId: 'sess-A',
        metadata: { displayName: 'claude-shared' }
      }),
      service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['dev'],
        sessionId: 'sess-B',
        metadata: { displayName: 'claude-shared' }
      })
    ])

    assert.notEqual(first.id, second.id, 'concurrent terminals must receive distinct backend agent ids')
    assert.notEqual(first.displayName, second.displayName, 'concurrent terminals must receive distinct operator-facing display names')
    assert.equal(first.sessionId, 'sess-A')
    assert.equal(second.sessionId, 'sess-B')

    const active = (await service.listActiveAgentInstancesAsync(wsId)).filter((a) => a.status === 'active')
    assert.equal(active.length, 2)
    assert.equal(new Set(active.map((a) => a.id)).size, 2, 'active backend ids must be unique')
    assert.equal(new Set(active.map((a) => a.displayName)).size, 2, 'active displayNames must be unique')
    assert.equal(new Set(active.map((a) => a.operatorLabel)).size, 2, 'active operator labels must be unique')
  } finally {
    await db.close()
  }
})

test('concurrent cold registrations with the same displayName and operator label mint unique live identities', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idguard-label'
    service.upsertWorkspace({ id: wsId, title: 'Identity guard label', paths: ['/tmp/ws-idguard-label'] })

    const [first, second] = await Promise.all([
      service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['dev'],
        sessionId: 'sess-A',
        metadata: {
          displayName: 'claude-shared',
          operatorLabel: 'cl-shared',
          operatorCallsign: 'cl-shared'
        }
      }),
      service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['dev'],
        sessionId: 'sess-B',
        metadata: {
          displayName: 'claude-shared',
          operatorLabel: 'cl-shared',
          operatorCallsign: 'cl-shared'
        }
      })
    ])

    assert.notEqual(first.id, second.id, 'concurrent terminals must receive distinct backend agent ids')
    assert.notEqual(first.displayName, second.displayName, 'duplicate explicit labels must not survive on both live agents')
    assert.notEqual(first.operatorLabel, second.operatorLabel, 'operator labels must be unique across live agents')

    const active = (await service.listActiveAgentInstancesAsync(wsId)).filter((a) => a.status === 'active')
    assert.equal(active.length, 2)
    assert.equal(new Set(active.map((a) => a.id)).size, 2, 'active backend ids must be unique')
    assert.equal(new Set(active.map((a) => a.displayName)).size, 2, 'active displayNames must be unique')
    assert.equal(new Set(active.map((a) => a.operatorLabel)).size, 2, 'active operator labels must be unique')
  } finally {
    await db.close()
  }
})

test('same session re-registration stays idempotent (guard does not fire)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idguard-same'
    service.upsertWorkspace({ id: wsId, title: 'Identity guard same', paths: ['/tmp/ws-idguard-same'] })

    const first = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-A'
    })
    ageSessionButKeepProcessAlive(db, 'sess-A')

    // Same physical terminal re-registers on its own session id -> must reuse the id.
    const again = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-A',
      metadata: { warmStartFrom: first.id }
    })
    assert.equal(again.id, first.id, 'the same session must keep its own agent id')
  } finally {
    await db.close()
  }
})

test('an expired (no longer live) owner id is still reclaimable', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idguard-expired'
    service.upsertWorkspace({ id: wsId, title: 'Identity guard expired', paths: ['/tmp/ws-idguard-expired'] })

    const first = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-A'
    })
    // Owner genuinely gone: agent expired and its session detached.
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired' WHERE id = ?`).run(first.id)
    db.raw().prepare(`UPDATE sessions SET status = 'detached' WHERE id = ?`).run('sess-A')

    const resumed = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-B',
      metadata: { warmStartFrom: first.id }
    })
    assert.equal(resumed.id, first.id, 'an expired owner id must still be reclaimable by a fresh session')
  } finally {
    await db.close()
  }
})
