import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { insertWorkspaceRowForList } from './support/workspace-rows.js'
import { testFixturePath, testFixtureRoot } from './support/fixture-paths.js'
import { partialServiceOptions } from './support/service-options.js'
import { metadataView } from './support/task-metadata.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const eventsDir = testFixturePath('events')
  const logger = createMemoryEventLogger(eventsDir)
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('agent registration and manual unregister', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'antigravity' })
    
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    
    assert.equal(agent.family, 'antigravity')
    assert.equal(agent.status, 'active')
    
    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(active.length, 1)
    assert.equal(active[0].id, agent.id)
    
    const ok = service.unregisterAgentInstance(agent.id)
    assert.equal(ok, true)
    
    const activeAfter = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(activeAfter.length, 0)
  } finally {
    await db.close()
  }
})

test('agent unregister by session', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    
    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(active.length, 1)
    
    const count = service.unregisterAgentInstanceBySession('sess1')
    assert.equal(count, 1)
    
    const activeAfter = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(activeAfter.length, 0)
  } finally {
    await db.close()
  }
})

test('stale agent automatic expiry', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    // Create session
    service.upsertSession({ id: 'sess1', agent: 'antigravity' })

    // Register agent with session
    await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    
    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()

    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess1')

    await service.expireStaleAgents('ws1')
    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(active.length, 0)

    const row = db.raw().prepare('SELECT status FROM agent_instances WHERE session_id = ?').get('sess1') as { status: string }
    assert.equal(row.status, 'expired')
  } finally {
    await db.close()
  }
})

test('stale assignment recovery stamps system provenance on recovered task', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'antigravity' })
    service.upsertSession({ id: 'sess1', agent: 'claude' })
    service.upsertSession({ id: 'sess2', agent: 'claude' })

    const staleAgent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    const replacement = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess2'
    })

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO task_lists (id, title, agent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('work::workspace-ws1', 'WS1', 'claude', now, now)
    db.raw().prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, owner_agent, tags, created_at, updated_at, metadata_json, last_mcp_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'task1',
      'work::workspace-ws1',
      'Recovered task',
      'ready',
      2,
      1,
      'claude',
      '',
      now,
      now,
      JSON.stringify({
        workspaceId: 'ws1',
        assignedAgentId: staleAgent.id,
        requiredRoles: ['dev'],
        routing: {
          assignedAgentId: replacement.id
        },
        namespace: 'work'
      }),
      null
    )

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()

    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess1')

    await service.expireStaleAgents('ws1')

    const recovered = db.raw().prepare(`
      SELECT status, last_mcp_session_id as lastMcpSessionId, metadata_json as metadataJson
      FROM tasks
      WHERE id = ?
    `).get('task1') as { status: string; lastMcpSessionId: string | null; metadataJson: string | null }

    assert.equal(recovered.status, 'ready')
    assert.equal(recovered.lastMcpSessionId, 'system:assignment-recovery')

    const metadata = JSON.parse(recovered.metadataJson || '{}') as Record<string, unknown>
    assert.equal(metadata.assignedAgentId, replacement.id)
    assert.equal(metadata.assignmentRecoveredFrom, staleAgent.id)
    assert.equal(metadata.assignmentRecoveredTo, replacement.id)
    assert.ok(typeof metadata.assignmentRecoveredAt === 'string')
  } finally {
    await db.close()
  }
})

test('stale assignment recovery does not reassign worker task to same-family live lead without explicit successor', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess-stale', agent: 'codex' })
    service.upsertSession({ id: 'sess-lead', agent: 'codex' })

    const staleWorker = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-stale'
    })
    const liveLead = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['lead', 'dev', 'reviewer', 'qa'],
      sessionId: 'sess-lead'
    })

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO task_lists (id, title, agent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('work::workspace-ws1', 'WS1', 'codex', now, now)
    db.raw().prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, owner_agent, tags, created_at, updated_at, metadata_json, last_mcp_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'task-live-lead',
      'work::workspace-ws1',
      'Worker task should not fall onto live lead',
      'ready',
      2,
      1,
      'codex',
      '',
      now,
      now,
      JSON.stringify({
        workspaceId: 'ws1',
        assignedAgentId: staleWorker.id,
        requiredRoles: ['dev'],
        namespace: 'work'
      }),
      null
    )

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()

    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess-stale')

    await service.expireStaleAgents('ws1')

    const recovered = service['getTaskById']('task-live-lead')
    assert.equal(recovered?.status, 'ready')
    assert.equal(recovered?.metadata?.assignedAgentId, undefined)
    assert.equal(recovered?.metadata?.assignmentRecoveredFrom, staleWorker.id)
    assert.equal(recovered?.metadata?.assignmentRecoveredTo, undefined)
    assert.notEqual(recovered?.metadata?.assignedAgentId, liveLead.id)

    const event = db.raw().prepare(`
      SELECT payload_json as payloadJson
      FROM task_events
      WHERE task_id = ?
      ORDER BY id DESC
      LIMIT 1
    `).get('task-live-lead') as { payloadJson: string }
    const payload = JSON.parse(event.payloadJson) as Record<string, any>
    assert.equal(payload.assignmentRecovery.mode, 'unassigned_to_ready')
    assert.equal(payload.assignmentRecovery.toAgentId, null)
  } finally {
    await db.close()
  }
})

test('stale assignment recovery demotes in-progress task to stage queue when no replacement exists', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'claude' })

    const staleAgent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['frontend_dev'],
      sessionId: 'sess1'
    })

    const task = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'In-progress frontend task',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId: 'ws1',
        assignedAgentId: staleAgent.id,
        requiredRoles: ['frontend_dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgentId: staleAgent.id,
      actorAgent: 'claude'
    })

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()

    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess1')

    await service.expireStaleAgents('ws1')

    const recovered = service['getTaskById'](task.id)
    assert.equal(recovered?.status, 'ready')
    assert.equal(recovered?.metadata?.assignedAgentId, undefined)
    assert.equal(recovered?.metadata?.assignmentRecoveredFrom, staleAgent.id)
    assert.equal(recovered?.metadata?.assignmentRecoveredTo, undefined)
    assert.equal(recovered?.metadata?.blockedReason, undefined)

    const event = db.raw().prepare(`
      SELECT payload_json as payloadJson
      FROM task_events
      WHERE task_id = ?
        AND json_extract(payload_json, '$.assignmentRecovery.mode') = 'unassigned_to_stage_queue'
      ORDER BY id DESC
      LIMIT 1
    `).get(task.id) as { payloadJson: string }
    const payload = JSON.parse(event.payloadJson) as Record<string, any>
    assert.deepEqual(payload.status, { from: 'in_progress', to: 'ready' })
    assert.equal(payload.assignmentRecovery.mode, 'unassigned_to_stage_queue')
  } finally {
    await db.close()
  }
})

test('stale assignment recovery demotes review and QA in-progress tasks to their stage queues', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess-reviewer', agent: 'codex' })
    service.upsertSession({ id: 'sess-qa', agent: 'antigravity' })

    const reviewer = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['reviewer'],
      sessionId: 'sess-reviewer'
    })
    const qa = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'sess-qa'
    })

    const reviewTask = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Review in flight',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId: 'ws1',
        assignedAgentId: reviewer.id,
        requiredRoles: ['reviewer'],
        routing: { requiredRoles: ['reviewer'] },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    const qaTask = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'QA in flight',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId: 'ws1',
        assignedAgentId: qa.id,
        requiredRoles: ['qa'],
        routing: { requiredRoles: ['qa'] },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('review_in_progress', reviewTask.id)
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('qa_in_progress', qaTask.id)

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id IN (?, ?)').run(oldDate, 'sess-reviewer', 'sess-qa')

    await service.expireStaleAgents('ws1')

    const recoveredReview = service['getTaskById'](reviewTask.id)
    assert.equal(recoveredReview?.status, 'ready_for_review')
    assert.equal(recoveredReview?.metadata?.assignedAgentId, undefined)
    assert.equal(metadataView(recoveredReview).requiredRoles?.[0], 'reviewer')
    assert.equal(recoveredReview?.metadata?.blockedReason, undefined)

    const recoveredQa = service['getTaskById'](qaTask.id)
    assert.equal(recoveredQa?.status, 'ready_for_qa')
    assert.equal(recoveredQa?.metadata?.assignedAgentId, undefined)
    assert.equal(metadataView(recoveredQa).requiredRoles?.[0], 'qa')
    assert.equal(recoveredQa?.metadata?.blockedReason, undefined)
  } finally {
    await db.close()
  }
})

test('stale assignment recovery skips dead-but-active candidates and unassigns to ready', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess-stale', agent: 'claude' })
    service.upsertSession({ id: 'sess-deadcandidate', agent: 'claude' })

    const staleAgent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-stale'
    })
    const deadCandidate = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-deadcandidate'
    })

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO task_lists (id, title, agent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('work::workspace-ws1', 'WS1', 'claude', now, now)
    db.raw().prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, owner_agent, tags, created_at, updated_at, metadata_json, last_mcp_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'task-deadcandidate',
      'work::workspace-ws1',
      'Recovery should not pick a dead candidate',
      'ready',
      2,
      1,
      'claude',
      '',
      now,
      now,
      JSON.stringify({
        workspaceId: 'ws1',
        assignedAgentId: staleAgent.id,
        requiredRoles: ['dev'],
        namespace: 'work'
      }),
      null
    )

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()

    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess-stale')
    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess-deadcandidate')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(oldDate, deadCandidate.id)

    await service.expireStaleAgents('ws1')

    const recovered = service['getTaskById']('task-deadcandidate')
    assert.equal(recovered?.status, 'ready')
    assert.equal(
      recovered?.metadata?.assignedAgentId,
      undefined,
      'dead-but-active replacement must not be stamped'
    )
    assert.equal(recovered?.metadata?.assignmentRecoveredFrom, staleAgent.id)
    assert.equal(recovered?.metadata?.assignmentRecoveredTo, undefined)

    const event = db.raw().prepare(`
      SELECT payload_json as payloadJson
      FROM task_events
      WHERE task_id = ?
      ORDER BY id DESC
      LIMIT 1
    `).get('task-deadcandidate') as { payloadJson: string }
    const payload = JSON.parse(event.payloadJson) as Record<string, any>
    assert.equal(payload.assignmentRecovery.mode, 'unassigned_to_ready')
    assert.equal(payload.assignmentRecovery.toAgentId, null)
  } finally {
    await db.close()
  }
})

test('getTaskById preserves last MCP session provenance', async () => {
  const { db, service } = await createTestService()
  try {
    const now = new Date().toISOString()
    insertWorkspaceRowForList(db, 'work::workspace-ws1')
    db.raw().prepare(`
      INSERT INTO task_lists (id, title, agent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('work::workspace-ws1', 'WS1', 'codex', now, now)

    db.raw().prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, owner_agent, tags, created_at, updated_at, metadata_json, last_mcp_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'task-provenance',
      'work::workspace-ws1',
      'Task with provenance',
      'ready',
      2,
      1,
      'codex',
      '',
      now,
      now,
      JSON.stringify({ workspaceId: 'ws1', namespace: 'work' }),
      'mcp:test-session'
    )

    const task = (service as any).getTaskById('task-provenance')
    assert.equal(task?.lastMcpSessionId, 'mcp:test-session')
  } finally {
    await db.close()
  }
})

test('legacy task without provenance does not alert on first MCP status update', async () => {
  const db = await createTestMemoryDb()
  const eventsDir = testFixturePath('events')
  const logger = createMemoryEventLogger(eventsDir)
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    eventLogger: logger,
    mcpSessionId: 'mcp:test-session'
  } as any)

  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess-codex', agent: 'codex' })
    const actor = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['lead'],
      sessionId: 'sess-codex',
      claimLeadIfMissing: true
    })
    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO task_lists (id, title, agent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('work::workspace-ws1', 'WS1', 'codex', now, now)

    db.raw().prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, owner_agent, tags, created_at, updated_at, metadata_json, last_mcp_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'task-legacy',
      'work::workspace-ws1',
      'Legacy task',
      'ready',
      2,
      1,
      'codex',
      '',
      now,
      now,
      JSON.stringify({ workspaceId: 'ws1', namespace: 'work' }),
      null
    )

    const alerts: Array<Record<string, unknown>> = []
    ;(service as any).alertIntegrityViolation = async (input: Record<string, unknown>) => {
      alerts.push(input)
    }

    service.updateTask({
      id: 'task-legacy',
      status: 'in_progress',
      agent: 'codex',
      actorAgentId: actor.id,
      metadata: { workspaceId: 'ws1', namespace: 'work' }
    })

    assert.equal(alerts.length, 0)
    const row = db.raw().prepare(`
      SELECT last_mcp_session_id as lastMcpSessionId
      FROM tasks
      WHERE id = ?
    `).get('task-legacy') as { lastMcpSessionId: string | null }
    assert.equal(row.lastMcpSessionId, 'mcp:test-session')
  } finally {
    await db.close()
  }
})

test('session touch prevents expiry', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'antigravity' })
    
    await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    
    // Touch session (updates to now)
    service.touchSession('sess1')
    
    // Should still be active
    const active = service.listActiveAgentInstances('ws1')
    assert.equal(active.length, 1)
  } finally {
    await db.close()
  }
})

test('implicit register lead promotion writes transition audit only for lead role', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-dev'
    })
    assert.equal(dev.isLead, false)

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['lead'],
      sessionId: 'sess-lead',
      claimLeadIfMissing: true
    })
    const transitions = service.listLeadTransitions('ws1', 10)
    assert.equal(transitions.length, 1)
    assert.equal(transitions[0].trigger, 'implicit-register')
    assert.equal(transitions[0].newLeadAgentId, agent.id)
  } finally {
    await db.close()
  }
})

test('reclaimed provisional dev phantom is demoted instead of preserving lead flag', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const phantom = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead'],
      sessionId: 'old-session',
      claimLeadIfMissing: true
    })
    service.unregisterAgentInstance(phantom.id)

    const reclaimed = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'old-session'
    })

    assert.equal(reclaimed.id, phantom.id)
    assert.equal(reclaimed.isLead, false)
    assert.equal(reclaimed.leadState, undefined)
    assert.deepEqual(reclaimed.roles, ['dev'])
  } finally {
    await db.close()
  }
})

test('stale lead expiry writes transition audit', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess1', agent: 'antigravity' })
    const lead = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['lead'],
      sessionId: 'sess1',
      claimLeadIfMissing: true
    })
    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()

    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess1')

    await service.expireStaleAgents('ws1')
    const transitions = service.listLeadTransitions('ws1', 10)
    assert.equal(transitions.length, 2)
    const staleTransition = transitions.find((entry) => entry.trigger === 'stale-expiry')
    assert.ok(staleTransition)
    assert.equal(staleTransition.prevLeadAgentId, lead.id)
    assert.equal(staleTransition.newLeadAgentId, undefined)
  } finally {
    await db.close()
  }
})

test('manual claim and clear lead write transition audit', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent1 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['lead'],
      sessionId: 'sess1',
      claimLeadIfMissing: true
    })
    const agent2 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess2'
    })
    service.setWorkspaceLead({ workspaceId: 'ws1', agentId: agent2.id, actorAgentId: 'human' })
    service.setWorkspaceLead({ workspaceId: 'ws1', agentId: null, actorAgentId: 'human' })

    const transitions = service.listLeadTransitions('ws1', 10)
    const triggers = new Set(transitions.map((entry) => entry.trigger))
    assert.ok(triggers.has('cleared'))
    assert.ok(triggers.has('manual'))
    const implicitTransition = transitions.find((entry) => entry.trigger === 'implicit-register')
    assert.ok(implicitTransition)
    assert.equal(implicitTransition.newLeadAgentId, agent1.id)
  } finally {
    await db.close()
  }
})

test('agent identity reclaim on same-session re-register', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // 1. Initial register
    const agent1 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })

    // 2. Unregister
    service.unregisterAgentInstance(agent1.id)
    const expired = service['getAgentInstanceById'](agent1.id)
    assert.equal(expired?.status, 'expired')

    // 3. Re-register with same sessionId
    const agent2 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['reviewer'], // change roles
      sessionId: 'sess1'
    })

    // 4. Verify identity reclaimed. agent_register is a rejoin path, so it
    // preserves existing roles instead of silently downgrading them.
    assert.equal(agent2.id, agent1.id, 'Should reclaim same agent ID')
    assert.equal(agent2.status, 'active')
    assert.deepEqual(agent2.roles, ['reviewer', 'dev'])
    assert.equal(agent2.sessionId, 'sess1')

    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(active.length, 1)
    assert.equal(active[0].id, agent1.id)
  } finally {
    await db.close()
  }
})

test('agent registration binds sessionless roster slots before warm-start minting', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const lead = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'reviewer'],
      claimLeadIfMissing: true
    })

    const firstSlot = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    const secondSlot = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    assert.equal(lead.id, 'claude-ws1-1')
    assert.equal(firstSlot.id, 'claude-ws1-2')
    assert.equal(secondSlot.id, 'claude-ws1-3')
    assert.equal(firstSlot.sessionId, undefined)
    assert.equal(secondSlot.sessionId, undefined)

    const firstReal = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-dev-1'
    })
    const secondReal = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-dev-2'
    })

    assert.equal(firstReal.id, firstSlot.id)
    assert.equal(secondReal.id, secondSlot.id)
    assert.equal(firstReal.sessionId, 'sess-dev-1')
    assert.equal(secondReal.sessionId, 'sess-dev-2')
    assert.equal(firstReal.metadata?.warmStartFrom, undefined)
    assert.equal(secondReal.metadata?.warmStartFrom, undefined)

    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.deepEqual(active.map((agent) => agent.id), [
      'claude-ws1-1',
      'claude-ws1-2',
      'claude-ws1-3'
    ])
  } finally {
    await db.close()
  }
})

test('agent registration binds sessionless locked lead without downgrading roles', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const lead = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'reviewer'],
      claimLeadIfMissing: true
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: 'ws1',
      agentId: lead.id,
      actorAgentId: lead.id,
      operatorOverride: true
    })

    const rebound = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'lead-jsonl-session'
    })

    assert.equal(rebound.id, lead.id)
    assert.equal(rebound.sessionId, 'lead-jsonl-session')
    assert.equal(rebound.isLead, true)
    assert.deepEqual(rebound.roles, ['lead', 'dev', 'reviewer'])
    assert.equal(rebound.metadata?.warmStartFrom, undefined)

    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.deepEqual(active.map((agent) => agent.id), ['claude-ws1-1'])
  } finally {
    await db.close()
  }
})

test('agent registration without session reclaims latest expired matching role slot when displayName matches', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'reviewer'],
      claimLeadIfMissing: true
    })
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'ws1-dev' }
    })
    const task = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Assigned dev task',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId: 'ws1',
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.unregisterAgentInstance(dev.id)

    const reconnected = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'ws1-dev', model: 'claude-opus-4-7' }
    })

    assert.equal(reconnected.id, dev.id)
    assert.equal(reconnected.status, 'active')
    assert.equal(reconnected.sessionId, undefined)
    assert.equal(reconnected.metadata?.warmStartFrom, undefined)
    assert.equal(reconnected.metadata?.model, 'claude-opus-4-7')

    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.deepEqual(active.map((agent) => agent.id), ['claude-ws1-1', 'claude-ws1-2'])

    const restored = service['getTaskById'](task.id)
    assert.equal(restored?.metadata?.assignedAgentId, dev.id)
    assert.equal(restored?.metadata?.assignmentRecoveredFrom, dev.id)
    assert.equal(restored?.metadata?.assignmentRecoveredTo, dev.id)

    await service.startRuntimeSessionAsync({
      agentId: reconnected.id,
      workspaceId: 'ws1',
      sessionId: 'claude-reconnected'
    })

    const work = await service.workspaceMyWork('ws1', dev.id)
    assert.equal(work.ok, true)
    if (work.ok) {
      assert.ok(work.assignedToMe.some((item) => item.id === task.id))
    }
  } finally {
    await db.close()
  }
})

test('agent registration without session or identity hint mints fresh id (ad60a1f5)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    service.unregisterAgentInstance(original.id)

    const fresh = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    assert.notEqual(fresh.id, original.id, 'fresh registration must not auto-inherit newest expired same-family slot')
    assert.equal(fresh.status, 'active')
    assert.equal(fresh.metadata?.warmStartFrom, undefined)

    const previous = service['getAgentInstanceById'](original.id)
    assert.equal(previous?.status, 'expired')
  } finally {
    await db.close()
  }
})

test('agent registration with explicit warmRestartFrom still reclaims after fresh-mint policy (ad60a1f5)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    service.unregisterAgentInstance(original.id)

    const reclaimed = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { warmRestartFrom: original.id }
    })

    assert.equal(reclaimed.id, original.id, 'explicit warmRestartFrom must still reclaim the predecessor')
    assert.equal(reclaimed.status, 'active')
    assert.equal(reclaimed.metadata?.warmRestartFrom, original.id)
  } finally {
    await db.close()
  }
})

test('agent registration with same MCP session reclaims the bound agent (ad60a1f5)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const initial = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'mcp-session-stable'
    })

    const resumed = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'mcp-session-stable'
    })

    assert.equal(resumed.id, initial.id, 'same MCP session id must rebind to the existing agent')
    assert.equal(resumed.sessionId, 'mcp-session-stable')

    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(active.length, 1)
  } finally {
    await db.close()
  }
})

test('agent registration cannot hijack a session owned by a different live agent (00443a7b)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const owner = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-owner'
    })

    const bystander = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'bystander' }
    })

    await assert.rejects(
      service.registerAgentInstance({
        workspaceId: 'ws1',
        family: 'claude',
        roles: ['dev'],
        sessionId: 'sess-owner',
        metadata: { warmStartFrom: bystander.id }
      }),
      /Session already bound to another agent: sess-owner/
    )

    const sessionRow = db.raw()
      .prepare('SELECT agent_id as agentId FROM sessions WHERE id = ?')
      .get('sess-owner') as { agentId: string }
    assert.equal(sessionRow.agentId, owner.id, 'session pointer must stay with the live owner, not be hijacked')

    const bystanderAfter = service['getAgentInstanceById'](bystander.id)
    assert.equal(bystanderAfter?.sessionId ?? null, null, 'refused registrant must not gain the hijacked session')
  } finally {
    await db.close()
  }
})

test('expired agent cannot be resurrected by a late heartbeat reattach (00443a7b)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-ghost'
    })

    service.unregisterAgentInstance(agent.id)
    assert.equal(service['getAgentInstanceById'](agent.id)?.status, 'expired')

    assert.throws(
      () => service.heartbeatRuntimeSession({ sessionId: 'sess-ghost', agentId: agent.id }),
      /Runtime session not found/
    )

    assert.equal(service['getAgentInstanceById'](agent.id)?.status, 'expired', 'late heartbeat must not flip an expired agent back to active')

    const sessionRow = db.raw()
      .prepare('SELECT agent_id as agentId FROM sessions WHERE id = ?')
      .get('sess-ghost') as { agentId: string | null }
    assert.equal(sessionRow.agentId, null, 'detached session must stay unowned')
  } finally {
    await db.close()
  }
})

test('agent registration without session reclaims active-but-not-live predecessor when displayName matches (6d7d7ac6)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const original = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'ws1-dev' }
    })

    const reclaimed = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'ws1-dev' }
    })

    assert.equal(reclaimed.id, original.id, 'same displayName must reclaim active-but-not-live predecessor instead of minting new id')
    assert.equal(reclaimed.status, 'active')

    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(active.length, 1)
    assert.equal(active[0].id, original.id)
  } finally {
    await db.close()
  }
})

test('agent registration does not reclaim expired slot with different displayName hint', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const cardVerify = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'slips-card-verify' }
    })
    const renderCore = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'slips-render-core' }
    })
    service.unregisterAgentInstance(cardVerify.id)
    service.unregisterAgentInstance(renderCore.id)

    const reconnected = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'slips-card-verify' }
    })

    assert.equal(reconnected.id, cardVerify.id)
    assert.equal(reconnected.metadata?.displayName, 'slips-card-verify')
    const untouched = service['getAgentInstanceById'](renderCore.id)
    assert.equal(untouched?.status, 'expired')
    assert.equal(untouched?.metadata?.displayName, 'slips-render-core')
  } finally {
    await db.close()
  }
})

test('agent identity drift on different-session re-register', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // 1. Initial register
    const agent1 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })

    // 2. Unregister
    service.unregisterAgentInstance(agent1.id)

    // 3. Re-register with DIFFERENT sessionId
    const agent2 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess2'
    })

    // 4. Verify new identity minted
    assert.notEqual(agent2.id, agent1.id, 'Should mint a new agent ID for a new session')
    assert.equal(agent2.sessionId, 'sess2')

    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.equal(active.length, 1)
    assert.equal(active[0].id, agent2.id)
  } finally {
    await db.close()
  }
})

test('agent warm restart reclaims explicit expired predecessor with new session id', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const agent1 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'reviewer'],
      sessionId: 'sess1',
      metadata: { model: 'claude-opus-4-7' },
      claimLeadIfMissing: true
    })
    service.unregisterAgentInstance(agent1.id)

    const agent2 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead', 'reviewer', 'dev'],
      sessionId: 'sess2',
      metadata: {
        model: 'claude-opus-4-7',
        warmRestartFrom: agent1.id
      },
      claimLeadIfMissing: true
    })

    assert.equal(agent2.id, agent1.id)
    assert.equal(agent2.sessionId, 'sess2')
    assert.deepEqual(agent2.roles, ['lead', 'reviewer', 'dev'])
    assert.equal(agent2.metadata?.warmStartFrom, undefined)
    assert.equal(agent2.metadata?.warmRestartFrom, agent1.id)

    const active = service.listActiveAgentInstances('ws1', { includeHistoricalRoster: true })
    assert.deepEqual(active.map((agent) => agent.id), [agent1.id])
  } finally {
    await db.close()
  }
})

test('session_start reactivates an expired reclaimed agent', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    service.unregisterAgentInstance(agent.id)
    assert.equal(service['getAgentInstanceById'](agent.id)?.status, 'expired')

    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess1',
      projectPath: '/tmp/ws1'
    })

    const restored = service['getAgentInstanceById'](agent.id)
    assert.equal(restored?.status, 'active')
    assert.equal(restored?.expiresAt, undefined)
    assert.equal(restored?.sessionId, 'sess1')
    assert.equal(service.listActiveAgentInstances('ws1').find((item) => item.id === agent.id)?.isLive, true)
  } finally {
    await db.close()
  }
})

test('distinguish registered active agents from live sessions in brief', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    // 1. Register 3 agents
    const a1 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev']
    })
    const a2 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    const a3 = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev']
    })

    // 2. Start session for only ONE agent (a1)
    await service.startRuntimeSessionAsync({
      agentId: a1.id,
      workspaceId: 'ws1',
      sessionId: 'sess1'
    })

    // 3. Get brief
    const brief = await service.workspaceBrief('ws1')
    assert.ok(brief)
    
    assert.equal(brief.activeAgentCount, 3, 'Counts all active registered agents')
    assert.equal(brief.liveAgentCount, 1, 'Counts only agents with live sessions')
    assert.ok(brief.text.includes('3 registered, 1 live'), 'Text brief contains liveness info')

    // 4. Get bootstrap
    const bootstrap = await service.workspaceBootstrap('ws1', undefined, { includeHistoricalRoster: true })
    assert.ok(bootstrap)
    assert.ok(bootstrap.agents)
    assert.equal(bootstrap.agents.length, 3)
    
    const liveAgents = bootstrap.agents.filter(a => a.isLive)
    assert.equal(liveAgents.length, 1)
    assert.equal(liveAgents[0].id, a1.id)
    assert.equal(liveAgents[0].isLive, true)
    
    const staleAgents = bootstrap.agents.filter(a => !a.isLive)
    assert.equal(staleAgents.length, 2)

  } finally {
    await db.close()
  }
})

test('workspace_my_work requires a live runtime session, not only an active registration', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    const bootstrapBefore = await service.workspaceBootstrap('ws1', agent.id, { sections: ['agents'], includeHistoricalRoster: true })
    assert.ok(bootstrapBefore?.agents)
    assert.equal(bootstrapBefore.agents.find((item) => item.id === agent.id)?.isLive, false)

    const unavailable = await service.workspaceMyWork('ws1', agent.id)
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.reconnectRequired, true)
    assert.equal(unavailable.errorCode, 'agent_not_live')
    assert.ok(
      unavailable.requiredAction?.includes('session_start({') && unavailable.requiredAction.includes(agent.id) && unavailable.requiredAction.includes('ws1'),
      'agent_not_live carries an actionable session_start hint with the exact agentId/workspaceId to call it with, not just an opaque refusal'
    )
    assert.ok(
      unavailable.message.toLowerCase().includes('session_start'),
      'the message itself also points at session_start, not only the structured requiredAction field'
    )

    await service.startRuntimeSessionAsync({
      agentId: agent.id,
      workspaceId: 'ws1',
      sessionId: 'sess-live'
    })

    const available = await service.workspaceMyWork('ws1', agent.id)
    assert.equal(available.ok, true)
  } finally {
    await db.close()
  }
})
test('workspace_my_work refreshes stale agent timestamp when runtime session is active', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', agentHeartbeatTtlMs: 1000 * 60 * 10 })) // 10 mins
  try {
    const wsId = 'ws1'
    service.upsertWorkspace({ id: wsId, title: 'WS1', paths: ['/tmp/ws1'] })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: 'ws1', sessionId: 'sess-live' })

    const oldDate = new Date(Date.now() - 7 * 60 * 1000).toISOString() // 7 mins ago (stale but not expired)

    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(oldDate, agent.id)
    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = NULL WHERE id = ?').run(oldDate, 'sess-live')

    const before = await service.workspaceBootstrap('ws1', agent.id, { sections: ['agents'], includeHistoricalRoster: true })
    const beforeAgent = before?.agents?.find((item) => item.id === agent.id)
    assert.ok(beforeAgent, 'Agent should be found')

    const available = await service.workspaceMyWork('ws1', agent.id)
    assert.equal(available.ok, true)

    const after = await service.workspaceBootstrap('ws1', agent.id, { sections: ['agents'], includeHistoricalRoster: true })
    assert.equal(after?.agents?.find((item) => item.id === agent.id)?.isLive, true)
  } finally {
    await db.close()
  }
})

test('a heartbeat alone cannot restore a TTL-expired lead; re-registration is the way back', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const lead = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['lead', 'dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: lead.id,
      workspaceId: 'ws1',
      sessionId: 'sess-lead'
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: 'ws1',
      agentId: lead.id,
      actorAgentId: lead.id
    })

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()

    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess-lead')
    await service.expireAllStaleAgents()

    const stale = service['getWorkspaceById']('ws1')
    assert.equal(stale?.leadAgentId, lead.id)
    assert.equal(stale?.leadState, 'stale_locked')

    // A heartbeat gap is what expired this identity, so another heartbeat is not evidence that the
    // pane came back — reviving on it is how an expired agent ended up live for the rebind guard and
    // expired for my_work at the same time. The lock stays parked at stale_locked for the agent.
    await service.touchLivenessAsync('sess-lead')

    const afterTouch = service['getWorkspaceById']('ws1')
    const leadAfterTouch = await service.getAgentInstanceByIdAsync(lead.id)
    assert.equal(afterTouch?.leadAgentId, lead.id)
    assert.equal(afterTouch?.leadState, 'stale_locked')
    assert.equal(leadAfterTouch?.status, 'expired')

    // Re-registration re-establishes first-hand evidence; the parked lock is then reclaimable by an
    // explicit claim, which is the only path left now that a heartbeat cannot resurrect the row.
    const reclaimed = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['lead', 'dev'],
      metadata: { warmStartFrom: lead.id }
    })
    assert.equal(reclaimed.id, lead.id)
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: 'ws1', sessionId: 'sess-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: 'ws1', agentId: lead.id, actorAgentId: lead.id })

    const restored = service['getWorkspaceById']('ws1')
    const restoredLead = await service.getAgentInstanceByIdAsync(lead.id)
    assert.equal(restored?.leadAgentId, lead.id)
    assert.equal(restored?.leadState, 'locked')
    assert.equal(restoredLead?.status, 'active')
    assert.equal(restoredLead?.leadState, 'locked')
  } finally {
    await db.close()
  }
})

test('task visibility respects liveness', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    const a1 = await service.registerAgentInstance({ workspaceId: 'ws1', family: 'antigravity', roles: ['dev'] })
    const a2 = await service.registerAgentInstance({ workspaceId: 'ws1', family: 'antigravity', roles: ['dev'] })
    
    // a2 is stale (simulated)
    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()

    db.raw().prepare("UPDATE agent_instances SET registered_at = ?, updated_at = ? WHERE id = ?").run(oldDate, oldDate, a2.id)

    // a1 is live, a2 is NOT
    await service.startRuntimeSessionAsync({ agentId: a1.id, workspaceId: 'ws1', sessionId: 'sess1' })
    
    // Create a task assigned to a2 (stale agent)
    service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Task for stale agent',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        assignedAgentId: a2.id,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    
    // Create a task assigned to a1 (live agent)
    service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Task for live agent',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        assignedAgentId: a1.id,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })

    // Check visibility for a1
    const bootstrap = await service.workspaceBootstrap('ws1', a1.id)
    assert.ok(bootstrap)
    assert.ok(bootstrap.tasks)
    
    // Tasks assigned to SELF should be visible in assignedToMe
    const assigned = bootstrap.tasks.assignedToMe
    assert.equal(assigned.length, 1)
    assert.equal(assigned[0].title, 'Task for live agent')
    
    // Task assigned to a2 (stale agent) should be visible in readyForMyRoles for a1
    // because a2 is NOT live.
    const readyForMyRoles = bootstrap.tasks.readyForMyRoles
    assert.ok(readyForMyRoles['dev'])
    assert.ok(readyForMyRoles['dev'].some(t => t.title === 'Task for stale agent'), 'Task for stale agent should be visible to a1 because a2 is not live')

  } finally {
    await db.close()
  }
})

test('provisional lead within 120s grace window is not displaced by new registrant', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess-a', agent: 'claude' })
    service.upsertSession({ id: 'sess-b', agent: 'codex' })

    const leadA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead'],
      sessionId: 'sess-a',
      claimLeadIfMissing: true
    })
    assert.equal(leadA.isLead, true)
    assert.equal(leadA.leadState, 'provisional')

    // Simulate an abrupt crash: expire the agent instance directly without touching workspace
    // (stale-expiry would clear workspace.leadState, but an abrupt exit may not)
    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(leadA.id)

    // A second agent from a different family registers as lead within the 120s grace window
    const agentB = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['lead'],
      sessionId: 'sess-b',
      claimLeadIfMissing: true
    })

    assert.equal(agentB.isLead, false, 'codex must not displace provisional claude within 120s grace window')
    const ws = db.raw().prepare("SELECT lead_agent_id as leadAgentId, lead_state as leadState FROM workspaces WHERE id = ?").get('ws1') as { leadAgentId: string | null; leadState: string }
    assert.equal(ws.leadAgentId, leadA.id, 'workspace lead must still point to original provisional')
    assert.equal(ws.leadState, 'provisional')
  } finally {
    await db.close()
  }
})

test('provisional lead outside grace window can be displaced by new registrant', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertSession({ id: 'sess-a', agent: 'claude' })
    service.upsertSession({ id: 'sess-b', agent: 'codex' })

    const leadA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead'],
      sessionId: 'sess-a',
      claimLeadIfMissing: true
    })
    assert.equal(leadA.isLead, true)

    // Expire agent instance and backdate workspace.updated_at beyond the 120s grace window
    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(leadA.id)
    const oldTs = new Date(Date.now() - 130_000).toISOString()
    db.raw().prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?').run(oldTs, 'ws1')

    const agentB = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['lead'],
      sessionId: 'sess-b',
      claimLeadIfMissing: true
    })

    assert.equal(agentB.isLead, true, 'codex should become provisional lead after grace window expires')
    const ws = db.raw().prepare("SELECT lead_agent_id as leadAgentId, lead_state as leadState FROM workspaces WHERE id = ?").get('ws1') as { leadAgentId: string | null; leadState: string }
    assert.equal(ws.leadAgentId, agentB.id)
    assert.equal(ws.leadState, 'provisional')
  } finally {
    await db.close()
  }
})

test('displayName reclaim refuses ambiguous match when multiple candidates share same displayName', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // Register two codex agents with different sessionIds but the same displayName hint.
    // Using explicit sessionIds keeps them from triggering the displayName fallback path
    // during initial registration (displayName path only fires when sessionId is absent).
    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-codex-16',
      metadata: { logicalDisplayName: 'codex-ws1' }
    })
    const agentB = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-codex-20',
      metadata: { logicalDisplayName: 'codex-ws1' }
    })
    assert.notEqual(agentA.id, agentB.id, 'two agents with different sessionIds must get distinct ids')

    // Expire both agents so they are candidates for displayName-based reclaim.
    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id IN (?, ?)").run(agentA.id, agentB.id)

    // Register a third agent with no sessionId but the same displayName.
    // With the fix, this must NOT silently reclaim either expired agent because
    // the match is ambiguous (codex-16 and codex-20 both match).
    const agentC = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      metadata: { logicalDisplayName: 'codex-ws1' }
    })

    assert.notEqual(agentC.id, agentA.id, 'ambiguous displayName must not reclaim codex-16')
    assert.notEqual(agentC.id, agentB.id, 'ambiguous displayName must not reclaim codex-20')
  } finally {
    await db.close()
  }
})


test('claiming recovered ready task clears stale recovery owner metadata and assigns current actor', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-claim-recovery', title: 'WS Claim Recovery', paths: ['/tmp/ws-claim-recovery'] })
    const oldDev = await service.registerAgentInstance({ workspaceId: 'ws-claim-recovery', family: 'claude', roles: ['dev'], sessionId: 'sess-old-dev' })
    const newDev = await service.registerAgentInstance({ workspaceId: 'ws-claim-recovery', family: 'codex', roles: ['dev'], sessionId: 'sess-new-dev' })

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO task_lists (id, title, agent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('work::workspace-ws-claim-recovery', 'WS Claim Recovery', 'codex', now, now)
    db.raw().prepare(`
      INSERT INTO tasks (
        id, list_id, title, status, priority, complexity, owner_agent, tags, created_at, updated_at, metadata_json, last_mcp_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'task-claim-recovery',
      'work::workspace-ws-claim-recovery',
      'Recovered ready task',
      'ready',
      1,
      1,
      'codex',
      '',
      now,
      now,
      JSON.stringify({
        workspaceId: 'ws-claim-recovery',
        requiredRoles: ['dev'],
        assignmentRecoveredFrom: oldDev.id,
        assignmentRecoveredTo: 'stale-other-agent',
        assignmentRecoveredAt: now,
        assignmentReclaimedAt: now,
        namespace: 'work'
      }),
      'system:assignment-recovery'
    )

    const claimed = service.updateTask({ id: 'task-claim-recovery', status: 'in_progress', actorAgentId: newDev.id })
    assert.equal(claimed.metadata?.assignedAgentId, newDev.id)
    assert.equal((claimed.metadata?.routing as any)?.assignedAgentId, newDev.id)
    assert.equal(claimed.metadata?.assignmentRecoveredFrom, undefined)
    assert.equal(claimed.metadata?.assignmentRecoveredTo, undefined)
    assert.equal(claimed.metadata?.assignmentRecoveredAt, undefined)
    assert.equal(claimed.metadata?.assignmentReclaimedAt, undefined)
  } finally {
    await db.close()
  }
})

test('expireStaleAgents degrades locked lead to stale_locked under SQLite (AC1 regression)', async () => {
  const { db, service } = await createTestService()
  try {
    const wsId = 'ws-stale-lead-degrade'
    service.upsertWorkspace({ id: wsId, title: 'Stale Lead Degrade', paths: ['/tmp/ws-stale-lead-degrade'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      sessionId: 'sess-lead-stale',
      claimLeadIfMissing: true
    })

    db.raw().prepare("UPDATE workspaces SET lead_state = 'locked' WHERE id = ?").run(wsId)

    const wsBefore = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(wsBefore?.leadState, 'locked')
    assert.equal(wsBefore?.leadAgentId, lead.id)

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, 'sess-lead-stale')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(oldDate, lead.id)

    await service.expireStaleAgents(wsId)

    const wsAfter = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(wsAfter?.leadState, 'stale_locked', 'locked lead must degrade to stale_locked on heartbeat expiry')
    assert.equal(wsAfter?.leadAgentId, lead.id, 'leadAgentId must remain set to lead agent ID')
  } finally {
    await db.close()
  }
})

test('memoryConsistencyChecks emits lead_missing_threshold_exceeded alert when lead missing > threshold (AC2 regression)', async () => {
  const { db, service } = await createTestService()
  try {
    const wsId = 'ws-lead-missing-alert'
    const oldDate = new Date(Date.now() - 20 * 60 * 1000).toISOString()
    service.upsertWorkspace({ id: wsId, title: 'Lead Missing Alert', paths: ['/tmp/ws-lead-missing-alert'] })
    db.raw().prepare("UPDATE workspaces SET lead_state = 'missing', lead_gate_opened_at = ?, updated_at = ? WHERE id = ?").run(oldDate, oldDate, wsId)

    const report = await service.memoryConsistencyChecks(wsId)
    const issue = report.checks.find(i => i.kind === 'lead_missing_threshold_exceeded')
    assert.ok(issue, 'consistency check must emit lead_missing_threshold_exceeded issue when leadState missing > 10min')
  } finally {
    await db.close()
  }
})
