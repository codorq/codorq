import test from 'node:test'
import assert from 'node:assert/strict'
import { decideExpiredLeadLockState } from '../src/core/agent-liveness-reaper.js'
import { decideMaintenanceRegistration, isMaintenanceStatus } from '../src/core/workspace-maintenance-guard.js'
import { buildIdleWakeAssignmentMetadata } from '../src/core/scheduler-assignment.js'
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

// The recorded incident: 2026-08-17T06:03:06Z, prevLeadState 'provisional', trigger stale-expiry,
// actor 'system', while pane %1 was alive with the operator in it.
test('AC1: a provisional lead whose binding still resolves keeps a recoverable lock', () => {
  const decision = decideExpiredLeadLockState({
    leadAgentId: 'claude-codorq-runtime-561',
    previousLeadState: 'provisional',
    bindingResolves: true
  })
  assert.equal(decision.leadState, 'stale_locked')
  assert.equal(decision.leadAgentId, 'claude-codorq-runtime-561')
  assert.match(decision.reason, /terminal binding still resolved/)
})

test('AC1 regression: a lead with no resolvable binding still loses the lock outright', () => {
  const decision = decideExpiredLeadLockState({
    leadAgentId: 'claude-codorq-runtime-561',
    previousLeadState: 'provisional',
    bindingResolves: false
  })
  assert.equal(decision.leadState, 'missing')
  assert.equal(decision.leadAgentId, null)
})

test('locked leads keep the pre-existing fa66bee4 behaviour regardless of binding', () => {
  for (const bindingResolves of [true, false]) {
    const decision = decideExpiredLeadLockState({
      leadAgentId: 'lead-1',
      previousLeadState: 'locked',
      bindingResolves
    })
    assert.equal(decision.leadState, 'stale_locked', `locked lead with bindingResolves=${bindingResolves}`)
    assert.equal(decision.leadAgentId, 'lead-1')
  }
})

test('an already stale_locked lead does not decay further into missing', () => {
  const decision = decideExpiredLeadLockState({
    leadAgentId: 'lead-1',
    previousLeadState: 'stale_locked',
    bindingResolves: false
  })
  assert.equal(decision.leadState, 'stale_locked')
})

test('AC6: maintenance mode blocks new registration but never a self-reclaim', () => {
  for (const status of ['paused', 'draining']) {
    const fresh = decideMaintenanceRegistration('codorq-runtime', { workspaceStatus: status })
    assert.equal(fresh.allowed, false, `${status} must still block a brand-new agent`)
    // The dead end was that the error named no way out at all.
    assert.match(fresh.error ?? '', /session_start/)
    assert.match(fresh.error ?? '', /priorAgentId/)

    assert.equal(
      decideMaintenanceRegistration('codorq-runtime', { workspaceStatus: status, priorAgentId: 'claude-codorq-runtime-561' }).allowed,
      true,
      `${status} must admit a reclaim by priorAgentId`
    )
    assert.equal(
      decideMaintenanceRegistration('codorq-runtime', { workspaceStatus: status, sessionId: 'sess-1' }).allowed,
      true,
      `${status} must admit a reclaim by sessionId`
    )
  }
})

test('AC6: blank continuity signals are not treated as a reclaim', () => {
  const decision = decideMaintenanceRegistration('codorq-runtime', {
    workspaceStatus: 'paused',
    priorAgentId: '   ',
    sessionId: ''
  })
  assert.equal(decision.allowed, false)
})

// AC4: routing must never be attributed to a lead that does not exist. The dispatch still happens
// — 'missing' is also the resting state of a workspace that never had a lead — but it is labelled.
test('AC4: an idle-wake dispatch records whether any lead authorised it', () => {
  const task = { id: 't1', title: 'T', status: 'ready', metadata: {} } as never
  const agent = { id: 'a1', displayName: 'cl-alpha', roles: ['dev'] } as never
  const now = '2026-08-17T09:00:00.000Z'

  const leaderless = buildIdleWakeAssignmentMetadata({ task, agent, reason: 'fill', now, leadAuthorityMissing: true })
  assert.equal((leaderless.routing as Record<string, unknown>).leadAuthority, 'none')

  const led = buildIdleWakeAssignmentMetadata({ task, agent, reason: 'fill', now, leadAuthorityMissing: false })
  assert.equal((led.routing as Record<string, unknown>).leadAuthority, 'lead')
})

test('non-maintenance statuses are untouched', () => {
  for (const status of ['active', 'idle']) {
    assert.equal(isMaintenanceStatus(status), false)
    assert.equal(decideMaintenanceRegistration('codorq-runtime', { workspaceStatus: status }).allowed, true)
  }
})

// End-to-end on the real sweep: the unit decision above is only worth anything if the reaper
// actually threads binding liveness into it.
test('AC1+AC3 end to end: bound provisional lead survives the sweep and reclaims its own lock', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-lead-bound-provisional'
    service.upsertWorkspace({ id: wsId, title: 'Bound Provisional Lead', paths: ['/tmp/ws-lead-bound-provisional'] })

    const sessA = 'sess-bound-a'
    // @ts-ignore reaching into the sqlite handle the same way the sibling regression test does
    service['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)")
      .run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: sessA,
      claimLeadIfMissing: true
    })

    // Materialize the pane binding directly: registration resolves pane coordinates from a live
    // tmux server, which no test has. tmux_session_name is left null on purpose so the phantom
    // reconciliation treats the pane as unobservable rather than proven dead.
    const bindingNow = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'live', ?, ?)
    `).run('tb-bound-a', wsId, lead.id, sessA, bindingNow, bindingNow)

    const wsBefore = service['getWorkspaceById'](wsId)
    assert.equal(wsBefore?.leadState, 'provisional', 'register elects a provisional lead')
    assert.equal(wsBefore?.leadAgentId, lead.id)

    // The pane is alive and bound; only the heartbeat went quiet, which is what a lead waiting on
    // its agents looks like.
    const staleTime = new Date(Date.now() - 40 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(staleTime, sessA)
    db.raw().prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(lead.id)

    // The whole fix keys on this row, so assert the precondition rather than trusting it: the
    // sweep reads liveness as agent_id AND session_id matching, not agent_id alone.
    const binding = db.raw()
      .prepare('SELECT agent_id, session_id, status FROM terminal_bindings WHERE agent_id = ?')
      .get(lead.id) as { agent_id: string; session_id: string | null; status: string } | undefined
    assert.ok(binding, 'registration must have materialized a terminal binding for the pane')
    assert.equal(binding?.status, 'live')
    assert.equal(binding?.session_id, sessA, 'binding must be pinned to the agent session the sweep joins on')

    await service.expireAllStaleAgents()

    const wsAfter = service['getWorkspaceById'](wsId)
    assert.equal(wsAfter?.leadState, 'stale_locked', 'a live pane must keep the lock recoverable, not lose it')
    assert.equal(wsAfter?.leadAgentId, lead.id, 'the lock stays on the same identity chain')

    // AC3: the lock stays on this identity chain and is reclaimable. A bare heartbeat must NOT be
    // enough — the TTL expiry stamps a non-reactivatable exit reason on purpose, so that the agent
    // row and the session cannot disagree about whether the identity is alive.
    await service.touchLivenessAsync(sessA)
    const wsHeartbeat = service['getWorkspaceById'](wsId)
    assert.equal(wsHeartbeat?.leadState, 'stale_locked', 'a heartbeat alone must not revive a TTL-expired identity')
    assert.equal(wsHeartbeat?.leadAgentId, lead.id, 'but the lock is still held by the same identity')

    // The documented way back, and the one that actually worked in the incident.
    const relead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: sessA,
      metadata: { warmStartFrom: lead.id }
    })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: relead.id, actorAgentId: 'operator' })
    const wsRecovered = service['getWorkspaceById'](wsId)
    assert.equal(wsRecovered?.leadState, 'locked', 'the resuming lead re-acquires its own lock')
    assert.equal(wsRecovered?.leadAgentId, relead.id)
    assert.equal(relead.id, lead.id, 'recovery must not mint a second live agent id')
  } finally {
    await db.close()
  }
})

test('AC2: a lead-lock release is announced instead of vanishing silently', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-lead-announce'
    service.upsertWorkspace({ id: wsId, title: 'Lead Announce', paths: ['/tmp/ws-lead-announce'] })
    const sessA = 'sess-announce'
    // @ts-ignore
    service['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)")
      .run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: sessA,
      claimLeadIfMissing: true
    })
    assert.equal(service['getWorkspaceById'](wsId)?.leadAgentId, lead.id)

    // No binding at all: this lead is genuinely unreachable, so the lock is released outright.
    const staleTime = new Date(Date.now() - 40 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(staleTime, sessA)
    await service.expireAllStaleAgents()

    assert.equal(service['getWorkspaceById'](wsId)?.leadState, 'missing')

    // The incident's core complaint: nothing on the lead channel. The post is fire-and-forget, so
    // allow the microtask queue to drain before reading it back.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const posts = db.raw()
      .prepare('SELECT content FROM messages WHERE session_id = ? ORDER BY timestamp DESC')
      .all(`workspace/${wsId}/lead`) as Array<{ content: string }>
    const release = posts.find((row) => /Lead lock released/.test(row.content))
    assert.ok(release, 'a leaderless workspace must announce it on the lead channel')
    assert.match(release!.content, /workspace_claim_lead/)
  } finally {
    await db.close()
  }
})
