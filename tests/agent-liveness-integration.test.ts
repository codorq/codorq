import test from 'node:test'
import assert from 'node:assert/strict'
import { computeAgentIsLive, computeAgentLivenessSignal } from '../src/core/agent-liveness.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { reserveLeadWake, beginLeadWakeDelivery, readLeadWakeSlot } from '../src/core/lead-wake-cadence.js'

const DEAD_PID = 4194303
const SHORT_TTL = 5_000

async function newService(agentHeartbeatTtlMs = SHORT_TTL, provider?: ReturnType<typeof providerProcessFixture>) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    agentHeartbeatTtlMs,
    ...(provider ? {
      processLister: provider.processLister,
      processStartTimeReader: provider.processStartTimeReader,
      tmuxRunner: (args: readonly string[]) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
    } : {})
  } as any)
  return { db, service }
}

test('(a) sessionPid alive → isLive=true, livenessSignal=pid', () => {
  const now = Date.now()
  const stale = new Date(now - 999_999).toISOString()
  assert.equal(computeAgentIsLive({ sessionPid: process.pid, sessionUpdatedAt: stale, agentUpdatedAt: stale, ttlMs: SHORT_TTL, now }), true)
  assert.equal(computeAgentLivenessSignal({ sessionPid: process.pid, sessionUpdatedAt: stale, agentUpdatedAt: stale, ttlMs: SHORT_TTL, now }), 'pid')
})

test('(b) sessionPid dead → isLive=false, livenessSignal=stale even with fresh heartbeat', () => {
  const now = Date.now()
  const fresh = new Date(now - 100).toISOString()
  assert.equal(computeAgentIsLive({ sessionPid: DEAD_PID, sessionUpdatedAt: fresh, agentUpdatedAt: fresh, ttlMs: SHORT_TTL, now }), false)
  assert.equal(computeAgentLivenessSignal({ sessionPid: DEAD_PID, sessionUpdatedAt: fresh, agentUpdatedAt: fresh, ttlMs: SHORT_TTL, now }), 'stale')
})

test('(c) sessionPid null + fresh heartbeat → isLive=true, livenessSignal=heartbeat', () => {
  const now = Date.now()
  const fresh = new Date(now - 100).toISOString()
  assert.equal(computeAgentIsLive({ sessionPid: null, sessionUpdatedAt: fresh, agentUpdatedAt: fresh, ttlMs: SHORT_TTL, now }), true)
  assert.equal(computeAgentLivenessSignal({ sessionPid: null, sessionUpdatedAt: fresh, agentUpdatedAt: fresh, ttlMs: SHORT_TTL, now }), 'heartbeat')
})

test('(d) sessionPid null + stale heartbeat → isLive=false, livenessSignal=stale', () => {
  const now = Date.now()
  const stale = new Date(now - 60_000).toISOString()
  assert.equal(computeAgentIsLive({ sessionPid: null, sessionUpdatedAt: stale, agentUpdatedAt: stale, ttlMs: SHORT_TTL, now }), false)
  assert.equal(computeAgentLivenessSignal({ sessionPid: null, sessionUpdatedAt: stale, agentUpdatedAt: stale, ttlMs: SHORT_TTL, now }), 'stale')
})

test('(e) reaper keeps agent with dead sessionPid when session heartbeat is fresh', async () => {
  const { db, service } = await newService()
  try {
    service.upsertWorkspace({ id: 'ws-ghost', title: 'Ghost', paths: ['/tmp/ws-ghost'] })
    service.upsertSession({ id: 'sess-ghost', agent: 'claude' })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-ghost',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-ghost'
    })

    // Set a dead PID but keep the session heartbeat fresh
    const freshNow = new Date().toISOString()
    db.raw().prepare('UPDATE sessions SET pid = ?, updated_at = ? WHERE id = ?')
      .run(DEAD_PID, freshNow, 'sess-ghost')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?')
      .run(freshNow, agent.id)

    const beforeReaper = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(beforeReaper.status, 'active', 'precondition: agent starts active before reaper')

    // A dead stored PID is not sufficient for expiry when a newer session heartbeat
    // proves the agent recently re-bound or touched liveness.
    await service.expireAllStaleAgents()

    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(row.status, 'active', 'reaper must not expire a dead-PID agent with a fresh heartbeat')
  } finally {
    await db.close()
  }
})

test('(f) reaper expires agent with dead sessionPid when heartbeat is stale', async () => {
  const { db, service } = await newService()
  try {
    service.upsertWorkspace({ id: 'ws-stale-ghost', title: 'Stale Ghost', paths: ['/tmp/ws-stale-ghost'] })
    service.upsertSession({ id: 'sess-stale-ghost', agent: 'claude' })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-stale-ghost',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-stale-ghost'
    })

    const stale = new Date(Date.now() - 60_000).toISOString()
    db.raw().prepare('UPDATE sessions SET pid = ?, updated_at = ? WHERE id = ?')
      .run(DEAD_PID, stale, 'sess-stale-ghost')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?')
      .run(stale, agent.id)

    await service.expireAllStaleAgents()

    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(row.status, 'expired', 'reaper must expire a dead-PID agent once heartbeat evidence is stale')
  } finally {
    await db.close()
  }
})

test('livenessSignal field present on AgentInstanceRecord from listActiveAgentInstances', async () => {
  const { db, service } = await newService(30 * 60 * 1000)
  try {
    service.upsertWorkspace({ id: 'ws-signal', title: 'Signal', paths: ['/tmp/ws-signal'] })
    service.upsertSession({ id: 'sess-signal', agent: 'claude' })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-signal',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-signal'
    })

    // Set a live PID so we can assert livenessSignal='pid'
    db.raw().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(process.pid, 'sess-signal')

    const agents = service.listActiveAgentInstances('ws-signal')
    const record = agents.find(a => a.id === agent.id)
    assert.ok(record, 'agent must be in listing')
    assert.equal(record.livenessSignal, 'pid', 'livenessSignal must be pid for live-PID session')
  } finally {
    await db.close()
  }
})

test('stale heartbeat + live terminal binding → isLive=true, livenessSignal=stale_binding', () => {
  const now = Date.now()
  const stale = new Date(now - 60_000).toISOString()
  assert.equal(computeAgentIsLive({ sessionPid: null, sessionUpdatedAt: stale, agentUpdatedAt: stale, hasLiveTerminalBinding: true, ttlMs: SHORT_TTL, now }), true)
  assert.equal(computeAgentLivenessSignal({ sessionPid: null, sessionUpdatedAt: stale, agentUpdatedAt: stale, hasLiveTerminalBinding: true, ttlMs: SHORT_TTL, now }), 'stale_binding')
})

test('dead PID + live terminal binding → isLive=true, livenessSignal=stale_binding', () => {
  const now = Date.now()
  const fresh = new Date(now - 100).toISOString()
  assert.equal(computeAgentIsLive({ sessionPid: DEAD_PID, sessionUpdatedAt: fresh, agentUpdatedAt: fresh, hasLiveTerminalBinding: true, ttlMs: SHORT_TTL, now }), true)
  assert.equal(computeAgentLivenessSignal({ sessionPid: DEAD_PID, sessionUpdatedAt: fresh, agentUpdatedAt: fresh, hasLiveTerminalBinding: true, ttlMs: SHORT_TTL, now }), 'stale_binding')
})

// Reproduces the manual-resume rebind bug: after a restart, the agent's bound session
// row points at a stale/other identity, so workspace_my_work's preflight revive throws
// ("Session already bound to another agent") and the agent reports agent_not_live, while
// workspace_idle_report still sees it live through its live terminal binding. The fix
// brings the terminal-binding liveness signal into the my_work roster query so both agree.
async function setupResumeRebindBug(db: Awaited<ReturnType<typeof newService>>['db'], service: Awaited<ReturnType<typeof newService>>['service'], workspaceId: string) {
  service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  service.upsertSession({ id: 'sess-shared', agent: 'codex' })

  const agent = await service.registerAgentInstance({
    workspaceId,
    family: 'codex',
    roles: ['dev'],
    sessionId: 'sess-shared'
  })
  const otherAgent = await service.registerAgentInstance({
    workspaceId,
    family: 'codex',
    roles: ['dev']
  })

  const stale = new Date(Date.now() - 60_000).toISOString()
  // Stale, non-active runtime session bound to a different active agent: my_work's preflight
  // revive throws ("Session already bound to another agent"), so without the binding signal
  // the agent stays not live. Runtime fields must be populated or getRuntimeSessionById
  // returns null and the bound-to-another-agent guard is silently skipped.
  db.raw().prepare(
    `UPDATE sessions SET status = 'idle', pid = NULL, agent_id = ?, workspace_id = ?, host_id = 'test-host',
       started_at = ?, last_heartbeat_at = ?, updated_at = ?, metadata_json = '{"namespace":"work"}' WHERE id = ?`
  ).run(otherAgent.id, workspaceId, stale, stale, stale, 'sess-shared')
  db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, agent.id)
  return { agent, otherAgent }
}

test('workspace_my_work reports agent_not_live for a stale-rebound session with no live binding (control)', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-rebind-no-binding'
    const { agent } = await setupResumeRebindBug(db, service, workspaceId)

    const result = await service.workspaceMyWork(workspaceId, agent.id)
    assert.equal(result.ok, false, 'no binding and an unrecoverable session must surface as not live')
    assert.equal((result as { errorCode?: string }).errorCode, 'agent_not_live')
  } finally {
    await db.close()
  }
})

test('workspace_my_work blocks stale-rebound terminal binding without current channel-state', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-rebind-with-binding'
    const { agent } = await setupResumeRebindBug(db, service, workspaceId)

    await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      tmuxSessionName: `codorq-${workspaceId}`,
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const idleSource = service.listActiveAgentInstances(workspaceId).find((entry) => entry.id === agent.id)
    assert.equal(idleSource?.isLive, true, 'idle_report liveness source sees the bound agent as live')
    assert.equal(idleSource?.livenessSignal, 'stale_binding')

    const result = await service.workspaceMyWork(workspaceId, agent.id)
    assert.equal(result.ok, false, 'workspace_my_work must fail closed until current pane presence is restored')
    assert.equal((result as { errorCode?: string }).errorCode, 'agent_not_dispatchable')
    assert.equal(result.presenceRemediation?.reason, 'no_current_channel_state')
  } finally {
    await db.close()
  }
})

test('touchLivenessAsync reconciles a stale terminal-binding session id to the agent current session', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-binding-touch-reconcile'
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
    service.upsertSession({ id: 'sess-old', agent: 'codex' })
    service.upsertSession({ id: 'sess-new', agent: 'codex' })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'sess-new' })
    await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      tmuxSessionName: `codorq-${workspaceId}`,
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    // Post-restart stale binding: it still points at the old session while the agent rebound to sess-new.
    db.raw().prepare(`UPDATE terminal_bindings SET session_id = 'sess-old' WHERE agent_id = ?`).run(agent.id)
    const before = await service.getTerminalBinding(agent.id, workspaceId)
    assert.equal(before?.sessionId, 'sess-old', 'precondition: binding holds the stale old session id')

    await service.touchLivenessAsync('sess-new')

    const after = await service.getTerminalBinding(agent.id, workspaceId)
    assert.equal(after?.sessionId, 'sess-new', 'presence refresh must reconcile the binding session to the agent current session so channel-state and binding agree')
  } finally {
    await db.close()
  }
})

test('session_start reconciles a stale terminal-binding session id on rebind', async () => {
  const workspaceId = 'ws-binding-session-start-reconcile'
  const provider = providerProcessFixture([{ id: '%900001', session: `codorq-${workspaceId}`, window: 0, index: 1, family: 'codex' }])
  const { db, service } = await newService(SHORT_TTL, provider)
  try {
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
    service.upsertSession({ id: 'sess-old', agent: 'codex' })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'] })
    await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      tmuxSessionName: `codorq-${workspaceId}`,
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    db.raw().prepare(`UPDATE terminal_bindings SET session_id = 'sess-old' WHERE agent_id = ?`).run(agent.id)

    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'sess-new', primaryPaneId: '%900001' })

    const after = await service.getTerminalBinding(agent.id, workspaceId)
    assert.equal(after?.sessionId, 'sess-new', 'session_start must point the agent live binding at the newly bound session')
  } finally {
    await db.close()
  }
})

test('dispatcher fences tasks pinned to stale-heartbeat agents with live terminal bindings', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-stale-binding-fence'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: 'Stale Binding Fence', paths: ['/tmp/ws-stale-binding-fence'] })
    service.upsertSession({ id: 'sess-bound', agent: 'claude' })

    const boundAgent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-bound'
    })
    const otherAgent = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev']
    })

    const stale = new Date(Date.now() - 60_000).toISOString()
    db.raw().prepare('UPDATE sessions SET pid = NULL, updated_at = ? WHERE id = ?')
      .run(stale, 'sess-bound')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?')
      .run(stale, boundAgent.id)
    await service.createTerminalBinding({
      workspaceId,
      agentId: boundAgent.id,
      tmuxSessionName: 'tns-codorq-ws-stale-binding-fence',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const rosterEntry = service.listActiveAgentInstances(workspaceId).find((agent) => agent.id === boundAgent.id)
    assert.equal(rosterEntry?.isLive, true)
    assert.equal(rosterEntry?.livenessSignal, 'stale_binding')

    const pinnedTask = service.createTask({
      listId,
      title: 'Pinned to bound pane',
      status: 'ready',
      actorAgentId: boundAgent.id,
      metadata: {
        workspaceId,
        assignedAgentId: boundAgent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    const otherVisible = service.listActionableTasks(listId, ['dev'], otherAgent.id)
    assert.equal(
      otherVisible.some((task) => task.id === pinnedTask.id),
      false,
      'task pinned to a stale-binding live agent must not be role-pulled by another dev'
    )

    const boundVisible = service.listActionableTasks(listId, ['dev'], boundAgent.id)
    assert.equal(
      boundVisible.some((task) => task.id === pinnedTask.id),
      true,
      'directly assigned stale-binding agent must still see its own task'
    )
  } finally {
    await db.close()
  }
})


test('verified check-in refuses a vanished stale pane before consuming its pending wake', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    namespace: 'work', dataDir: testFixtureRoot(), agentHeartbeatTtlMs: SHORT_TTL,
    schedulerDisabled: true, tmuxRunner: args => ({ status: 0, stdout: args[0] === 'list-panes' ? '%other\ttns-other\t0\t1\tother\t/tmp/other\tcodex\n' : '', stderr: '' })
  })
  try {
    const workspaceId = 'ws-stale-pane-no-ack'
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: ['/tmp/ws-stale-pane-no-ack'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'stale-pane-session' })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'stale-pane-session', pid: process.pid })
    const binding = await service.createTerminalBinding({ workspaceId, agentId: agent.id, sessionId: 'stale-pane-session', tmuxSessionName: 'tns-vanished', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
    const stale = new Date(Date.now() - 3_600_000).toISOString()
    db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = ? WHERE id = ?').run('%vanished', binding.id)
    db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?').run(stale, stale, 'stale-pane-session')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, agent.id)
    const scope = { workspaceId, agentId: agent.id, sessionId: 'stale-pane-session' }
    const reservation = await reserveLeadWake(db.getAdapter(), { ...scope, now: Date.now(), cooldownMs: 120_000, attentionOnly: false, taskId: 'test-pending', reason: 'lead_event', fingerprint: 'pending' })
    assert.ok('token' in reservation)
    assert.equal(await beginLeadWakeDelivery(db.getAdapter(), scope, { token: reservation.token, now: Date.now() }), true)
    const result = await service.withMcpSession('test-verified-transport', undefined, scope.sessionId).workspaceMyWork(workspaceId, agent.id, 0, { callerVerified: true, observeCurrentModel: false })
    assert.equal(result.ok, false)
    assert.equal((result as { errorCode?: string }).errorCode, 'agent_not_dispatchable')
    assert.equal(result.presenceRemediation?.reason, 'stale_identity')
    const pending = await readLeadWakeSlot(db.getAdapter(), scope)
    assert.equal(pending?.state, 'pending', 'refused missing-pane check-in must not acknowledge its wake')
    assert.equal(pending?.token, reservation.token)
  } finally { await service.close(); await db.close() }
})
