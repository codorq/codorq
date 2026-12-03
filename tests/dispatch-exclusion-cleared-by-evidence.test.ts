import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

/**
 * Task 6b9e60ac. An agent that trips no_work_evidence_after_assignment and then
 * completes a whole implementation cycle -- claim, evidence, ready_for_review --
 * must be dispatchable again. The guard exists to stop handing work to an agent
 * that took an assignment and did nothing; a finished, evidenced handoff is the
 * direct refutation of that, so it has to clear the exclusion.
 *
 * The reported failure needed one more step to show itself: the handoff cleared
 * the exclusion, and then the REVIEWER picking the task up brought it straight
 * back, because the guard read the implementer's evidence out of
 * `execution.lastTransition` / `execution.lastActivity*`, which the next actor
 * to touch the task overwrites.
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

function reviveAgent(db: any, agentId: string, sessionId: string) {
  const now = new Date().toISOString()
  db.raw().prepare(`UPDATE agent_instances SET status = 'active', exit_reason = NULL, updated_at = ?, session_id = ? WHERE id = ?`)
    .run(now, sessionId, agentId)
  db.raw().prepare(`UPDATE sessions SET agent_id = ?, status = 'active', updated_at = ? WHERE id = ?`)
    .run(agentId, now, sessionId)
}

/** Trip the guard exactly as the live incident did: claim a task, expire, revive. */
async function trippedAgent(db: any, service: MemoryService, wsId: string) {
  service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'antigravity',
    roles: ['dev'],
    sessionId: `${wsId}-session`,
    metadata: { nonTerminal: true }
  })
  const tripped = service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Claimed and abandoned to trip the guard',
    status: 'ready',
    metadata: {
      workspaceId: wsId,
      requiredRoles: ['dev'],
      assignedAgentId: agent.id,
      acceptanceCriteria: ['a'],
      testPlan: ['b']
    }
  })
  service.updateTask({ id: tripped.id, status: 'in_progress', actorAgentId: agent.id, actorAgent: 'antigravity' })
  backdateAgent(db, agent.id, `${wsId}-session`, 60_000)
  await service.expireAllStaleAgents()
  reviveAgent(db, agent.id, `${wsId}-session`)
  return agent
}

test('a completed evidenced handoff clears no_work_evidence_after_assignment', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-evidence-clears'
    const agent = await trippedAgent(db, service, wsId)

    const before = await service.workspaceMyWork(wsId, agent.id)
    assert.equal(before.ok, true)
    if (before.ok) {
      assert.equal(
        before.dispatchability?.reason,
        'no_work_evidence_after_assignment',
        'precondition: the guard is tripped'
      )
    }

    // A full implementation cycle on a fresh task: claim, work evidence, handoff.
    const real = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Real work the agent actually finished',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: real.id, status: 'in_progress', actorAgentId: agent.id, actorAgent: 'antigravity' })
    service.updateTask({
      id: real.id,
      status: 'ready_for_review',
      actorAgentId: agent.id,
      actorAgent: 'antigravity',
      metadata: {
        evidence: {
          branch: 'fix/real-work',
          commit: 'abc1234',
          checksRun: ['typecheck clean']
        }
      }
    })

    const after = await service.workspaceMyWork(wsId, agent.id)
    assert.equal(after.ok, true)
    if (after.ok) {
      assert.notEqual(
        after.dispatchability?.reason,
        'no_work_evidence_after_assignment',
        'a finished, evidenced handoff refutes "took an assignment and did nothing"'
      )
      assert.notEqual(after.dispatchability?.excluded, true, 'the agent is dispatchable again')
    }
  } finally {
    await db.close()
  }
})

test('a reviewer claiming the handoff does not erase the implementer\'s work evidence', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-evidence-survives-reviewer'
    const agent = await trippedAgent(db, service, wsId)
    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer'],
      sessionId: `${wsId}-reviewer`,
      metadata: { nonTerminal: true }
    })

    const real = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Real work the agent actually finished',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: real.id, status: 'in_progress', actorAgentId: agent.id, actorAgent: 'antigravity' })
    service.updateTask({ id: real.id, status: 'ready_for_review', actorAgentId: agent.id, actorAgent: 'antigravity' })

    const afterHandoff = await service.workspaceMyWork(wsId, agent.id)
    assert.equal(afterHandoff.ok, true)
    if (afterHandoff.ok) {
      assert.notEqual(afterHandoff.dispatchability?.excluded, true, 'the handoff clears the exclusion')
    }

    // The ordinary next step in the workflow, by a different agent.
    service.updateTask({ id: real.id, status: 'review_in_progress', actorAgentId: reviewer.id, actorAgent: 'codex' })

    const afterReview = await service.workspaceMyWork(wsId, agent.id)
    assert.equal(afterReview.ok, true)
    if (afterReview.ok) {
      assert.notEqual(
        afterReview.dispatchability?.reason,
        'no_work_evidence_after_assignment',
        'the reviewer taking the task must not un-evidence the implementer'
      )
      assert.notEqual(afterReview.dispatchability?.excluded, true, 'the implementer stays dispatchable')
    }
  } finally {
    await db.close()
  }
})
