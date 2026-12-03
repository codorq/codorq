// Fix coverage for task d219b207 (research 48c3fd18): task-linked activity must count as
// agent liveness. Actor-attributed durable writes (task updates, task_activity_ping,
// review findings, QA results) refresh the actor's session and agent rows, so a worker
// that communicates only through task writes stays in the roster, stays visible to the
// lead via workspace bootstrap, and is not expired by the liveness reaper — while a
// genuinely dead agent is still dropped and reaped.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

const SHORT_TTL = 5_000

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: '/tmp/codorq-test',
    agentHeartbeatTtlMs: SHORT_TTL
  } as any)
  return { db, service }
}

async function seedWorkerWithTask(service: MemoryService, workspaceId: string, sessionId: string) {
  service.upsertWorkspace({ id: workspaceId, title: 'Roster visibility', paths: [`/tmp/${workspaceId}`] })
  service.upsertSession({ id: sessionId, agent: 'claude' })

  const agent = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId
  })

  const list = await service.upsertTaskListAsync({ id: `work::workspace-${workspaceId}`, title: 'Work', namespace: 'work' })
  const task = await service.createTaskAsync({
    listId: list.id,
    title: 'Worker does real work',
    status: 'ready',
    metadata: {
      namespace: 'work',
      workspaceId,
      requiredRoles: ['dev'],
      assignedAgentId: agent.id,
      acceptanceCriteria: ['worker records a task transition'],
      testPlan: ['run this focused test']
    }
  })
  await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: agent.id })

  return { agent, task }
}

// Simulates a worker that stopped heartbeating its session (the reported failure mode:
// no session_heartbeat calls, work happens purely through task writes).
function ageSessionAndAgent(db: any, sessionId: string, agentId: string) {
  const stale = new Date(Date.now() - 60_000).toISOString()
  db.raw().prepare('UPDATE sessions SET pid = NULL, updated_at = ? WHERE id = ?').run(stale, sessionId)
  db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, agentId)
}

function readSessionUpdatedAt(db: any, sessionId: string): string {
  const row = db.raw().prepare('SELECT updated_at as updatedAt FROM sessions WHERE id = ?').get(sessionId) as { updatedAt: string }
  return row.updatedAt
}

test('a task write from a stale-session worker restores its roster visibility', async () => {
  const { db, service } = await newService()
  try {
    const { agent, task } = await seedWorkerWithTask(service, 'ws-roster-drop', 'sess-roster-drop')

    ageSessionAndAgent(db, 'sess-roster-drop', agent.id)
    assert.equal(
      service.listActiveAgentInstances('ws-roster-drop').some((a) => a.id === agent.id),
      false,
      'precondition: with a stale session row and no further writes the roster drops the worker'
    )

    await service.updateTaskAsync({
      id: task.id,
      metadata: { progressNote: 'still working' },
      actorAgentId: agent.id
    })

    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(row.status, 'active')
    assert.ok(
      service.listActiveAgentInstances('ws-roster-drop').some((a) => a.id === agent.id),
      'fixed behavior: the task write is liveness evidence, so the roster keeps the working agent'
    )
  } finally {
    await db.close()
  }
})

test('workspace bootstrap shows the worker again after a task_activity_ping', async () => {
  const { db, service } = await newService()
  try {
    const { agent, task } = await seedWorkerWithTask(service, 'ws-roster-bootstrap', 'sess-roster-bootstrap')
    ageSessionAndAgent(db, 'sess-roster-bootstrap', agent.id)

    const ping = service.recordTaskActivityHeartbeat({
      workspaceId: 'ws-roster-bootstrap',
      taskId: task.id,
      actorAgentId: agent.id,
      phase: 'implementing'
    })
    assert.equal(ping.ok, true)

    const bootstrap = await service.workspaceBootstrap('ws-roster-bootstrap')
    const agents = (bootstrap?.agents || []) as Array<{ id: string }>
    assert.ok(
      agents.some((a) => a.id === agent.id),
      'fixed behavior: the heartbeat refreshes session freshness, so the lead view keeps the working agent'
    )
  } finally {
    await db.close()
  }
})

test('the reaper does not expire a worker whose task-linked activity is fresh', async () => {
  const { db, service } = await newService()
  try {
    const { agent, task } = await seedWorkerWithTask(service, 'ws-roster-reaper', 'sess-roster-reaper')
    ageSessionAndAgent(db, 'sess-roster-reaper', agent.id)

    await service.updateTaskAsync({
      id: task.id,
      metadata: { progressNote: 'about to hand off' },
      actorAgentId: agent.id
    })
    await service.expireAllStaleAgents()

    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(
      row.status,
      'active',
      'fixed behavior: fresh task-linked activity protects the agent from the session-staleness reaper'
    )
  } finally {
    await db.close()
  }
})

test('every actor-attributed durable write refreshes the actor session row', async () => {
  const { db, service } = await newService()
  try {
    const { agent, task } = await seedWorkerWithTask(service, 'ws-touch-writes', 'sess-touch-writes')
    // qa_result_add applies the QA stage guards, so a distinct QA agent probes its own session row.
    service.upsertSession({ id: 'sess-touch-qa', agent: 'claude' })
    const qa = await service.registerAgentInstance({ workspaceId: 'ws-touch-writes', family: 'claude', roles: ['qa'], sessionId: 'sess-touch-qa' })

    const writes: Array<[string, () => Promise<unknown> | unknown, string?]> = [
      ['task_update', () => service.updateTaskAsync({ id: task.id, metadata: { progressNote: 'n' }, actorAgentId: agent.id })],
      ['task_activity_ping', () => service.recordTaskActivityHeartbeat({ workspaceId: 'ws-touch-writes', taskId: task.id, actorAgentId: agent.id })],
      ['review_finding_create', () => service.createReviewFinding({
        workspaceId: 'ws-touch-writes', taskId: task.id, authorAgentId: agent.id,
        severity: 'low', category: 'risk', title: 'touch probe', detail: 'liveness touch probe'
      })],
      ['qa_result_add', () => service.addQaResult({
        workspaceId: 'ws-touch-writes', taskId: task.id, agentId: qa.id,
        outcome: 'pass', executedChecks: ['touch probe']
      }), 'sess-touch-qa']
    ]

    for (const [name, write, sessionId = 'sess-touch-writes'] of writes) {
      const backdated = new Date(Date.now() - 60_000).toISOString()
      db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(backdated, sessionId)
      await write()
      const after = readSessionUpdatedAt(db, sessionId)
      assert.ok(after > backdated, `${name} must refresh the actor session row (still ${after})`)
    }
  } finally {
    await db.close()
  }
})

test('a genuinely dead agent is still dropped from the roster and still reaped', async () => {
  const { db, service } = await newService()
  try {
    const { agent } = await seedWorkerWithTask(service, 'ws-roster-dead', 'sess-roster-dead')
    ageSessionAndAgent(db, 'sess-roster-dead', agent.id)

    assert.equal(
      service.listActiveAgentInstances('ws-roster-dead').some((a) => a.id === agent.id),
      false,
      'no fresh session, no pid, no live binding, no recent task activity: the roster drops the agent'
    )

    await service.expireAllStaleAgents()
    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE id = ?').get(agent.id) as { status: string }
    assert.equal(row.status, 'expired', 'the reaper still expires a genuinely dead agent')
  } finally {
    await db.close()
  }
})

// Fix coverage for task 64b414b3: going unbound must be an operator-visible failure, because the
// runtime cannot wake an unbound pane (missing_binding_no_candidate_panes) and nothing else says so.
test('consistency check surfaces a live agent whose terminal binding is no longer live', async () => {
  const { db, service } = await newService()
  try {
    const { agent } = await seedWorkerWithTask(service, 'ws-unbound-alert', 'sess-unbound-alert')
    const binding = await service.createTerminalBinding({
      workspaceId: 'ws-unbound-alert',
      agentId: agent.id,
      tmuxSessionName: 'tns-codorq-unbound',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 7
    })
    // 'replaced' is the durable loss: a pane taken over by another agent stays unbound until this
    // agent re-registers, whereas a 'stale' binding is revived by its own next heartbeat.
    const lost = db.raw()
      .prepare("UPDATE terminal_bindings SET status = 'replaced' WHERE id = ?")
      .run(binding.id)
    assert.equal(lost.changes, 1, 'precondition: the binding row lost the pane')

    const checks = await service.memoryConsistencyChecks('ws-unbound-alert')
    const unbound = checks.find(
      (check) => check.kind === 'agent_terminal_binding_missing' && check.detail.includes(agent.id)
    )
    assert.ok(unbound, 'the lost binding is surfaced instead of failing silently at wake time')
    assert.equal(unbound?.severity, 'high')
    assert.match(unbound?.detail || '', /tns-codorq-unbound\.1\.7/)
  } finally {
    await db.close()
  }
})

test('consistency check stays quiet for a live agent that still holds a live binding', async () => {
  const { db, service } = await newService()
  try {
    const { agent } = await seedWorkerWithTask(service, 'ws-bound-quiet', 'sess-bound-quiet')
    await service.createTerminalBinding({
      workspaceId: 'ws-bound-quiet',
      agentId: agent.id,
      tmuxSessionName: 'tns-codorq-bound',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 8
    })

    const checks = await service.memoryConsistencyChecks('ws-bound-quiet')
    assert.equal(
      checks.some((check) => check.kind === 'agent_terminal_binding_missing'),
      false
    )
  } finally {
    await db.close()
  }
})

test('consistency check surfaces an active agent with fresh activity that the roster drops', async () => {
  const { db, service } = await newService()
  try {
    const { agent } = await seedWorkerWithTask(service, 'ws-roster-alert', 'sess-roster-alert')

    // Detach the session entirely: fresh agent-level activity remains, but the roster
    // predicate has no session row, pid, or binding to admit the agent with.
    const stale = new Date(Date.now() - 60_000).toISOString()
    db.raw().prepare('UPDATE sessions SET pid = NULL, status = ?, updated_at = ? WHERE id = ?').run('detached', stale, 'sess-roster-alert')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), agent.id)

    assert.equal(
      service.listActiveAgentInstances('ws-roster-alert').some((a) => a.id === agent.id),
      false,
      'precondition: the roster predicate drops the agent'
    )

    const checks = await service.memoryConsistencyChecks('ws-roster-alert')
    const mismatch = checks.find(
      (check) => check.kind === 'agent_roster_visibility_mismatch' && check.detail.includes(agent.id)
    )
    assert.ok(mismatch, 'the mismatch is surfaced instead of failing silently')
    assert.equal(mismatch?.severity, 'high')
  } finally {
    await db.close()
  }
})
