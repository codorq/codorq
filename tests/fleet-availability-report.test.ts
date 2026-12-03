import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { compactWorkspaceMyWorkForMcp } from '../src/mcp/payload-compaction.js'

/**
 * Fleet availability regression coverage for finding a50d34d3 / task 857d99a3:
 *
 * 1. A pin recovered off an idle-expired agent that never claimed the task must not
 *    blacklist the agent via no_work_evidence_after_assignment -- that closed loop had
 *    no exit (the lead's documented manual-pin escape was itself re-poisoning it).
 * 2. A repeat recovery of the same task from the same agent must not refresh the
 *    guard's ghost window (the restore-on-reclaim path re-pins recovered tasks, so an
 *    idle agent cycling expiry/reclaim would otherwise never age out).
 * 3. workspace_idle_report must be total: busy agents are listed with their task, and
 *    a recently expired agent stays visible as a diagnostic instead of vanishing from
 *    every roster surface at once.
 * 4. workspace_my_work must tell a guard-blocked agent that it is excluded from
 *    dispatch instead of showing an empty queue indistinguishable from idleness.
 */

const SHORT_TTL = 5_000

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    agentHeartbeatTtlMs: SHORT_TTL
  } as any)
  return { db, service }
}

function backdateAgent(db: any, agentId: string, sessionId: string, ms: number) {
  const stale = new Date(Date.now() - ms).toISOString()
  db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, agentId)
  db.raw().prepare('UPDATE sessions SET pid = NULL, updated_at = ? WHERE id = ?').run(stale, sessionId)
}

/**
 * Bring an expired row back exactly as a successful identity reclaim leaves it:
 * same agent id, active status, fresh heartbeat, its session re-attached. Register
 * reclaim itself is covered by the identity suites; these tests only need the
 * resulting roster state, so the fixture produces it directly in the temp DB.
 */
function reviveAgent(db: any, agentId: string, sessionId: string) {
  const now = new Date().toISOString()
  db.raw().prepare(`UPDATE agent_instances SET status = 'active', exit_reason = NULL, updated_at = ?, session_id = ? WHERE id = ?`)
    .run(now, sessionId, agentId)
  db.raw().prepare(`UPDATE sessions SET agent_id = ?, status = 'active', updated_at = ? WHERE id = ?`)
    .run(agentId, now, sessionId)
}

test('recovering a never-claimed pin stamps unassigned_to_ready and does not blacklist the agent', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-fleet-pin'
    service.upsertWorkspace({ id: wsId, title: 'Fleet Pin', paths: ['/tmp/ws-fleet-pin'] })
    const zeta = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev', 'qa'],
      sessionId: 'zeta-live',
      metadata: { nonTerminal: true }
    })

    const pinned = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead-pinned QA item zeta never claimed',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['qa'],
        assignedAgentId: zeta.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    backdateAgent(db, zeta.id, 'zeta-live', 60_000)
    await service.expireAllStaleAgents()

    const afterRecovery = await service.getTaskByIdAsync(pinned.id)
    assert.equal(afterRecovery?.metadata?.assignedAgentId, undefined, 'recovery must clear the pin')
    assert.equal(afterRecovery?.metadata?.assignmentRecoveredFrom, zeta.id)
    assert.equal(
      afterRecovery?.metadata?.assignmentRecoveryMode,
      'unassigned_to_ready',
      'recovery of a non-active status must record that the pin was never claimed'
    )

    reviveAgent(db, zeta.id, 'zeta-live')

    const { diagnostics } = await service.getDispatchableAgentsAsync(wsId)
    const guardDiag = diagnostics.find(
      (entry) => entry.agentId === zeta.id && entry.reason === 'no_work_evidence_after_assignment'
    )
    assert.equal(
      guardDiag,
      undefined,
      'an agent whose only recovery was a never-claimed pin must not be guard-blocked'
    )
  } finally {
    await db.close()
  }
})

test('recovering claimed in_progress work without evidence still blacklists the agent (guard fence)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-fleet-claimed'
    service.upsertWorkspace({ id: wsId, title: 'Fleet Claimed', paths: ['/tmp/ws-fleet-claimed'] })
    const zeta = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'zeta-claimed-live',
      metadata: { nonTerminal: true }
    })

    const claimed = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Claimed and abandoned without any work evidence',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: zeta.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: claimed.id, status: 'in_progress', actorAgentId: zeta.id, actorAgent: 'antigravity' })

    backdateAgent(db, zeta.id, 'zeta-claimed-live', 60_000)
    await service.expireAllStaleAgents()

    reviveAgent(db, zeta.id, 'zeta-claimed-live')

    const { diagnostics } = await service.getDispatchableAgentsAsync(wsId)
    const guardDiag = diagnostics.find(
      (entry) => entry.agentId === zeta.id && entry.reason === 'no_work_evidence_after_assignment'
    )
    assert.ok(
      guardDiag,
      'abandoning claimed active work without evidence must still trip the guard'
    )
  } finally {
    await db.close()
  }
})

test('a repeat recovery of the same task from the same agent preserves the original assignmentRecoveredAt', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-fleet-ratchet'
    service.upsertWorkspace({ id: wsId, title: 'Fleet Ratchet', paths: ['/tmp/ws-fleet-ratchet'] })
    const zeta = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'zeta-ratchet-live',
      metadata: { nonTerminal: true }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Task cycling through expiry and reclaim',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: zeta.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: zeta.id, actorAgent: 'antigravity' })

    backdateAgent(db, zeta.id, 'zeta-ratchet-live', 60_000)
    await service.expireAllStaleAgents()
    const firstRecoveredAt = (await service.getTaskByIdAsync(task.id))?.metadata?.assignmentRecoveredAt
    assert.ok(typeof firstRecoveredAt === 'string' && firstRecoveredAt.length > 0)

    // The agent comes back and the pin returns to it -- the same shape whether the
    // restore-on-reclaim path re-pins it or a lead does so by hand, as on the live board.
    reviveAgent(db, zeta.id, 'zeta-ratchet-live')
    service.updateTask({ id: task.id, metadata: { assignedAgentId: zeta.id } })
    const restored = await service.getTaskByIdAsync(task.id)
    assert.equal(restored?.metadata?.assignedAgentId, zeta.id, 'the pin must be restorable to the returning agent')

    // ...and the next idle expiry recovers it again: the window must not restart.
    backdateAgent(db, zeta.id, 'zeta-ratchet-live', 60_000)
    await service.expireAllStaleAgents()
    const secondRecoveredAt = (await service.getTaskByIdAsync(task.id))?.metadata?.assignmentRecoveredAt
    assert.equal(
      secondRecoveredAt,
      firstRecoveredAt,
      'a repeat recovery from the same agent must not refresh the guard ghost window'
    )
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport is total: busy agents are listed with their task and expired agents stay diagnosed', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-fleet-total'
    service.upsertWorkspace({ id: wsId, title: 'Fleet Total', paths: ['/tmp/ws-fleet-total'] })
    const idle = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'idle-live', metadata: { nonTerminal: true }
    })
    const busy = await service.registerAgentInstance({
      workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'busy-live', metadata: { nonTerminal: true }
    })
    const doomed = await service.registerAgentInstance({
      workspaceId: wsId, family: 'antigravity', roles: ['qa'], sessionId: 'doomed-live', metadata: { nonTerminal: true }
    })

    const busyTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Work the busy agent is holding',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: busy.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: busyTask.id, status: 'in_progress', actorAgentId: busy.id, actorAgent: 'codex' })

    backdateAgent(db, doomed.id, 'doomed-live', 60_000)
    await service.expireAllStaleAgents()

    const report = await service.workspaceIdleReport(wsId)

    assert.ok(report.idleAgents.some((agent) => agent.id === idle.id), 'fresh unoccupied agent is idle')
    assert.ok(!report.idleAgents.some((agent) => agent.id === busy.id), 'busy agent is not idle')

    const busyRow = (report.busyAgents || []).find((agent) => agent.id === busy.id)
    assert.ok(busyRow, 'busy agent must be listed in busyAgents')
    assert.equal(busyRow?.currentTaskId, busyTask.id)
    assert.equal(busyRow?.currentTaskTitle, busyTask.title)

    const expiredDiag = (report.nonDispatchableDiagnostics || []).find((entry) => entry.agentId === doomed.id)
    assert.ok(expiredDiag, 'a recently expired agent must stay visible as a diagnostic')
    assert.equal(expiredDiag?.reason, 'expired')

    const reportedIds = new Set<string>([
      ...report.idleAgents.map((agent) => agent.id),
      ...(report.busyAgents || []).map((agent) => agent.id),
      ...(report.nonDispatchableDiagnostics || []).map((entry) => entry.agentId)
    ])
    for (const agentId of [idle.id, busy.id, doomed.id]) {
      assert.ok(reportedIds.has(agentId), `agent ${agentId} must appear somewhere in the report`)
    }
  } finally {
    await db.close()
  }
})

test('workspace_my_work surfaces the dispatch exclusion to a guard-blocked agent', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-fleet-legible'
    service.upsertWorkspace({ id: wsId, title: 'Fleet Legible', paths: ['/tmp/ws-fleet-legible'] })
    const zeta = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'legible-live',
      metadata: { nonTerminal: true }
    })

    const tripped = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Claimed and abandoned to trip the guard',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: zeta.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: tripped.id, status: 'in_progress', actorAgentId: zeta.id, actorAgent: 'antigravity' })

    backdateAgent(db, zeta.id, 'legible-live', 60_000)
    await service.expireAllStaleAgents()

    reviveAgent(db, zeta.id, 'legible-live')

    const response = await service.workspaceMyWork(wsId, zeta.id)
    assert.equal(response.ok, true, 'a guard-blocked agent still gets its work view')
    if (response.ok) {
      assert.equal(response.dispatchability?.excluded, true)
      assert.equal(response.dispatchability?.reason, 'no_work_evidence_after_assignment')

      // The exclusion must also survive the MCP compaction allowlist: the routine `c`
      // check-in reads the compacted payload, which is exactly where the live incident
      // looked like an empty queue.
      const compacted = compactWorkspaceMyWorkForMcp(response) as { dispatchability?: { reason?: string } }
      assert.equal(compacted.dispatchability?.reason, 'no_work_evidence_after_assignment')
    }
  } finally {
    await db.close()
  }
})
