import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

/**
 * Task 33939b43. A lead released a ready task that still carried `executionReady: false`. The
 * scheduler's lead-lane writer unpinned it from the assigned worker, which had never claimed it,
 * but recorded no `assignmentRecoveryMode`. no_work_evidence_after_assignment then read the
 * recovery as abandoned active work and refused that live worker. The writer now records the same
 * provenance as every other recovery, so an unclaimed unpin never blacklists, while a genuinely
 * abandoned active claim still does. Isolated per-test SQLite only.
 */

const SHORT_TTL = 5_000

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', dataDir: testFixtureRoot(), agentHeartbeatTtlMs: SHORT_TTL } as any)
  return { db, service }
}

async function worker(service: MemoryService, wsId: string) {
  service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  return service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'], sessionId: `${wsId}-session`, metadata: { nonTerminal: true } })
}

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 3000
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('a scheduler lead-lane unpin of an unclaimed ready task records non-active provenance and keeps the worker dispatchable', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-lane-unpin'
    const agent = await worker(service, wsId)
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Released while executionReady is still false',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, executionReady: false, acceptanceCriteria: ['a'], testPlan: ['b'] }
    })

    const unpinned = await until(() => {
      const current = service['getTaskById'](task.id)
      return current?.metadata?.assignmentRecoveredFrom ? current : undefined
    }, 'the scheduler lead-lane unpin')
    assert.equal(unpinned.status, 'ready')
    assert.equal(unpinned.metadata?.assignedAgentId, undefined)
    assert.equal((unpinned.metadata?.dispatchDecision as Record<string, unknown>)?.reasonCode, 'lead_lane_decomposition_required')
    assert.equal(unpinned.metadata?.assignmentRecoveredFrom, agent.id)
    assert.equal(unpinned.metadata?.assignmentRecoveryMode, 'unassigned_to_ready')
    assert.equal(typeof unpinned.metadata?.assignmentRecoveredAt, 'string')

    const work = await service.workspaceMyWork(wsId, agent.id)
    assert.equal(work.ok, true)
    if (work.ok) {
      assert.notEqual(work.dispatchability?.reason, 'no_work_evidence_after_assignment', 'an unclaimed unpin is not failed work')
      assert.notEqual(work.dispatchability?.excluded, true)
    }
  } finally {
    await db.close()
  }
})

test('a genuinely abandoned active claim recovered by the scheduler still trips the guard', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-active-recovery-guarded'
    const agent = await worker(service, wsId)
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Claimed and then abandoned',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: agent.id, actorAgent: 'antigravity' })
    const stale = new Date(Date.now() - 60_000).toISOString()
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, agent.id)
    db.raw().prepare('UPDATE sessions SET pid = NULL, updated_at = ? WHERE id = ?').run(stale, `${wsId}-session`)
    await service.expireAllStaleAgents()
    const now = new Date().toISOString()
    db.raw().prepare(`UPDATE agent_instances SET status = 'active', exit_reason = NULL, updated_at = ?, session_id = ? WHERE id = ?`).run(now, `${wsId}-session`, agent.id)
    db.raw().prepare(`UPDATE sessions SET agent_id = ?, status = 'active', updated_at = ? WHERE id = ?`).run(agent.id, now, `${wsId}-session`)

    const recovered = service['getTaskById'](task.id)
    assert.equal(recovered?.metadata?.assignmentRecoveredFrom, agent.id)
    assert.equal(recovered?.metadata?.assignmentRecoveryMode, 'unassigned_to_stage_queue')
    const work = await service.workspaceMyWork(wsId, agent.id)
    assert.equal(work.ok, true)
    if (work.ok) assert.equal(work.dispatchability?.reason, 'no_work_evidence_after_assignment')
  } finally {
    await db.close()
  }
})
