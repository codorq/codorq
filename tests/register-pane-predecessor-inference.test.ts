import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { AgentInstanceRegisterInputSchema } from '../src/core/schemas.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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

// The register path can only infer a predecessor from a pane if the pane id survives input
// parsing. It did not: the MCP handler spreads primaryPaneId into the call, but the Zod schema
// stripped it, so the documented minimal call (`primaryPaneId` and nothing else) reached the
// reclaim with no pane coordinates at all.
test('AC1: the register schema keeps primaryPaneId instead of stripping it', () => {
  const parsed = AgentInstanceRegisterInputSchema.parse({
    workspaceId: 'codorq-runtime',
    family: 'claude',
    roles: ['dev'],
    primaryPaneId: '%900004'
  })
  assert.equal(parsed.primaryPaneId, '%900004', 'primaryPaneId must survive parsing or no inference is possible')
})

function service(db: Awaited<ReturnType<typeof createTestMemoryDb>>): MemoryService {
  const provider = providerProcessFixture()
  const svc = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  providers.set(svc, provider)
  return svc
}

// AC4's negative half, and the reason this cannot be a blanket "same pane means same agent" rule.
// A different family registering into the same pane coordinates must not adopt the predecessor.
test('AC4: pane inference never lets a different family adopt the predecessor identity', async () => {
  const db = await createTestMemoryDb()
  const svc = service(db)
  try {
    const wsId = 'ws-pane-inference'
    svc.upsertWorkspace({ id: wsId, title: 'Pane Inference', paths: ['/tmp/ws-pane-inference'] })

    const sessA = 'sess-pane-a'
    // @ts-ignore direct sqlite handle, same approach as the sibling regression tests
    svc['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)")
      .run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())

    const incumbent = await svc.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: sessA
    })

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, status,
        tmux_session_name, tmux_window_index, tmux_pane_index, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'live', 'tns-pane-inference', 0, 4, ?, ?)
    `).run('tb-pane-a', wsId, incumbent.id, sessA, now, now)

    // A codex agent claims the same pane coordinates explicitly. The pane query is scoped by
    // family, so it must not resolve the claude incumbent.
    providers.get(svc)?.declare({ id: '%900004', session: 'tns-pane-inference', window: 0, index: 4, family: 'codex' })
    await assert.rejects(svc.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-pane-stranger',
      tmuxSessionName: 'tns-pane-inference',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 4
    }), /already bound/, 'a different family must neither adopt nor duplicate the live pane owner')
  } finally {
    await db.close()
  }
})

// AC5: an explicit caller signal must still win, so nothing that works today regresses.
test('AC5: an explicit warmStartFrom still wins over pane inference', async () => {
  const db = await createTestMemoryDb()
  const svc = service(db)
  try {
    const wsId = 'ws-pane-explicit'
    svc.upsertWorkspace({ id: wsId, title: 'Pane Explicit', paths: ['/tmp/ws-pane-explicit'] })

    const sessA = 'sess-explicit-a'
    // @ts-ignore
    svc['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)")
      .run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())

    const first = await svc.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: sessA
    })

    const again = await svc.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: sessA,
      metadata: { warmStartFrom: first.id }
    })

    assert.equal(again.id, first.id, 'an explicitly named predecessor must be reclaimed')
  } finally {
    await db.close()
  }
})

// AC2, the core of the task: a same-pane successor that passes ONLY primaryPaneId — no
// warmStartFrom, no tmux coordinates, nothing the caller has to remember — reclaims the
// predecessor id and its roles. resolveTmuxPaneByIdAsync shells out to tmux, which no test has,
// so it is stubbed here; that is the only seam faked, and everything downstream of it (the pane
// query, choosePaneCoordinateReclaimId, the role carry-across) is the real code path.
test('AC2: a successor passing only primaryPaneId reclaims the predecessor id and roles', async () => {
  const db = await createTestMemoryDb()
  const svc = service(db)
  try {
    const wsId = 'ws-pane-minimal'
    svc.upsertWorkspace({ id: wsId, title: 'Pane Minimal', paths: ['/tmp/ws-pane-minimal'] })

    const sessA = 'sess-minimal-a'
    // @ts-ignore
    svc['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)")
      .run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())

    const predecessor = await svc.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'dev', 'reviewer'],
      sessionId: sessA
    })

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, status,
        tmux_session_name, tmux_window_index, tmux_pane_index, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'live', 'tns-pane-minimal', 0, 7, ?, ?)
    `).run('tb-minimal', wsId, predecessor.id, sessA, now, now)

    // The predecessor's session is gone: this is the /clear shape, a new session on the same pane.
    db.raw().prepare("UPDATE sessions SET status = 'detached', pid = NULL WHERE id = ?").run(sessA)

    ;(svc as unknown as { resolveTmuxPaneByIdAsync: (id: string) => Promise<unknown> })
      .resolveTmuxPaneByIdAsync = async (paneId: string) =>
        paneId === '%900007' ? { tmuxSessionName: 'tns-pane-minimal', tmuxWindowIndex: 0, tmuxPaneIndex: 7 } : null
    providers.get(svc)?.declare({ id: '%900007', session: 'tns-pane-minimal', window: 0, index: 7, family: 'claude' })

    const successor = await svc.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-minimal-successor',
      primaryPaneId: '%900007'
    })

    assert.equal(successor.id, predecessor.id, 'the same pane must resolve to the same identity, with no caller hint')
    // The role-loss case, inverted: the successor asked for ['dev'] only, and reviewer-routed
    // work would have silently stranded. resolveRegisterRoles unions the predecessor's non-lead
    // roles once the reclaim is reachable, which it now is.
    assert.ok(successor.roles.includes('reviewer'), 'predecessor non-lead roles must carry across the succession')
    assert.ok(successor.roles.includes('dev'))
    // 'lead' must NOT ride along on a reclaim (finding a090ca0e): it is an operator-assigned
    // responsibility, not a worker role. A session that genuinely still holds the lock gets it
    // back through restoreLeadRoles(isWorkspaceLead), which reflects the lock rather than
    // resurrecting a stale role string.
    assert.ok(!successor.roles.includes('lead'), 'lead must never be resurrected from a reclaimed role list')
  } finally {
    await db.close()
  }
})

// AC6: the succession must be legible on the record. Otherwise a successor reads its predecessor
// and itself as two agents colliding on one callsign, because nothing surfaced says otherwise.
test('AC6: an inferred succession names the predecessor on the agent record', async () => {
  const db = await createTestMemoryDb()
  const svc = service(db)
  try {
    const wsId = 'ws-pane-observable'
    svc.upsertWorkspace({ id: wsId, title: 'Pane Observable', paths: ['/tmp/ws-pane-observable'] })

    const sessA = 'sess-observable-a'
    // @ts-ignore
    svc['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)")
      .run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())

    const predecessor = await svc.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: sessA
    })

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, status,
        tmux_session_name, tmux_window_index, tmux_pane_index, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'live', 'tns-pane-observable', 0, 8, ?, ?)
    `).run('tb-observable', wsId, predecessor.id, sessA, now, now)
    db.raw().prepare("UPDATE sessions SET status = 'detached', pid = NULL WHERE id = ?").run(sessA)

    ;(svc as unknown as { resolveTmuxPaneByIdAsync: (id: string) => Promise<unknown> })
      .resolveTmuxPaneByIdAsync = async () =>
        ({ tmuxSessionName: 'tns-pane-observable', tmuxWindowIndex: 0, tmuxPaneIndex: 8 })
    providers.get(svc)?.declare({ id: '%900008', session: 'tns-pane-observable', window: 0, index: 8, family: 'claude' })

    const successor = await svc.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-observable-successor',
      primaryPaneId: '%900008'
    })

    const inference = successor.metadata?.predecessorInference as Record<string, unknown> | undefined
    assert.ok(inference, 'an inferred succession must be recorded on the agent metadata')
    assert.equal(inference?.predecessorAgentId, predecessor.id, 'the predecessor must be named')
    assert.equal(inference?.inferredFrom, 'live_terminal_binding_pane')
    assert.deepEqual(inference?.predecessorRoles, ['dev', 'reviewer'], 'the pre-succession role set must be readable')
  } finally {
    await db.close()
  }
})
