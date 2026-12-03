import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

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

async function newService(tmuxRunner?: TmuxRunner) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    dataDir: testFixtureRoot(),
    tmuxRunner
  })
  return { db, service }
}

function setInProgressExecutionState(
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  taskId: string,
  execution: Record<string, unknown>
) {
  const row = db.raw().prepare(`
    SELECT metadata_json as metadataJson
    FROM tasks
    WHERE id = ?
  `).get(taskId) as { metadataJson: string | null }
  const metadata = JSON.parse(row.metadataJson || '{}') as Record<string, unknown>
  metadata.execution = {
    ...(metadata.execution && typeof metadata.execution === 'object' && !Array.isArray(metadata.execution)
      ? metadata.execution as Record<string, unknown>
      : {}),
    ...execution
  }
  db.raw().prepare(`
    UPDATE tasks
    SET metadata_json = ?
    WHERE id = ?
  `).run(JSON.stringify(metadata), taskId)
}

test('workspace_my_work alerts and surfaces stale in_progress tasks for lead', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-in-progress-1'
    service.upsertWorkspace({ id: wsId, title: 'Stale In Progress 1', paths: ['/tmp/ws-stale-in-progress-1'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stale dev task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: dev.id
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })

    const oldStart = new Date(Date.now() - 95_000).toISOString()
    setInProgressExecutionState(db, task.id, {
      inProgressSince: oldStart,
      firstWorkEvidenceAt: undefined,
      firstWorkEvidenceSource: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)

    const stale = myWork.leadView?.staleInProgress ?? []
    assert.equal(stale.length, 1)
    assert.equal(stale[0].id, task.id)
    assert.equal(stale[0].assignedAgentId, dev.id)
    assert.ok(stale[0].ageSeconds >= 90)

    const history = service.listChannelHistory(`workspace/${wsId}/instructions`, 20)
    const alert = history.find((row) => row.metadata?.kind === 'stale_in_progress' && row.metadata?.taskId === task.id)
    assert.ok(alert, 'stale in_progress alert must be written to instruction history')
  } finally {
    await db.close()
  }
})

test('follow-up evidence suppresses stale in_progress alert', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-in-progress-2'
    service.upsertWorkspace({ id: wsId, title: 'Stale In Progress 2', paths: ['/tmp/ws-stale-in-progress-2'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Evidence-backed dev task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: dev.id
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })

    const oldStartMs = Date.now() - 95_000
    setInProgressExecutionState(db, task.id, {
      inProgressSince: new Date(oldStartMs).toISOString(),
      firstWorkEvidenceAt: new Date(oldStartMs + 20_000).toISOString(),
      firstWorkEvidenceSource: 'task_update',
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    assert.deepEqual(myWork.leadView?.staleInProgress ?? [], [])

    const history = service.listChannelHistory(`workspace/${wsId}/instructions`, 20)
    const alert = history.find((row) => row.metadata?.kind === 'stale_in_progress' && row.metadata?.taskId === task.id)
    assert.equal(alert, undefined)
  } finally {
    await db.close()
  }
})

// Live incident (task 269fc171): durable MCP evidence had gone quiet for over
// 90s while the agent was genuinely mid-turn (an Explore subagent call, a
// running shell command, a live "✢ Undulating…" spinner) and the terminal
// binding's own heartbeat-derived status read "stale" - the watchdog still
// alerted and a redundant automated wake was queued underneath real work.
// hasVisibleAgentWorkInPane must suppress the alert entirely when a read-only
// capture-pane check proves the pane is actually busy, and it must still fire
// when the same pane is genuinely idle.
const LIVE_BUSY_PANE_CAPTURE = [
  '⏺ Explore(Map busy-pane detection code and prior diagnosis)',
  '  ⎿  Done (35 tool uses · 107.5k tokens · 4m 39s)',
  '',
  '  Running 1 shell command…',
  '  ⎿  $ tmux capture-pane -t %4 -p 2>&1 | tail -40',
  '',
  '✢ Undulating… (49m 23s · ↓ 194.5k tokens · thought for 24s)',
  ''
].join('\n')

test('a genuinely busy pane suppresses the stale in_progress alert even when durable evidence is stale and the terminal binding itself reads stale', async () => {
  const busyRunner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: LIVE_BUSY_PANE_CAPTURE, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService(busyRunner)
  try {
    const wsId = 'ws-stale-in-progress-pane-busy'
    service.upsertWorkspace({ id: wsId, title: 'Stale In Progress Pane Busy', paths: ['/tmp/ws-stale-in-progress-pane-busy'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })
    const binding = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: dev.id,
      tmuxSessionName: 'tns-269fc171',
      tmuxPaneIndex: 4
    })
    // The terminal binding's own heartbeat-derived status reads stale, matching
    // the live incident exactly - the fix must not depend on this field.
    db.raw().prepare(`UPDATE terminal_bindings SET status = 'stale' WHERE id = ?`).run(binding.id)

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Genuinely busy dev task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: dev.id
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })

    const oldStart = new Date(Date.now() - 95_000).toISOString()
    setInProgressExecutionState(db, task.id, {
      inProgressSince: oldStart,
      // Useful task evidence exists after the task started, but it is itself
      // older than the watchdog window. Live pane evidence must still win.
      firstWorkEvidenceAt: new Date(Date.now() - 94_000).toISOString(),
      firstWorkEvidenceSource: 'task_activity',
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    assert.deepEqual(myWork.leadView?.staleInProgress ?? [], [], 'a visibly busy pane must not be reported stale')

    const history = service.listChannelHistory(`workspace/${wsId}/instructions`, 20)
    const alert = history.find((row) => row.metadata?.kind === 'stale_in_progress' && row.metadata?.taskId === task.id)
    assert.equal(alert, undefined, 'a visibly busy pane must not trigger a watchdog alert')
  } finally {
    await db.close()
  }
})

test('an idle pane on the same binding shape still alerts: the pane-liveness suppression is not a blanket override', async () => {
  const idleRunner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: '╭──╮\n│ >                            │\n╰──╯\n  ? for shortcuts\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService(idleRunner)
  try {
    const wsId = 'ws-stale-in-progress-pane-idle'
    service.upsertWorkspace({ id: wsId, title: 'Stale In Progress Pane Idle', paths: ['/tmp/ws-stale-in-progress-pane-idle'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: dev.id,
      tmuxSessionName: 'tns-269fc171-idle',
      tmuxPaneIndex: 5
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Genuinely idle dev task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: dev.id
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })

    const oldStart = new Date(Date.now() - 95_000).toISOString()
    setInProgressExecutionState(db, task.id, {
      inProgressSince: oldStart,
      firstWorkEvidenceAt: undefined,
      firstWorkEvidenceSource: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    const stale = myWork.leadView?.staleInProgress ?? []
    assert.equal(stale.length, 1)
    assert.equal(stale[0].id, task.id)

    const history = service.listChannelHistory(`workspace/${wsId}/instructions`, 20)
    const alert = history.find((row) => row.metadata?.kind === 'stale_in_progress' && row.metadata?.taskId === task.id)
    assert.ok(alert, 'a genuinely idle pane must still alert')
  } finally {
    await db.close()
  }
})

test('workspace metadata can extend stale in_progress evidence window', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-in-progress-3'
    service.upsertWorkspace({
      id: wsId,
      title: 'Stale In Progress 3',
      paths: ['/tmp/ws-stale-in-progress-3'],
      metadata: {
        execution: {
          inProgressEvidenceWindowSeconds: 300
        }
      }
    })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Slow-start dev task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: dev.id
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })

    setInProgressExecutionState(db, task.id, {
      inProgressSince: new Date(Date.now() - 95_000).toISOString(),
      firstWorkEvidenceAt: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    assert.deepEqual(myWork.leadView?.staleInProgress ?? [], [])

    const history = service.listChannelHistory(`workspace/${wsId}/instructions`, 20)
    const alert = history.find((row) => row.metadata?.kind === 'stale_in_progress' && row.metadata?.taskId === task.id)
    assert.equal(alert, undefined)
  } finally {
    await db.close()
  }
})

test('workspace_my_work surfaces first-evidence state to assigned implementer', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-in-progress-4'
    service.upsertWorkspace({ id: wsId, title: 'Stale In Progress 4', paths: ['/tmp/ws-stale-in-progress-4'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Status-flipped dev task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: dev.id
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })

    const oldStart = new Date(Date.now() - 95_000).toISOString()
    setInProgressExecutionState(db, task.id, {
      inProgressSince: oldStart,
      firstWorkEvidenceAt: undefined,
      firstWorkEvidenceSource: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, dev.id)
    assert.equal(myWork.ok, true)

    assert.equal(myWork.myInProgress.length, 1)
    assert.equal(myWork.myInProgress[0].id, task.id)
    assert.equal(myWork.myInProgress[0].execution?.needsFirstEvidence, true)
    assert.equal(myWork.myInProgress[0].execution?.staleInProgress, true)
    assert.equal(myWork.myInProgress[0].execution?.evidenceWindowSeconds, 90)
  } finally {
    await db.close()
  }
})

test('workspace_my_work prioritizes assigned ready work even when role queue is empty', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-in-progress-5'
    service.upsertWorkspace({ id: wsId, title: 'Assigned Work Priority', paths: ['/tmp/ws-stale-in-progress-5'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Directly assigned dev task',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: dev.id
      }
    })

    const myWork = await service.workspaceMyWork(wsId, dev.id)
    assert.equal(myWork.ok, true)

    assert.equal(myWork.assignedToMe.length, 1)
    assert.equal(myWork.assignedToMe[0].id, task.id)
    assert.equal(myWork.assignedToMe[0].claimMode, 'assigned')
    assert.deepEqual(myWork.readyForMyRoles, {})
  } finally {
    await db.close()
  }
})
