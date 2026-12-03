import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath, testFixtureRoot } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const logger = createMemoryEventLogger(testFixturePath('events'))
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('expire -> re-register with new sessionId reclaims same id when displayName matches', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-warm', title: 'Warm', paths: ['/tmp/ws-warm'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'ws-warm',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-1',
      metadata: { displayName: 'claude-ws-warm' }
    })

    db.raw().prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(original.id)

    const reactivated = await service.registerAgentInstance({
      workspaceId: 'ws-warm',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-2',
      metadata: { displayName: 'claude-ws-warm' }
    })

    assert.equal(reactivated.id, original.id, 'fresh sessionId must not block displayName-based reclaim')
    assert.equal(reactivated.status, 'active')
  } finally {
    await db.close()
  }
})

test('transport_dead -> re-register with new sessionId reclaims same id when displayName matches', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-td', title: 'TD', paths: ['/tmp/ws-td'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'ws-td',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-A',
      metadata: { displayName: 'claude-ws-td' }
    })

    db.raw().prepare("UPDATE agent_instances SET status = 'transport_dead', session_id = NULL WHERE id = ?").run(original.id)

    const reactivated = await service.registerAgentInstance({
      workspaceId: 'ws-td',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-B',
      metadata: { displayName: 'claude-ws-td' }
    })

    assert.equal(reactivated.id, original.id, 'transport_dead row with matching displayName must be reclaimed')
    assert.equal(reactivated.status, 'active')
  } finally {
    await db.close()
  }
})

test('pin-stickiness: task pinned to expired agent becomes claimable after displayName reclaim', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-pin', title: 'Pin', paths: ['/tmp/ws-pin'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'ws-pin',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-orig',
      metadata: { displayName: 'claude-ws-pin' }
    })

    const task = service.createTask({
      listId: 'work::workspace-ws-pin',
      title: 'Pinned dev task',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId: 'ws-pin',
        assignedAgentId: original.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    db.raw().prepare("UPDATE agent_instances SET status = 'transport_dead', session_id = NULL WHERE id = ?").run(original.id)
    await service.expireAllStaleAgents()

    const reactivated = await service.registerAgentInstance({
      workspaceId: 'ws-pin',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-new',
      metadata: { displayName: 'claude-ws-pin' }
    })

    assert.equal(reactivated.id, original.id, 'reclaim must reuse logical id across transport_dead')

    const restored = service['getTaskById'](task.id)
    assert.equal(restored?.metadata?.assignedAgentId, original.id, 'pin must remain on the reclaimed logical id')
  } finally {
    await db.close()
  }
})

test('different families in same workspace produce distinct ids', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-multi', title: 'Multi', paths: ['/tmp/ws-multi'] })

    const claudeAgent = await service.registerAgentInstance({
      workspaceId: 'ws-multi',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-claude',
      metadata: { displayName: 'claude-ws-multi' }
    })
    const geminiAgent = await service.registerAgentInstance({
      workspaceId: 'ws-multi',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-gemini',
      metadata: { displayName: 'gemini-ws-multi' }
    })

    assert.notEqual(claudeAgent.id, geminiAgent.id, 'distinct families must not collide on reclaim')
    assert.ok(claudeAgent.id.startsWith('claude-'))
    assert.ok(geminiAgent.id.startsWith('antigravity-'))
  } finally {
    await db.close()
  }
})

test('auto logical displayName is persisted to metadata and reclaims', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-col', title: 'Col', paths: ['/tmp/ws-col'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'ws-col',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-1'
    })

    const stored = db.raw().prepare('SELECT metadata_json, display_name FROM agent_instances WHERE id = ?').get(original.id) as { metadata_json: string | null; display_name: string }
    const storedMeta = stored.metadata_json ? JSON.parse(stored.metadata_json) : {}
    assert.equal(storedMeta.displayName, stored.display_name, 'logical displayName should be persisted for future reclaim')
    assert.ok(stored.display_name, 'precondition: display_name column populated')

    db.raw().prepare("UPDATE agent_instances SET status = 'transport_dead', session_id = NULL WHERE id = ?").run(original.id)

    const reactivated = await service.registerAgentInstance({
      workspaceId: 'ws-col',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-2',
      metadata: { displayName: stored.display_name }
    })

    assert.equal(reactivated.id, original.id, 'reclaim must match against display_name column, not just metadata.displayName')
    assert.equal(reactivated.status, 'active')
  } finally {
    await db.close()
  }
})

test('different displayName hint after expire still mints fresh id', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-diff', title: 'Diff', paths: ['/tmp/ws-diff'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'ws-diff',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-1',
      metadata: { displayName: 'claude-role-a' }
    })

    db.raw().prepare("UPDATE agent_instances SET status = 'transport_dead', session_id = NULL WHERE id = ?").run(original.id)

    const fresh = await service.registerAgentInstance({
      workspaceId: 'ws-diff',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-2',
      metadata: { displayName: 'claude-role-b' }
    })

    assert.notEqual(fresh.id, original.id, 'mismatched displayName must not reclaim — minted fresh id')
    assert.equal(fresh.status, 'active')
  } finally {
    await db.close()
  }
})

test('auto display names use stable logical workspace ordinals independent of backend ids', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })

    const first = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-1'
    })
    const second = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-2'
    })

    assert.match(first.id, /^codex-codorq-runtime-\d+$/)
    assert.match(second.id, /^codex-codorq-runtime-\d+$/)
    assert.equal(first.displayName, 'cx-codorq-alpha')
    assert.equal(second.displayName, 'cx-codorq-beta')
    assert.notEqual(first.id, first.displayName, 'operator label must not mirror backend id')
  } finally {
    await db.close()
  }
})

test('warmStartFrom stale target reclaims prior backend id and preserves logical display name', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-original'
    })

    db.raw().prepare("UPDATE agent_instances SET status = 'active', session_id = 'stale-session' WHERE id = ?").run(original.id)

    const resumed = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-new',
      metadata: { warmStartFrom: original.id }
    })

    assert.equal(resumed.id, original.id, 'active stale target should be reclaimed')
    assert.equal(resumed.displayName, 'cx-codorq-alpha', 'operator label should survive stale/resume')
    assert.equal(resumed.metadata?.operatorLabel, 'cx-codorq-alpha')
  } finally {
    await db.close()
  }
})

test('resume collapses duplicate same-session instances to a single active occupant', async () => {
  // Regression for c6398b31: on resume, warm-reclaim can mint a new agent id for the SAME
  // runtime session (prior id looks live) and the sessionId reclaim bails when it finds >1
  // candidate, so active instances accumulate for one session. The identity_conflict write
  // guard then refuses every actor. Registration must collapse occupancy back to one.
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-sess', title: 'Sess', paths: ['/tmp/ws-sess'] })

    const a1 = await service.registerAgentInstance({
      workspaceId: 'ws-sess', family: 'claude', roles: ['dev'], sessionId: 'sess-dup'
    })
    const a2 = await service.registerAgentInstance({
      workspaceId: 'ws-sess', family: 'claude', roles: ['dev'], sessionId: 'sess-other'
    })
    // Model the accumulated state: two active instances sharing one runtime session.
    db.raw().prepare("UPDATE agent_instances SET session_id = 'sess-dup' WHERE id = ?").run(a2.id)
    assert.equal(
      service.listActiveAgentInstancesBySession('ws-sess', 'sess-dup').length,
      2,
      'precondition: two active instances share the session'
    )

    // A resume registration on the same session must supersede the stale duplicate.
    const resumed = await service.registerAgentInstance({
      workspaceId: 'ws-sess', family: 'claude', roles: ['dev'], sessionId: 'sess-dup',
      metadata: { warmStartFrom: a2.id }
    })
    const actives = service.listActiveAgentInstancesBySession('ws-sess', 'sess-dup')
    assert.equal(actives.length, 1, 'session must map to exactly one active instance after resume')
    assert.equal(actives[0].id, resumed.id, 'the surviving occupant is the just-registered id')
    assert.equal(actives.some((a) => a.id === a1.id && a1.id !== resumed.id), false, 'the stale duplicate is superseded')

    // A further resume keeps occupancy at one (no unbounded growth).
    const resumedAgain = await service.registerAgentInstance({
      workspaceId: 'ws-sess', family: 'claude', roles: ['dev'], sessionId: 'sess-dup',
      metadata: { warmStartFrom: resumed.id }
    })
    assert.equal(
      service.listActiveAgentInstancesBySession('ws-sess', 'sess-dup').length,
      1,
      'occupancy stays at one across repeated resumes'
    )
    assert.equal(resumedAgain.status, 'active')
  } finally {
    await db.close()
  }
})

test('supersede does not retire a lead instance sharing the session', async () => {
  // The collapse must never drop the lead lock: a lead instance on the same session is left
  // for lead-state handling, not auto-retired by session supersede.
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-lead-sess', title: 'LeadSess', paths: ['/tmp/ws-lead-sess'] })

    const lead = await service.registerAgentInstance({
      workspaceId: 'ws-lead-sess', family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead',
      claimLeadIfMissing: true
    })
    assert.equal(lead.isLead, true, 'precondition: first agent holds lead')

    const worker = await service.registerAgentInstance({
      workspaceId: 'ws-lead-sess', family: 'claude', roles: ['dev'], sessionId: 'sess-worker'
    })
    db.raw().prepare("UPDATE agent_instances SET session_id = 'sess-lead' WHERE id = ?").run(worker.id)

    // Re-register the worker on the lead's session: worker duplicate collapses, lead survives.
    const resumed = await service.registerAgentInstance({
      workspaceId: 'ws-lead-sess', family: 'claude', roles: ['dev'], sessionId: 'sess-lead',
      metadata: { warmStartFrom: worker.id }
    })
    const actives = service.listActiveAgentInstancesBySession('ws-lead-sess', 'sess-lead')
    const ids = actives.map((a) => a.id).sort()
    assert.ok(ids.includes(lead.id), 'lead instance must not be superseded')
    assert.ok(ids.includes(resumed.id), 'the resumed worker occupant survives')
  } finally {
    await db.close()
  }
})

test('reclaim keeps the stored operator callsign even when an earlier slot is free', async () => {
  // Regression for 78cb6e59: without seeding the reclaimed record's stored callsign,
  // resolveOperatorCallsign falls into first-free-slot allocation and the reclaimed
  // agent steals the lowest freed slot instead of keeping its own label.
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })

    const alpha = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-cs-a'
    })
    const beta = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-cs-b'
    })
    assert.equal(alpha.displayName, 'cl-codorq-alpha')
    assert.equal(beta.displayName, 'cl-codorq-beta')

    // Deliberate unregister frees alpha's slot; beta's transport dies but stays reclaimable.
    db.raw().prepare("UPDATE agent_instances SET status = 'expired', exit_reason = 'unregistered', session_id = NULL WHERE id = ?").run(alpha.id)
    db.raw().prepare("UPDATE agent_instances SET status = 'transport_dead', session_id = NULL WHERE id = ?").run(beta.id)

    const betaLogical = (db.raw().prepare('SELECT display_name FROM agent_instances WHERE id = ?').get(beta.id) as { display_name: string }).display_name
    const reactivated = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-cs-b2',
      metadata: { displayName: betaLogical }
    })

    assert.equal(reactivated.id, beta.id, 'precondition: reclaim reuses the logical id')
    assert.equal(reactivated.displayName, 'cl-codorq-beta', 'reclaim must keep the stored callsign, not grab the freed alpha slot')
    assert.equal(reactivated.metadata?.operatorCallsign, 'cl-codorq-beta')
  } finally {
    await db.close()
  }
})

test('staggered two-agent re-register does not swap callsigns', async () => {
  // The observed incident (78cb6e59): both agents drop out, then re-register in the
  // opposite order while neither label is reserved. Pre-fix, whoever registered first
  // took alpha regardless of history — the pair swapped labels.
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })

    const alpha = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-sw-a'
    })
    const beta = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-sw-b'
    })

    // Expired with no exit_reason and no expires_at: reclaimable, but the label
    // reservation window no longer covers either slot.
    db.raw().prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id IN (?, ?)").run(alpha.id, beta.id)

    const logicalOf = (id: string) =>
      (db.raw().prepare('SELECT display_name FROM agent_instances WHERE id = ?').get(id) as { display_name: string }).display_name

    const betaBack = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-sw-b2',
      metadata: { displayName: logicalOf(beta.id) }
    })
    const alphaBack = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-sw-a2',
      metadata: { displayName: logicalOf(alpha.id) }
    })

    assert.equal(betaBack.id, beta.id)
    assert.equal(alphaBack.id, alpha.id)
    assert.equal(betaBack.displayName, 'cl-codorq-beta', 'beta re-registering first must not steal alpha')
    assert.equal(alphaBack.displayName, 'cl-codorq-alpha', 'alpha keeps its own label')
  } finally {
    await db.close()
  }
})

test('seeded callsign yields to a genuine collision with another reserved label', async () => {
  // The seed must not override the collision strip: if the stored callsign is now held
  // by a different live agent, the reclaim re-slots instead of duplicating the label.
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })

    const alpha = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-col-a'
    })
    const beta = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-col-b'
    })
    assert.equal(beta.displayName, 'cl-codorq-beta', 'precondition: beta holds cl-codorq-beta')

    // Model a historic duplicate: alpha's stored metadata claims beta's live label.
    const alphaRow = db.raw().prepare('SELECT display_name, metadata_json FROM agent_instances WHERE id = ?').get(alpha.id) as { display_name: string; metadata_json: string | null }
    const corrupted = { ...(alphaRow.metadata_json ? JSON.parse(alphaRow.metadata_json) : {}), operatorCallsign: 'cl-codorq-beta', operatorLabel: 'cl-codorq-beta' }
    db.raw().prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL, metadata_json = ? WHERE id = ?").run(JSON.stringify(corrupted), alpha.id)

    const reactivated = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'], sessionId: 'sess-col-a2',
      metadata: { displayName: alphaRow.display_name }
    })

    assert.equal(reactivated.id, alpha.id)
    assert.notEqual(reactivated.displayName, 'cl-codorq-beta', 'seeded hint colliding with a reserved label must be re-slotted')
    assert.equal(reactivated.displayName, 'cl-codorq-alpha', 'first free slot after the collision strip')
  } finally {
    await db.close()
  }
})

test('warmStartFrom live target allocates a distinct logical ordinal for same-family sibling', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-live'
    })
    service.upsertSession({
      id: 'sess-live',
      agent: 'codex',
      title: original.displayName,
      metadata: { workspaceId: 'codorq-runtime' }
    })

    // Naming a live identity is now a refused resume rather than a request for a sibling
    // (task b629f49a, AC1), so a genuine second agent registers without naming it. The ordinal
    // allocation this test exists for is unchanged and still covered.
    await assert.rejects(
      () => service.registerAgentInstance({
        workspaceId: 'codorq-runtime',
        family: 'codex',
        roles: ['dev'],
        sessionId: 'sess-sibling',
        metadata: { warmStartFrom: original.id }
      }),
      /already live on session sess-live/
    )

    const sibling = await service.registerAgentInstance({
      workspaceId: 'codorq-runtime',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-sibling'
    })

    assert.notEqual(sibling.id, original.id)
    assert.equal(original.displayName, 'cx-codorq-alpha')
    assert.equal(sibling.displayName, 'cx-codorq-beta')
  } finally {
    await db.close()
  }
})
