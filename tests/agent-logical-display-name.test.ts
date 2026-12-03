import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { agentOperatorIdentityValues } from '../src/core/scheduler-assignment.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

async function createService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work',
    redactSensitive: false,
    sensitivity: 'private'
  }))
  return { db, service }
}

test('agent registration allocates stable workspace-wide ordinal labels across families', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const first = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-1'
    })
    const second = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['frontend_dev'],
      sessionId: 'session-2'
    })
    const gemini = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'session-3'
    })
    const claude = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-4'
    })

    assert.equal(first.displayName, 'cx-codorq-alpha')
    assert.equal(first.agentInstanceId, first.id)
    assert.equal(first.logicalName, 'codex-codorq-1')
    assert.equal(first.operatorLabel, 'cx-codorq-alpha')
    assert.equal(second.displayName, 'cx-codorq-beta')
    assert.equal(gemini.displayName, 'ag-codorq-gamma')
    assert.equal(claude.displayName, 'cl-codorq-delta')
    assert.equal(first.metadata?.operatorLabel, 'cx-codorq-alpha')
  } finally {
    await db.close()
  }
})

test('Greek callsign suffixes do not collide across families in the same workspace', async () => {
  const { db, service } = await createService()
  try {
    const { resolveOperatorCallsign } = await import('../src/core/callsign.js')
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const codex = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-codex'
    })
    const claude = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-claude'
    })

    const codexCallsign = resolveOperatorCallsign({
      family: 'codex',
      workspaceId: 'codorq-runtime',
      logicalName: codex.logicalName,
      metadata: codex.metadata
    })
    const claudeCallsign = resolveOperatorCallsign({
      family: 'claude',
      workspaceId: 'codorq-runtime',
      logicalName: claude.logicalName,
      metadata: claude.metadata
    })

    assert.equal(codexCallsign, 'cx-codorq-alpha')
    assert.equal(claudeCallsign, 'cl-codorq-beta')
    assert.notEqual(codexCallsign.split('-').pop(), claudeCallsign.split('-').pop())
  } finally {
    await db.close()
  }
})

test('warm-start reclaim preserves the predecessor logical label', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const predecessor = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-a'
    })

    // @ts-ignore - private db access for focused registration setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(predecessor.id)

    const reclaimed = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'session-b',
      metadata: { warmStartFrom: predecessor.id }
    })

    assert.equal(reclaimed.id, predecessor.id)
    assert.equal(reclaimed.displayName, 'cl-codorq-alpha')
    assert.equal(reclaimed.metadata?.operatorLabel, 'cl-codorq-alpha')
  } finally {
    await db.close()
  }
})

test('workspace-my-work exposes the logical display name for terminal title sync', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const agent = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['frontend_dev'],
      sessionId: 'session-title'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'codorq-runtime',
      agentId: agent.id,
      sessionId: 'session-title'
    })

    const work = await service.workspaceMyWork('codorq-runtime', agent.id)
    assert.equal(work.ok, true)
    if (!work.ok) throw new Error('expected ok')
    assert.equal(work.agentInstanceId, agent.id)
    assert.equal(work.logicalName, 'codex-codorq-1')
    assert.equal(work.operatorLabel, 'cx-codorq-alpha')
    assert.equal(work.displayName, 'cx-codorq-alpha')
  } finally {
    await db.close()
  }
})

test('agent_update canonicalizes callsign-style display metadata into top-level identity', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-update-identity'
    })

    const updated = await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { displayName: 'cx-codorq-alpha.20' }
    })

    assert.equal(updated.displayName, 'cx-codorq-alpha.20')
    assert.equal(updated.operatorLabel, 'cx-codorq-alpha.20')
    assert.equal(updated.metadata?.displayName, 'cx-codorq-alpha.20')
    assert.equal(updated.metadata?.operatorLabel, 'cx-codorq-alpha.20')
    assert.equal(updated.metadata?.operatorCallsign, 'cx-codorq-alpha.20')
  } finally {
    await db.close()
  }
})

test('workspace bootstrap exposes immutable ids and logical operator identities together', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const agent = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['frontend_dev'],
      sessionId: 'session-bootstrap'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'codorq-runtime',
      agentId: agent.id,
      sessionId: 'session-bootstrap'
    })
    const bootstrap = await service.workspaceBootstrap('codorq-runtime', agent.id, { sections: ['agents', 'me'] })
    const listed = bootstrap?.agents?.find((entry) => entry.id === agent.id)

    assert.ok(listed)
    assert.equal(listed!.agentInstanceId, agent.id)
    assert.equal(listed!.id, agent.id)
    assert.equal(listed!.logicalName, 'codex-codorq-1')
    assert.equal(listed!.operatorLabel, 'cx-codorq-alpha')
    assert.equal(bootstrap?.me?.agentInstanceId, agent.id)
    assert.equal(bootstrap?.me?.logicalName, 'codex-codorq-1')
    assert.equal(bootstrap?.me?.displayName, 'cx-codorq-alpha')
  } finally {
    await db.close()
  }
})

test('fresh registration without identity hint mints a new logical slot', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const first = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev']
    })

    // @ts-ignore - private db access for focused registration setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(first.id)

    const resumed = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev']
    })
    assert.notEqual(resumed.id, first.id)
    assert.equal(resumed.displayName, 'cx-codorq-alpha')
    assert.equal(resumed.logicalName, 'codex-codorq-2')

    const second = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['frontend_dev'],
      sessionId: 'session-2'
    })
    // @ts-ignore - private db access for focused registration setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id IN (?, ?, ?)")
      .run(first.id, resumed.id, second.id)

    const fresh = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev']
    })
    assert.notEqual(fresh.id, first.id)
    assert.notEqual(fresh.id, resumed.id)
    assert.notEqual(fresh.id, second.id)
    assert.equal(fresh.displayName, 'cx-codorq-alpha')
    assert.equal(fresh.logicalName, 'codex-codorq-4')
  } finally {
    await db.close()
  }
})

test('operator callsign allocation ignores many expired numeric logical labels', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const ids: string[] = []
    for (let i = 0; i < 12; i += 1) {
      const agent = await service.registerAgentInstance({
        workspaceId: 'codorq-runtime',
        family: 'codex',
        roles: ['dev'],
        sessionId: `expired-session-${i}`
      })
      ids.push(agent.id)
      // @ts-ignore - private db access for focused registration setup
      service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(agent.id)
    }

    const fresh = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'fresh-live-session'
    })

    assert.ok(!ids.includes(fresh.id))
    assert.equal(fresh.logicalName, 'codex-codorq-13')
    assert.equal(fresh.displayName, 'cx-codorq-alpha')
    assert.equal(fresh.metadata?.operatorLabel, 'cx-codorq-alpha')
  } finally {
    await db.close()
  }
})

test('operator callsign allocation skips active label collisions deterministically', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const active = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'active-alpha'
    })
    assert.equal(active.displayName, 'cx-codorq-alpha')

    const expired = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'expired-beta'
    })
    // @ts-ignore - private db access for focused registration setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(expired.id)

    const fresh = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['frontend_dev'],
      sessionId: 'fresh-beta'
    })

    assert.equal(fresh.displayName, 'cx-codorq-beta')
    assert.equal(fresh.logicalName, 'codex-codorq-3')
  } finally {
    await db.close()
  }
})

test('display-name reclaim preserves the logical label when candidates are unambiguous', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const first = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev']
    })

    // @ts-ignore - private db access for focused registration setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?")
      .run(first.id)

    const resumed = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: first.displayName }
    })
    assert.equal(resumed.id, first.id)
    assert.equal(resumed.displayName, 'cx-codorq-alpha')

    const second = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['frontend_dev'],
      sessionId: 'session-2'
    })
    // @ts-ignore - private db access for focused registration setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id IN (?, ?)")
      .run(resumed.id, second.id)

    const fresh = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'codex-codorq-ambiguous' }
    })
    assert.notEqual(fresh.id, resumed.id)
    assert.notEqual(fresh.id, second.id)
    assert.equal(fresh.displayName, 'cx-codorq-alpha')
  } finally {
    await db.close()
  }
})

test('reclaim with explicit displayName whose ordinal collides with an active other-family agent reallocates the suffix', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })

    const codex = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-codex'
    })
    assert.equal(codex.displayName, 'cx-codorq-alpha')

    // Simulate legacy data: a Claude agent whose displayName carries ordinal 1
    // (alpha), colliding with the active codex agent.
    const legacy = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-claude-legacy',
      metadata: { displayName: 'claude-codorq-1' }
    })
    // Without conflict resolution this would also be claude-codorq-1 (alpha).
    // With conflict resolution, the colliding explicit name is replaced by the
    // next workspace-wide ordinal.
    assert.equal(legacy.displayName, 'cl-codorq-beta')
  } finally {
    await db.close()
  }
})

test('agent_update setting displayName updates logicalDisplayName and operatorLabel consistently', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-display'
    })

    const updated = await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { displayName: 'cx-codorq-delta' }
    })

    assert.equal(updated.displayName, 'cx-codorq-delta')
    assert.equal(updated.logicalName, 'cx-codorq-delta')
    assert.equal(updated.operatorLabel, 'cx-codorq-delta')
    assert.equal(updated.metadata?.logicalDisplayName, 'cx-codorq-delta')
    assert.equal(updated.metadata?.operatorLabel, 'cx-codorq-delta')
  } finally {
    await db.close()
  }
})

test('agent_update setting logicalDisplayName updates displayName and operatorLabel consistently', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-logical'
    })

    const updated = await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { logicalDisplayName: 'cx-codorq-epsilon' }
    })

    assert.equal(updated.displayName, 'cx-codorq-epsilon')
    assert.equal(updated.logicalName, 'cx-codorq-epsilon')
    assert.equal(updated.operatorLabel, 'cx-codorq-epsilon')
    assert.equal(updated.metadata?.displayName, 'cx-codorq-epsilon')
    assert.equal(updated.metadata?.logicalDisplayName, 'cx-codorq-epsilon')
  } finally {
    await db.close()
  }
})

test('agent_update to a non-callsign clears operator callsign labels', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-custom'
    })

    const updated = await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { displayName: 'custom-name' }
    })

    assert.equal(updated.displayName, 'custom-name')
    assert.equal(updated.logicalName, 'custom-name')
    assert.equal(updated.operatorLabel, 'custom-name')
    assert.equal(updated.metadata?.operatorLabel, 'custom-name')
    assert.equal(updated.metadata?.operatorCallsign, 'custom-name')
  } finally {
    await db.close()
  }
})

test('one agent_update rename clears a duplicate_identity label overlap from every identity field', async () => {
  const { db, service } = await createService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq'] })
    const holder = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-holder',
      metadata: { displayName: 'cx-codorq-zeta' }
    })
    const duplicate = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-duplicate'
    })

    // The state a warm-start reclaim can leave behind: the logical label collides with a live
    // agent while the other fields do not. This is written with canonicalization off precisely
    // because that is how an internal caller writes individual fields.
    const collided = await service.updateAgentInstanceAsync({
      agentId: duplicate.id,
      metadata: { logicalDisplayName: 'cx-codorq-zeta' },
      canonicalizeIdentityLabels: false
    })
    const holderValues = agentOperatorIdentityValues(holder)
    assert.ok(
      [...agentOperatorIdentityValues(collided)].some((value) => holderValues.has(value)),
      'fixture must actually overlap, or the assertion below proves nothing'
    )

    const renamed = await service.updateAgentInstanceAsync({
      agentId: duplicate.id,
      metadata: { displayName: 'cx-codorq-eta' }
    })

    assert.deepEqual(
      [...agentOperatorIdentityValues(renamed)].filter((value) => holderValues.has(value)),
      [],
      'a single rename must leave no stale label behind, or duplicate_identity survives it'
    )
    assert.equal(renamed.displayName, 'cx-codorq-eta')
    assert.equal(renamed.logicalName, 'cx-codorq-eta')
    assert.equal(renamed.operatorLabel, 'cx-codorq-eta')
    assert.equal(renamed.metadata?.logicalDisplayName, 'cx-codorq-eta')
    assert.equal(renamed.metadata?.operatorCallsign, 'cx-codorq-eta')
  } finally {
    await db.close()
  }
})
