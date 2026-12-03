import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { TaskUpdateConflictError } from '../src/core/task-update-conflict.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { testFixtureRoot } from './support/fixture-paths.js'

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

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    dataDir: testFixtureRoot()
  })
  return { db, service }
}

function setInProgressExecutionState(
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  taskId: string,
  execution: Record<string, unknown>
) {
  const row = db.raw().prepare(`SELECT metadata_json as metadataJson FROM tasks WHERE id = ?`).get(taskId) as { metadataJson: string | null }
  const metadata = JSON.parse(row.metadataJson || '{}') as Record<string, unknown>
  metadata.execution = {
    ...(metadata.execution && typeof metadata.execution === 'object' && !Array.isArray(metadata.execution)
      ? metadata.execution as Record<string, unknown>
      : {}),
    ...execution
  }
  db.raw().prepare(`UPDATE tasks SET metadata_json = ? WHERE id = ?`).run(JSON.stringify(metadata), taskId)
}

async function makeInProgressTask(service: MemoryService, db: Awaited<ReturnType<typeof createTestMemoryDb>>, wsId: string, devId: string) {
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Heartbeat task',
    status: 'ready',
    metadata: {
      workspaceId: wsId,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['a'],
      testPlan: ['b'],
      assignedAgentId: devId
    }
  })
  service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: devId, actorAgent: 'codex' })
  return task
}

test('recordTaskActivityHeartbeat persists lastActivityAt + classification active_working', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-basic'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat basic', paths: ['/tmp/ws-heartbeat-basic'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const task = await makeInProgressTask(service, db, wsId, dev.id)

    const oldStart = new Date(Date.now() - 95_000).toISOString()
    setInProgressExecutionState(db, task.id, {
      inProgressSince: oldStart,
      firstWorkEvidenceAt: undefined,
      firstWorkEvidenceSource: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const result = service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: dev.id,
      phase: 'implementing',
      note: 'editing service.ts heartbeat helper'
    })

    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('expected ok')
    assert.equal(result.classification, 'active_working')
    assert.equal(result.lastActivitySource, 'task_activity_ping')
    assert.equal(result.lastActivityPhase, 'implementing')

    const stored = await service.getTaskByIdAsync(task.id)
    assert.ok(stored)
    const execution = (stored!.metadata?.execution as Record<string, unknown> | undefined) ?? {}
    assert.equal(execution.lastActivitySource, 'task_activity_ping')
    assert.equal(execution.lastActivityPhase, 'implementing')
    assert.equal(execution.lastActivityNote, 'editing service.ts heartbeat helper')
    assert.equal(typeof execution.lastActivityAt, 'string')
    assert.equal(execution.firstWorkEvidenceAt, execution.lastActivityAt)
  } finally {
    await db.close()
  }
})
test('recordTaskActivityHeartbeat accepts review_in_progress and qa_in_progress as active work', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-active-stages'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat active stages', paths: ['/tmp/ws-heartbeat-active-stages'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer'] })
    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['qa'] })
    const task = await makeInProgressTask(service, db, wsId, dev.id)

    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id, actorAgent: 'codex' })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id, actorAgent: 'claude' })
    const reviewResult = service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: reviewer.id,
      phase: 'reviewing'
    })

    assert.equal(reviewResult.ok, true)
    if (!reviewResult.ok) throw new Error('expected review heartbeat ok')
    assert.equal(reviewResult.classification, 'active_working')
    assert.equal(reviewResult.lastActivityPhase, 'reviewing')

    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id, actorAgent: 'claude' })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id, actorAgent: 'antigravity' })
    const qaResult = await service.recordTaskActivityHeartbeatAsync({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: qa.id,
      phase: 'running checks'
    })

    assert.equal(qaResult.ok, true)
    if (!qaResult.ok) throw new Error('expected QA heartbeat ok')
    assert.equal(qaResult.classification, 'active_working')
    assert.equal(qaResult.lastActivityPhase, 'running checks')

    const stored = await service.getTaskByIdAsync(task.id)
    assert.ok(stored)
    const execution = (stored!.metadata?.execution as Record<string, unknown> | undefined) ?? {}
    assert.equal(execution.lastActivitySource, 'task_activity_ping')
    assert.equal(execution.lastActivityPhase, 'running checks')
  } finally {
    await db.close()
  }
})
test('recordTaskActivityHeartbeat rejects non-in_progress task', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-reject'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat reject', paths: ['/tmp/ws-heartbeat-reject'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Ready task',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'], assignedAgentId: dev.id }
    })
    const result = service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: dev.id
    })
    assert.equal(result.ok, false)
    if (result.ok) throw new Error('unexpected ok')
    assert.equal(result.reason, 'task_not_in_progress')
    assert.equal(result.status, 'ready')

    const missing = service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: '00000000-0000-0000-0000-000000000000',
      actorAgentId: dev.id
    })
    assert.equal(missing.ok, false)
    if (missing.ok) throw new Error('unexpected ok')
    assert.equal(missing.reason, 'task_not_found')

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })
    const wrongWs = service.recordTaskActivityHeartbeat({
      workspaceId: 'some-other-workspace',
      taskId: task.id,
      actorAgentId: dev.id
    })
    assert.equal(wrongWs.ok, false)
    if (wrongWs.ok) throw new Error('unexpected ok')
    assert.equal(wrongWs.reason, 'workspace_mismatch')
  } finally {
    await db.close()
  }
})

test('heartbeat suppresses stale_in_progress alert in workspace_my_work', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-suppress'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat suppress', paths: ['/tmp/ws-heartbeat-suppress'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })
    const task = await makeInProgressTask(service, db, wsId, dev.id)

    const oldStartMs = Date.now() - 95_000
    setInProgressExecutionState(db, task.id, {
      inProgressSince: new Date(oldStartMs).toISOString(),
      firstWorkEvidenceAt: undefined,
      firstWorkEvidenceSource: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: dev.id,
      phase: 'tests'
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    if (!myWork.ok) throw new Error('workspaceMyWork failed')
    const stale = myWork.leadView?.staleInProgress ?? []
    assert.equal(stale.length, 0, 'recent heartbeat must suppress stale alert')
  } finally {
    await db.close()
  }
})

test('classification = silent_in_progress when activity is older than window but evidence exists', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-silent'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat silent', paths: ['/tmp/ws-heartbeat-silent'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })
    const task = await makeInProgressTask(service, db, wsId, dev.id)

    const oldStartMs = Date.now() - 600_000
    const oldHeartbeatMs = Date.now() - 400_000
    setInProgressExecutionState(db, task.id, {
      inProgressSince: new Date(oldStartMs).toISOString(),
      firstWorkEvidenceAt: new Date(oldStartMs + 5_000).toISOString(),
      firstWorkEvidenceSource: 'task_activity_ping',
      lastActivityAt: new Date(oldHeartbeatMs).toISOString(),
      lastActivitySource: 'task_activity_ping',
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    if (!myWork.ok) throw new Error('workspaceMyWork failed')
    const stale = myWork.leadView?.staleInProgress ?? []
    const entry = stale.find((s) => s.id === task.id)
    assert.ok(entry, 'task should appear in staleInProgress when activity is past window')
    assert.equal(entry!.classification, 'silent_in_progress')
    assert.equal(entry!.lastActivitySource, 'task_activity_ping')
  } finally {
    await db.close()
  }
})

test('classification = silent_in_progress when no evidence and no terminal observation', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-stalled'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat stalled', paths: ['/tmp/ws-heartbeat-stalled'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })
    const task = await makeInProgressTask(service, db, wsId, dev.id)

    setInProgressExecutionState(db, task.id, {
      inProgressSince: new Date(Date.now() - 600_000).toISOString(),
      firstWorkEvidenceAt: undefined,
      firstWorkEvidenceSource: undefined,
      lastActivityAt: undefined,
      lastActivitySource: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    if (!myWork.ok) throw new Error('workspaceMyWork failed')
    const stale = myWork.leadView?.staleInProgress ?? []
    const entry = stale.find((s) => s.id === task.id)
    assert.ok(entry)
    assert.equal(entry!.classification, 'silent_in_progress')
    assert.equal(entry!.terminalBindingStatus, undefined)
  } finally {
    await db.close()
  }
})

test('classification = alive_no_task_evidence when terminal binding is live but no task evidence', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-aliveno'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat alive-no-evidence', paths: ['/tmp/ws-heartbeat-aliveno'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'dev-live' })
    const task = await makeInProgressTask(service, db, wsId, dev.id)

    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: dev.id,
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0,
      paneTitle: 'codex-dev'
    })

    setInProgressExecutionState(db, task.id, {
      inProgressSince: new Date(Date.now() - 600_000).toISOString(),
      firstWorkEvidenceAt: undefined,
      firstWorkEvidenceSource: undefined,
      lastActivityAt: undefined,
      lastActivitySource: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    if (!myWork.ok) throw new Error('workspaceMyWork failed')
    const stale = myWork.leadView?.staleInProgress ?? []
    const entry = stale.find((s) => s.id === task.id)
    assert.ok(entry)
    assert.equal(entry!.classification, 'alive_no_task_evidence')
    assert.equal(entry!.terminalBindingStatus, 'live')
  } finally {
    await db.close()
  }
})

test('Gemini unknown-progress warning requests evidence without recommending interruption', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-gemini'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat Gemini', paths: ['/tmp/ws-heartbeat-gemini'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })
    const gemini = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: gemini.id, workspaceId: wsId, sessionId: 'gemini-live' })
    const task = await makeInProgressTask(service, db, wsId, gemini.id)

    setInProgressExecutionState(db, task.id, {
      inProgressSince: new Date(Date.now() - 600_000).toISOString(),
      firstWorkEvidenceAt: undefined,
      firstWorkEvidenceSource: undefined,
      lastActivityAt: undefined,
      lastActivitySource: undefined,
      staleInProgressAlertAt: undefined,
      staleInProgressAlertSince: undefined
    })

    const myWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(myWork.ok, true)
    if (!myWork.ok) throw new Error('workspaceMyWork failed')
    const entry = myWork.leadView?.staleInProgress.find((s) => s.id === task.id)
    assert.ok(entry)
    assert.equal(entry!.classification, 'silent_in_progress')
    assert.match(entry!.recommendedAction || '', /progress is unknown/)
    assert.doesNotMatch(entry!.recommendedAction || '', /Esc|Ctrl-C|\/compress/)
    assert.equal(entry!.recoveryDisabled, true)

    const history = service.listChannelHistory(`workspace/${wsId}/instructions`, 20)
    const alert = history.find((row) => row.metadata?.kind === 'stale_in_progress' && row.metadata?.taskId === task.id)
    assert.ok(alert)
    assert.equal(alert!.metadata?.recoveryDisabled, true)
    assert.match(String(alert!.metadata?.recommendedAction || ''), /progress is unknown/)
  } finally {
    await db.close()
  }
})

test('heartbeat note + phase are truncated to 240 chars', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-trunc'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat trunc', paths: ['/tmp/ws-heartbeat-trunc'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const task = await makeInProgressTask(service, db, wsId, dev.id)

    const longNote = 'x'.repeat(500)
    const longPhase = 'y'.repeat(500)
    const result = service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: dev.id,
      phase: longPhase,
      note: longNote
    })
    assert.equal(result.ok, true)
    const stored = await service.getTaskByIdAsync(task.id)
    const execution = (stored!.metadata?.execution as Record<string, unknown> | undefined) ?? {}
    assert.equal((execution.lastActivityNote as string).length, 240)
    assert.equal((execution.lastActivityPhase as string).length, 240)
  } finally {
    await db.close()
  }
})

test('post-restart replacement agent claims task and updates assignment metadata consistently', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-heartbeat-recovery'
    service.upsertWorkspace({ id: wsId, title: 'Heartbeat recovery', paths: ['/tmp/ws-heartbeat-recovery'] })

    // Register stale agent 1 and start session (which will become stale/dead)
    const staleDev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: staleDev.id, workspaceId: wsId, sessionId: 'stale-session' })

    // Create a task pre-assigned to staleDev
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stale assignment recovery task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: staleDev.id,
        routing: {
          assignedAgentId: staleDev.id,
          implementationAssignedAgentId: staleDev.id
        }
      }
    })

    // Now, simulation: staleDev session is gone / stale (we simulate this by updating its session's updatedAt timestamp to way in the past)
    const staleTime = new Date(Date.now() - 3600 * 1000).toISOString()
    db.raw().prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(staleTime, 'stale-session')

    // Register the new replacement agent
    const newDev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: newDev.id, workspaceId: wsId, sessionId: 'new-session' })

    // The new agent claims the task from ready -> in_progress
    const updated = service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgentId: newDev.id,
      actorAgent: 'codex'
    })

    // Check that assignedAgentId, implementationAssignedAgentId, and lastImplementerAgentId are updated to newDev.id
    assert.equal(updated.metadata?.assignedAgentId, newDev.id)
    const routing = updated.metadata?.routing as Record<string, unknown> | undefined
    assert.equal(routing?.assignedAgentId, newDev.id)
    assert.equal(routing?.implementationAssignedAgentId, newDev.id)
    assert.equal(updated.metadata?.lastImplementerAgentId, newDev.id)

    // Now, test task_activity_ping accepts the new actor and records heartbeat
    const pingResult = service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: newDev.id,
      phase: 'testing recovery'
    })

    assert.equal(pingResult.ok, true)
    assert.equal(pingResult.actorAgentId, newDev.id)

    const stored = await service.getTaskByIdAsync(task.id)
    assert.ok(stored)
    assert.equal(stored!.metadata?.assignedAgentId, newDev.id)
  } finally {
    await db.close()
  }
})

test('task_activity_ping auto-remediates stale assignment metadata if prior actor is dead', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-ping-remediation'
    service.upsertWorkspace({ id: wsId, title: 'Ping remediation', paths: ['/tmp/ws-ping-remediation'] })

    // Register stale agent and start a session that will be stale
    const staleDev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: staleDev.id, workspaceId: wsId, sessionId: 'stale-session-ping' })

    // Register new dev upfront to avoid triggering watchdog during heartbeat test
    const newDev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: newDev.id, workspaceId: wsId, sessionId: 'new-session-ping' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Remediation task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: staleDev.id,
        routing: {
          assignedAgentId: staleDev.id,
          implementationAssignedAgentId: staleDev.id
        }
      }
    })

    // Move to in_progress but keep assigned to stale agent (simulating the pre-bug condition)
    db.raw().prepare(`UPDATE tasks SET status = 'in_progress' WHERE id = ?`).run(task.id)
    service['invalidateCaches'](wsId)

    // Make the session stale
    const staleTime = new Date(Date.now() - 3600 * 1000).toISOString()
    db.raw().prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(staleTime, 'stale-session-ping')

    // Call recordTaskActivityHeartbeat as new dev.
    // This has actor mismatch but staleDev is dead, so it should auto-remediate.
    const pingResult = service.recordTaskActivityHeartbeat({
      workspaceId: wsId,
      taskId: task.id,
      actorAgentId: newDev.id,
      phase: 'remediation test'
    })

    assert.equal(pingResult.ok, true)
    assert.equal(pingResult.actorAgentId, newDev.id)

    // Check that task is now assigned to newDev
    const stored = await service.getTaskByIdAsync(task.id)
    assert.ok(stored)
    assert.equal(stored!.metadata?.assignedAgentId, newDev.id)
    const routing = stored!.metadata?.routing as Record<string, unknown> | undefined
    assert.equal(routing?.assignedAgentId, newDev.id)
    assert.equal(routing?.implementationAssignedAgentId, newDev.id)
    assert.equal(stored!.metadata?.lastImplementerAgentId, newDev.id)
  } finally {
    await db.close()
  }
})

test('pending stale alert is retried on the next workspace check-in after publish failure', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-alert-retry'
    service.upsertWorkspace({ id: wsId, title: 'Alert retry', paths: ['/tmp/ws-alert-retry'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'alert-lead' })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'alert-dev' })
    const task = await makeInProgressTask(service, db, wsId, dev.id)
    setInProgressExecutionState(db, task.id, { inProgressSince: new Date(Date.now() - 300_000).toISOString(), firstWorkEvidenceAt: undefined, lastActivityAt: undefined })
    const original = service.addMessageAsync.bind(service)
    let failed = false
    ;(service as any).addMessageAsync = async (input: any) => {
      if (!failed && input.metadata?.kind === 'stale_in_progress') { failed = true; throw new Error('publish failed') }
      return original(input)
    }
    await assert.rejects(service.workspaceMyWork(wsId, lead.id), /publish failed/)
    const pending = await service.getTaskByIdAsync(task.id)
    assert.equal((pending?.metadata?.execution as any).staleInProgressAlertDelivery.state, 'pending')
    const work = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(work.ok, true)
    const delivered = await service.getTaskByIdAsync(task.id)
    assert.equal((delivered?.metadata?.execution as any).staleInProgressAlertDelivery.state, 'delivered')
  } finally { await db.close() }
})

test('a stale-alert snapshot conflict does not prevent workspace check-in', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-alert-conflict'
    service.upsertWorkspace({ id: wsId, title: 'Alert conflict', paths: ['/tmp/ws-alert-conflict'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'conflict-lead' })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'conflict-dev' })
    const task = await makeInProgressTask(service, db, wsId, dev.id)
    setInProgressExecutionState(db, task.id, { inProgressSince: new Date(Date.now() - 300_000).toISOString(), firstWorkEvidenceAt: undefined, lastActivityAt: undefined })
    let attempts = 0
    ;(service as any).alertStaleInProgressAsync = async () => { attempts++; throw new TaskUpdateConflictError(task.id) }
    const work = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(attempts, 1)
    assert.equal(work.ok, true)
  } finally { await db.close() }
})
