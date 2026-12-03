process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { HEARTBEAT_TTL_EXPIRED_EXIT_REASON } from '../src/core/agent-liveness.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Every pane lookup in this suite goes through an injected runner. The real tmux server belongs to
// the operator: resolving a pane against it would bind a test fixture to a live human pane.
function paneListRunner(panes: Array<{ paneId: string; sessionName: string; windowIndex: number; paneIndex: number }>): TmuxRunner {
  return (args) => {
    if (args[0] === 'list-panes') {
      return {
        status: 0,
        stdout: panes
          .map((p) => `${p.paneId}\t${p.sessionName}\t${p.windowIndex}\t${p.paneIndex}\tpane\t/tmp\tnode`)
          .join('\n'),
        stderr: ''
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

async function createTestService(tmuxRunner?: TmuxRunner, provider?: ReturnType<typeof providerProcessFixture>) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    processLister: provider?.processLister,
    processStartTimeReader: provider?.processStartTimeReader,
    tmuxRunner: tmuxRunner && provider ? (args: readonly string[]) => provider.merge(args, tmuxRunner(args)) : tmuxRunner
  } as any)
  return { db, service }
}

async function expireByHeartbeatGap(
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  service: MemoryService,
  sessionId: string
): Promise<void> {
  const stale = new Date(Date.now() - 35 * 60 * 1000).toISOString()
  db.raw().prepare('UPDATE sessions SET updated_at = ?, last_heartbeat_at = ? WHERE id = ?').run(stale, stale, sessionId)
  await service.expireAllStaleAgents()
}

test('TTL expiry stamps the heartbeat-gap reason and a late heartbeat cannot revive the corpse', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-ttl', title: 'WS', paths: ['/tmp/ws-ttl'] })
    service.upsertSession({ id: 'sess-ttl', agent: 'claude' })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-ttl',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-ttl'
    })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-ttl', agentId: agent.id, sessionId: 'sess-ttl' })

    await expireByHeartbeatGap(db, service, 'sess-ttl')

    const expired = db.raw()
      .prepare('SELECT status, exit_reason as exitReason FROM agent_instances WHERE id = ?')
      .get(agent.id) as { status: string; exitReason: string | null }
    assert.equal(expired.status, 'expired')
    assert.equal(expired.exitReason, HEARTBEAT_TTL_EXPIRED_EXIT_REASON)

    await service.touchLivenessAsync('sess-ttl')

    const afterTouch = db.raw()
      .prepare('SELECT status, exit_reason as exitReason FROM agent_instances WHERE id = ?')
      .get(agent.id) as { status: string; exitReason: string | null }
    assert.equal(afterTouch.status, 'expired', 'a late heartbeat must not reactivate a TTL-expired identity')
    assert.equal(afterTouch.exitReason, HEARTBEAT_TTL_EXPIRED_EXIT_REASON)

    const session = db.raw()
      .prepare('SELECT status FROM sessions WHERE id = ?')
      .get('sess-ttl') as { status: string }
    assert.notEqual(session.status, 'active', 'the session must not come back either, or the two halves disagree again')
  } finally {
    await db.close()
  }
})

test('a real TTL expiry keeps the operator callsign reserved and returns it to the reclaiming session', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-label', title: 'WS', paths: ['/tmp/ws-label'] })
    service.upsertSession({ id: 'sess-label-1', agent: 'claude' })
    const original = await service.registerAgentInstance({
      workspaceId: 'ws-label',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-label-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-label', agentId: original.id, sessionId: 'sess-label-1' })

    await expireByHeartbeatGap(db, service, 'sess-label-1')

    const stranger = await service.registerAgentInstance({
      workspaceId: 'ws-label',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-label-stranger'
    })
    assert.notEqual(stranger.id, original.id)
    assert.notEqual(
      stranger.operatorLabel,
      original.operatorLabel,
      'a heartbeat gap retires the identity but not the slot: the callsign stays with the ghost'
    )

    const reclaimed = await service.registerAgentInstance({
      workspaceId: 'ws-label',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-label-2',
      metadata: { warmStartFrom: original.id }
    })
    assert.equal(reclaimed.id, original.id, 'a TTL-expired identity must stay reclaimable by prior agent id')
    assert.equal(reclaimed.operatorLabel, original.operatorLabel)
  } finally {
    await db.close()
  }
})

// Named for what it actually verifies. It does NOT reach the agentStatus branch of the rebind
// guard: expireByHeartbeatGap backdates sessions.updated_at, and the reaper flips the session row
// off `active` in the same sweep, so even the pre-fix guard short-circuits on session status. The
// divergent state that branch exists for is constructed explicitly in the test below.
test('a TTL-expired identity can rebind from a fresh session', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-agree', title: 'WS', paths: ['/tmp/ws-agree'] })
    service.upsertSession({ id: 'sess-agree-1', agent: 'claude' })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-agree',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-agree-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-agree', agentId: agent.id, sessionId: 'sess-agree-1' })

    await expireByHeartbeatGap(db, service, 'sess-agree-1')

    // The deadlock shape: the identity reads expired, so my_work sends the pane to re-register …
    const expired = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(expired?.status, 'expired')
    assert.equal(expired?.isLive, false, 'an expired identity must never read as live')

    // … and the rebind must actually be accepted from the new session.
    const rebound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws-agree',
      agentId: agent.id,
      sessionId: 'sess-agree-2'
    })
    assert.equal(rebound.sessionId, 'sess-agree-2')
    assert.equal(rebound.agentId, agent.id)
  } finally {
    await db.close()
  }
})

// AC2 verbatim: the reported field state, where the agent row is expired while its session row is
// still `active` with a fresh heartbeat because a surviving heartbeat writer flipped it back. This
// is the state the identity check in the rebind guard is the second line of defence for, and it is
// constructed here directly rather than via a heartbeat writer, so the test stays valid whichever
// writer produces it — a legacy row expired before the reason was stamped, or the Postgres path.
// Judging the session alone reads this as live and refuses the re-registration that my_work just
// told the pane to perform, which is the deadlock.
test('an expired identity with a still-active fresh session is not refused as live', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-divergent', title: 'WS', paths: ['/tmp/ws-divergent'] })
    service.upsertSession({ id: 'sess-divergent-1', agent: 'claude' })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-divergent',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-divergent-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-divergent', agentId: agent.id, sessionId: 'sess-divergent-1' })

    await expireByHeartbeatGap(db, service, 'sess-divergent-1')

    // agent_id has to come back too, not just the status and heartbeat: the TTL sweep nulls
    // sessions.agent_id, and getRuntimeSessionById treats an agent-less row as no runtime session at
    // all, so the guard would short-circuit on a null existingBound and never reach the identity
    // check this test exists to pin. The divergent state is defined by what the guard can see.
    const revived = new Date().toISOString()
    db.raw()
      .prepare("UPDATE sessions SET status = 'active', agent_id = ?, updated_at = ?, last_heartbeat_at = ? WHERE id = ?")
      .run(agent.id, revived, revived, 'sess-divergent-1')

    const expired = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(expired?.status, 'expired', 'precondition: the identity is retired')
    assert.equal(expired?.isLive, false, 'precondition: my_work reads it as not live and sends the pane to re-register')
    const session = db.raw()
      .prepare('SELECT status FROM sessions WHERE id = ?')
      .get('sess-divergent-1') as { status: string }
    assert.equal(session.status, 'active', 'precondition: the session half still looks live')

    const rebound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws-divergent',
      agentId: agent.id,
      sessionId: 'sess-divergent-2'
    })
    assert.equal(rebound.sessionId, 'sess-divergent-2')
    assert.equal(rebound.agentId, agent.id)
  } finally {
    await db.close()
  }
})

test('a live agent reclaiming from its own pane is allowed when only a %N pane id is known', async () => {
  const runner = paneListRunner([{ paneId: namespacedPaneId(42), sessionName: 'tns-codorq', windowIndex: 1, paneIndex: 3 }])
  const provider = providerProcessFixture([{ id: namespacedPaneId(42), session: 'tns-codorq', window: 1, index: 3, family: 'claude' }])
  const { db, service } = await createTestService(runner, provider)
  try {
    service.upsertWorkspace({ id: 'ws-pane', title: 'WS', paths: ['/tmp/ws-pane'] })
    service.upsertSession({ id: 'sess-pane-1', agent: 'claude' })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-pane',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-pane-1',
      primaryPaneId: namespacedPaneId(42)
    })
    await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      sessionId: agent.sessionId || undefined,
      primaryPaneId: namespacedPaneId(42)
    })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-pane', agentId: agent.id, sessionId: 'sess-pane-1' })

    const binding = db.raw()
      .prepare(`
        SELECT tmux_session_name as tmuxSessionName, tmux_window_index as tmuxWindowIndex,
               tmux_pane_index as tmuxPaneIndex, status
        FROM terminal_bindings WHERE agent_id = ?
      `)
      .get(agent.id) as { tmuxSessionName: string; tmuxWindowIndex: number | null; tmuxPaneIndex: number; status: string }
    assert.equal(binding.status, 'live')
    assert.equal(binding.tmuxPaneIndex, 3, 'precondition: the %N pane id resolved to full coordinates at register time')

    // The session record carries no pane id, so the guard has nothing to compare `%42` against
    // except the binding coordinates. Before the fix this fell through to the rejection branch and
    // the agent could not reclaim its own live identity from its own pane.
    const rebound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws-pane',
      agentId: agent.id,
      sessionId: 'sess-pane-2',
      primaryPaneId: namespacedPaneId(42)
    })
    assert.equal(rebound.sessionId, 'sess-pane-2')
    assert.equal(rebound.agentId, agent.id)
  } finally {
    await db.close()
  }
})

test('a live agent is still refused when the reported pane belongs to a different pane', async () => {
  const runner = paneListRunner([
    { paneId: namespacedPaneId(42), sessionName: 'tns-codorq', windowIndex: 1, paneIndex: 3 },
    { paneId: namespacedPaneId(77), sessionName: 'tns-other', windowIndex: 0, paneIndex: 3 }
  ])
  const provider = providerProcessFixture([
    { id: namespacedPaneId(42), session: 'tns-codorq', window: 1, index: 3, family: 'claude' },
    { id: namespacedPaneId(77), session: 'tns-other', window: 0, index: 3, family: 'claude' }
  ])
  const { db, service } = await createTestService(runner, provider)
  try {
    service.upsertWorkspace({ id: 'ws-pane-x', title: 'WS', paths: ['/tmp/ws-pane-x'] })
    service.upsertSession({ id: 'sess-x-1', agent: 'claude' })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-pane-x',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-x-1',
      primaryPaneId: namespacedPaneId(42)
    })
    await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      sessionId: agent.sessionId || undefined,
      primaryPaneId: namespacedPaneId(42)
    })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-pane-x', agentId: agent.id, sessionId: 'sess-x-1' })

    // Same pane INDEX, different tmux session: matching on the index alone would hand out a
    // cross-session rebind.
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: 'ws-pane-x',
        agentId: agent.id,
        sessionId: 'sess-x-2',
        primaryPaneId: namespacedPaneId(77)
      }),
      /is already live on session sess-x-1/
    )
  } finally {
    await db.close()
  }
})
