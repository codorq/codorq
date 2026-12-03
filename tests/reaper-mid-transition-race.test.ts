import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot()
  } as any)
  return { db, service }
}

async function setupBoundAgent(service: MemoryService, workspaceId: string, sessionId: string) {
  service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  service.upsertSession({ id: sessionId, agent: 'claude' })
  const agent = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId
  })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId })
  return agent
}

test('mid-transition race: touchLivenessAsync between MCP calls keeps active agent from expiring even after long quiet gap', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupBoundAgent(service, 'ws-mid', 'sess-mid')

    // Simulate a 35-minute quiet gap (no MCP activity) between two task transitions
    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldDate, 'sess-mid')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(oldDate, agent.id)

    // The next MCP call (e.g., task_update to ready_for_review) refreshes liveness BEFORE
    // the reaper runs again. Server.ts wires this via sessionService.touchLivenessAsync()
    // on every tool call except agent_register.
    await service.touchLivenessAsync('sess-mid')

    await service.expireAllStaleAgents()

    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(row.status, 'active', 'reaper must NOT expire an agent that touched liveness on its next MCP call')
  } finally {
    await db.close()
  }
})

test('mid-transition race: fresh reviewer task_update is not reverted by stale dead pid recovery', async () => {
  const { db, service } = await createTestService()
  try {
    const wsId = 'ws-review-race'
    service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
    service.upsertSession({ id: 'sess-dev', agent: 'claude' })
    service.upsertSession({ id: 'sess-reviewer', agent: 'codex' })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-dev'
    })
    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer'],
      sessionId: 'sess-reviewer'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewer.id, sessionId: 'sess-reviewer' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review handoff should survive stale pid',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id, actorAgent: 'claude' })

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = ? WHERE id = ?').run(oldDate, -1, 'sess-reviewer')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(oldDate, reviewer.id)

    // The MCP layer does this before task_update. The stale PID is intentionally
    // left behind to reproduce the reaper race that used to demote review work.
    await service.touchLivenessAsync('sess-reviewer')
    const reviewing = service.updateTask({
      id: task.id,
      status: 'review_in_progress',
      actorAgentId: reviewer.id,
      actorAgent: 'codex'
    })
    assert.equal(reviewing.status, 'review_in_progress')

    await service.expireAllStaleAgents()

    const afterReaper = service['getTaskById'](task.id)
    assert.equal(afterReaper?.status, 'review_in_progress', 'fresh reviewer claim must not be assignment-recovered back to ready_for_review')
    assert.equal(afterReaper?.metadata?.assignedAgentId, reviewer.id)

    const readyForQa = service.updateTask({
      id: task.id,
      status: 'ready_for_qa',
      actorAgentId: reviewer.id,
      actorAgent: 'codex'
    })
    assert.equal(readyForQa.status, 'ready_for_qa')
  } finally {
    await db.close()
  }
})

test('mid-transition race control: without touchLivenessAsync, reaper expires the same agent (proves AC3 stale expiry still effective)', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupBoundAgent(service, 'ws-stale', 'sess-stale')

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldDate, 'sess-stale')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(oldDate, agent.id)

    // No touch — represents a genuinely abandoned agent.
    await service.expireAllStaleAgents()

    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(row.status, 'expired', 'reaper must still expire truly stale agents')
  } finally {
    await db.close()
  }
})

test('mid-transition race: repeated touches during a long working session keep the agent alive across multiple reaper ticks', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupBoundAgent(service, 'ws-loop', 'sess-loop')

    // Loop simulating several heartbeat-window-spanning gaps with a touch each time.
    for (let i = 0; i < 3; i++) {
      const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
      db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldDate, 'sess-loop')
      db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(oldDate, agent.id)
      await service.touchLivenessAsync('sess-loop')
      await service.expireAllStaleAgents()
    }

    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(row.status, 'active', 'agent must remain active across repeated touch/reaper cycles')
  } finally {
    await db.close()
  }
})

test('mid-transition race: once the sweep has expired an agent, touchLivenessAsync cannot resurrect it', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupBoundAgent(service, 'ws-revive', 'sess-revive')

    // Force the agent into expired state via reaper.
    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldDate, 'sess-revive')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(oldDate, agent.id)
    await service.expireAllStaleAgents()
    const expired = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(expired.status, 'expired')

    // This test used to assert the opposite: that the next MCP call's touchLiveness reactivated the
    // row without a re-register cycle. That resurrection is precisely what left an expired identity
    // sitting behind a live-looking session, so my_work answered `agent_not_active` and told the
    // pane to re-register while the rebind guard refused it as still live. The touch race the rest
    // of this suite covers is still won the same way — a touch BEFORE the sweep keeps the agent
    // active. What is closed is coming back AFTER the sweep has ruled; the way back is
    // agent_register, which re-establishes first-hand evidence and clears the exit reason.
    await service.touchLivenessAsync('sess-revive')
    const afterTouch = db.raw()
      .prepare('SELECT status FROM agent_instances WHERE id = ?')
      .get(agent.id) as { status: string }
    assert.equal(afterTouch.status, 'expired', 'a heartbeat is not evidence that the pane came back')

    const reclaimed = await service.registerAgentInstance({
      workspaceId: 'ws-revive',
      family: 'claude',
      roles: ['dev'],
      metadata: { warmStartFrom: agent.id }
    })
    assert.equal(reclaimed.id, agent.id, 're-registration must reclaim the same id')
    const revived = db.raw()
      .prepare('SELECT status, expires_at as expiresAt, exit_reason as exitReason FROM agent_instances WHERE id = ?')
      .get(agent.id) as { status: string; expiresAt: string | null; exitReason: string | null }
    assert.equal(revived.status, 'active')
    assert.equal(revived.expiresAt, null, 'expires_at must be cleared on reactivation')
    assert.equal(revived.exitReason, null, 'the exit reason must be cleared, or the row stays unrevivable forever')
  } finally {
    await db.close()
  }
})
