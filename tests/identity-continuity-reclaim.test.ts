import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'

const PANE_PID = 910010
const paneRows = [3, 4].map((index) => ({ paneId: `%91000${index}`, index }))

function fixtureTmuxRunner(args: readonly string[]) {
  if (args[0] === 'list-panes' && args.includes(IDENTITY_PANE_FORMAT)) {
    return { status: 0, stdout: paneRows.map(({ paneId, index }) => `${paneId}|0|${index}|${PANE_PID}|0|tns-codorq-runtime`).join('\n') + '\n', stderr: '' }
  }
  if (args[0] === 'list-panes') {
    return { status: 0, stdout: paneRows.map(({ paneId, index }) => `${paneId}\ttns-codorq-runtime\t0\t${index}\tpane\t/tmp/ws\tclaude\t${PANE_PID}\t0`).join('\n') + '\n', stderr: '' }
  }
  if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: `${PANE_PID}\n`, stderr: '' }
  if (args[0] === 'display-message' && args.includes('#{socket_path}')) return { status: 0, stdout: '/tmp/codorq-reclaim-fixture.sock\n', stderr: '' }
  if (args[0] === 'list-sessions') return { status: 0, stdout: `${Math.floor(Date.now() / 1000) - 60}\n`, stderr: '' }
  return { status: 0, stdout: '', stderr: '' }
}

async function createTestService() {
  const db = await createTestMemoryDb()
  const eventsDir = testFixturePath('events')
  const logger = createMemoryEventLogger(eventsDir)
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    eventLogger: logger,
    tmuxRunner: fixtureTmuxRunner,
    processLister: () => [
      { pid: process.pid, ppid: PANE_PID, command: 'claude' },
      { pid: PANE_PID, ppid: 1, command: 'zsh' }
    ],
    processStartTimeReader: () => new Date(1792010000000).toISOString()
  } as any)
  return { db, service }
}

test('agent_register reclaims live agent if sessionId matches', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    const first = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-stable'
    })
    
    const me1 = await service.getAgentInstanceByIdAsync(first.id)
    assert.strictEqual(me1?.isLive, true, 'Agent should be live immediately after registration')

    const second = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-stable',
      metadata: { warmStartFrom: first.id }
    })

    assert.strictEqual(second.id, first.id, 'Should reclaim the same agent ID when sessionId matches even if live')
  } finally {
    await db.close()
  }
})

test('agent_register reclaims live agent if sessionId matches even with pane coordinates supplied (finding c5ce41f5)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const first = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-stable-with-pane',
      tmuxSessionName: 'tns-codorq-runtime',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 4
    })

    const me1 = await service.getAgentInstanceByIdAsync(first.id)
    assert.strictEqual(me1?.isLive, true, 'Agent should be live immediately after registration')

    // Mirrors the reported live incident: a SessionStart hook has already resolved
    // and bound this identity, and the agent then calls agent_register with BOTH
    // continuity signals (priorAgentId and the matching sessionId) plus the same
    // pane coordinates it is actually running in.
    const second = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-stable-with-pane',
      tmuxSessionName: 'tns-codorq-runtime',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 4,
      metadata: { warmStartFrom: first.id }
    })

    assert.strictEqual(second.id, first.id, 'Should reclaim the same agent ID, not mint a new one, when priorAgentId and sessionId both point at the same live agent')

    const liveRows = db.raw().prepare(
      "SELECT COUNT(*) as n FROM agent_instances WHERE workspace_id = 'ws1' AND status = 'active'"
    ).get() as { n: number }
    assert.strictEqual(liveRows.n, 1, 'Exactly one live agent_instance row must exist for this pane, not a split identity')
  } finally {
    await db.close()
  }
})

test('agent_register reclaims expired agent if priorAgentId matches (AC #7a)', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    const first = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-old'
    })
    
    // Expire the agent
    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, status = \'expired\' WHERE id = ?').run(oldDate, 'sess-old')
    db.raw().prepare('UPDATE agent_instances SET status = \'expired\' WHERE id = ?').run(first.id)

    const second = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-new',
      metadata: { warmStartFrom: first.id }
    })

    assert.strictEqual(second.id, first.id, 'Should reclaim same ID for expired agent with priorAgentId')
    assert.strictEqual(second.status, 'active')
  } finally {
    await db.close()
  }
})

test('successor assignment transfer for summary and QA tasks (AC #7b)', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-incident'
    service.upsertWorkspace({ id: workspaceId, title: 'Incident WS', paths: ['/tmp/ws-incident'] })
    
    const oldLead = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-old-lead'
    })
    await service.setWorkspaceLeadAsync({ workspaceId, agentId: oldLead.id, actorAgentId: oldLead.id })

    const summaryTask = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Summary Task',
      status: 'ready',
      metadata: { 
        workspaceId, 
        assignedAgentId: oldLead.id, 
        requiredRoles: ['lead'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    // oldLead expires
    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, status = \'expired\' WHERE id = ?').run(oldDate, 'sess-old-lead')
    await service.expireStaleAgents(workspaceId)

    // New lead registers with DIFFERENT sessionId, reclaiming logical identity via priorAgentId
    const newLead = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess-new-lead',
      metadata: { warmStartFrom: oldLead.id }
    })

    assert.strictEqual(newLead.id, oldLead.id, 'Should reclaim same backend ID')
    
    const task = service['getTaskById'](summaryTask.id)
    assert.strictEqual(task?.metadata?.assignedAgentId, newLead.id, 'Summary task should still be assigned to the reclaimed ID')
    assert.strictEqual(task?.status, 'ready', 'Summary task should be back in ready (from assignment recovery)')
  } finally {
    await db.close()
  }
})

test('MCP activity updates session liveness (AC #7c)', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws1'
    service.upsertWorkspace({ id: workspaceId, title: 'WS1', paths: ['/tmp/ws1'] })
    
    const agent = await service.registerAgentInstance({
      workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'sess1'
    })

    // Make session slightly old but not expired
    const oldDate = new Date(Date.now() - 2 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldDate, 'sess1')

    // Simulate MCP activity (touchLivenessAsync)
    await service.touchLivenessAsync('sess1')

    const session = db.raw().prepare('SELECT updated_at as updatedAt FROM sessions WHERE id = ?').get('sess1') as { updatedAt: string }
    const now = new Date().getTime()
    const updatedAt = new Date(session.updatedAt).getTime()
    assert.ok(now - updatedAt < 5000, 'Session updated_at should be recently updated after MCP activity')
  } finally {
    await db.close()
  }
})

test('agent_register reclaims a not-currently-live identity by tmux pane coordinates (pane-coordinate-reclaim)', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-pane-reclaim'
    service.upsertWorkspace({ id: workspaceId, title: 'Pane reclaim', paths: ['/tmp/ws-pane-reclaim'] })

    const first = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-pane-a'
    })
    await service.createTerminalBinding({
      workspaceId,
      agentId: first.id,
      tmuxSessionName: 'tns-codorq-runtime',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 3
    })

    // Simulate the CLI process exiting: the identity is no longer live, but its
    // terminal binding was never cleared (the exact decay this task targets).
    db.raw().prepare('UPDATE agent_instances SET status = \'expired\' WHERE id = ?').run(first.id)

    const second = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-pane-b',
      tmuxSessionName: 'tns-codorq-runtime',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 3
    })

    assert.strictEqual(second.id, first.id, 'A fresh register from the same physical pane must reclaim the prior identity, not mint a new one')
    assert.strictEqual(second.status, 'active')
  } finally {
    await db.close()
  }
})

test('agent_register does not reclaim by pane coordinates while the prior identity is still live', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-pane-no-reclaim'
    service.upsertWorkspace({ id: workspaceId, title: 'Pane no reclaim', paths: ['/tmp/ws-pane-no-reclaim'] })

    const first = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-live-a'
    })
    await service.createTerminalBinding({
      workspaceId,
      agentId: first.id,
      tmuxSessionName: 'tns-codorq-runtime',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 4
    })

    // Coordinates alone cannot authorize replacement, even before session_start.
    await assert.rejects(service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-live-b',
      tmuxSessionName: 'tns-codorq-runtime',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 4
    }), /already bound/)
    assert.equal((await service.getAgentInstanceByIdAsync(first.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('stale worker recovery status consistency (AC #7d)', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws1'
    service.upsertWorkspace({ id: workspaceId, title: 'WS1', paths: ['/tmp/ws1'] })
    
    const worker = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-worker'
    })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Worker Task',
      status: 'ready',
      metadata: { 
        workspaceId, 
        assignedAgentId: worker.id, 
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: worker.id })

    // Worker expires
    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, status = \'expired\' WHERE id = ?').run(oldDate, 'sess-worker')
    
    await service.expireStaleAgents(workspaceId)

    const recovered = service['getTaskById'](task.id)
    assert.strictEqual(recovered?.status, 'ready', 'Task should return to ready when no replacement is found')
    assert.strictEqual(recovered?.metadata?.blockedReason, undefined, 'Should not retain assignment recovery blockedReason')
    assert.strictEqual(recovered?.metadata?.assignedAgentId, undefined, 'Should have no assignedAgentId')
  } finally {
    await db.close()
  }
})
