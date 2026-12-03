import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { evaluateSessionWatchdog } from '../src/terminal/session-watchdog.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { partialServiceOptions } from './support/service-options.js'
import { claudeComposerCapture, createPaneCaptureStub } from './support/pane-capture-stub.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

function setExecutionState(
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

async function makeService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    dataDir: testFixtureRoot()
  }))
  return { db, service }
}

async function makeServiceWithTmuxRunner(tmuxRunner: TmuxRunner) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const verifiedRunner: TmuxRunner = (args) => {
    const result = provider.merge(args, tmuxRunner(args) as { status: number; stdout: string; stderr: string })
    if (result.status === 0 && !result.stdout.trim() && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { ...result, stdout: 'claude\n' }
    }
    return result
  }
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    dataDir: testFixtureRoot(),
    tmuxRunner: verifiedRunner,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader
  }))
  return { db, service, provider }
}

async function makeActiveTask(
  service: MemoryService,
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  workspaceId: string,
  agentId: string,
  title = 'Watchdog task',
  executionOverrides: {
    firstWorkEvidenceAt?: string
    lastActivityAt?: string
    inProgressSince?: string
  } = {}
) {
  const task = service.createTask({
    listId: `work::workspace-${workspaceId}`,
    title,
    status: 'ready',
    metadata: {
      workspaceId,
      assignedAgentId: agentId,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['Detect stalled session'],
      testPlan: ['Run session watchdog tests']
    }
  })
  service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: agentId, actorAgent: 'antigravity' })
  setExecutionState(db, task.id, {
    inProgressSince: executionOverrides.inProgressSince ?? new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    firstWorkEvidenceAt: executionOverrides.firstWorkEvidenceAt,
    lastActivityAt: executionOverrides.lastActivityAt
  })
  return task
}

test('pure watchdog flags Gemini thinking as warning-only manual recovery', () => {
  const nowMs = Date.now()
  const result = evaluateSessionWatchdog({
    agentId: 'antigravity-1',
    family: 'antigravity',
    activityState: 'active',
    activityReason: 'thinking',
    binding: { status: 'live', lastHeartbeatAt: new Date(nowMs - 5_000).toISOString() },
    task: {
      id: 'task-1',
      title: 'Long task',
      status: 'in_progress',
      inProgressSince: new Date(nowMs - 30 * 60 * 1000).toISOString()
    },
    nowMs,
    stallMs: 10 * 60 * 1000
  })

  assert.equal(result.status, 'stalled')
  assert.equal(result.shouldAlert, true)
  assert.equal(result.actionExecuted, false)
  assert.match(result.recommendation, /Esc\/Ctrl-C/)
  assert.match(result.recommendation, /\/compress/)
})

test('pure watchdog does not alert when recent useful task activity exists', () => {
  const nowMs = Date.now()
  const result = evaluateSessionWatchdog({
    agentId: 'codex-1',
    family: 'codex',
    binding: { status: 'live', lastHeartbeatAt: new Date(nowMs - 5_000).toISOString() },
    task: {
      id: 'task-1',
      title: 'Active task',
      status: 'in_progress',
      inProgressSince: new Date(nowMs - 30 * 60 * 1000).toISOString(),
      lastActivityAt: new Date(nowMs - 60_000).toISOString()
    },
    nowMs,
    stallMs: 10 * 60 * 1000
  })

  assert.equal(result.status, 'ok')
  assert.equal(result.shouldAlert, false)
})

test('pure watchdog uses firstWorkEvidenceAt for staleness when lastActivityAt is missing', () => {
  const nowMs = Date.now()
  const result = evaluateSessionWatchdog({
    agentId: 'codex-2',
    family: 'codex',
    binding: { status: 'live', lastHeartbeatAt: new Date(nowMs - 5_000).toISOString() },
    task: {
      id: 'task-2',
      title: 'Fresh evidence',
      status: 'in_progress',
      inProgressSince: new Date(nowMs - 30 * 60 * 1000).toISOString(),
      firstWorkEvidenceAt: new Date(nowMs - 5 * 60 * 1000).toISOString()
    },
    nowMs,
    stallMs: 10 * 60 * 1000
  })

  assert.equal(result.status, 'ok')
  assert.equal(result.shouldAlert, false)
})

test('pure watchdog does not consider missing lastActivityAt as evidence when firstWorkEvidenceAt is stale', () => {
  const nowMs = Date.now()
  const result = evaluateSessionWatchdog({
    agentId: 'codex-3',
    family: 'codex',
    binding: { status: 'live', lastHeartbeatAt: new Date(nowMs - 5_000).toISOString() },
    task: {
      id: 'task-3',
      title: 'Stale evidence',
      status: 'in_progress',
      inProgressSince: new Date(nowMs - 30 * 60 * 1000).toISOString(),
      firstWorkEvidenceAt: new Date(nowMs - 15 * 60 * 1000).toISOString()
    },
    nowMs,
    stallMs: 10 * 60 * 1000
  })

  assert.equal(result.status, 'stalled')
  assert.equal(result.shouldAlert, true)
  assert.match(result.recommendation, /inspect the Codex terminal/)
})

test('service watchdog records Gemini stall metadata and instruction without executing recovery', async () => {
  const { db, service } = await makeService()
  try {
    const workspaceId = 'ws-watchdog-gemini'
    service.upsertWorkspace({ id: workspaceId, title: 'Watchdog Gemini', paths: ['/tmp/ws-watchdog-gemini'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'antigravity',
      roles: ['dev'],
      metadata: { activityState: 'active', activityReason: 'thinking' }
    })
    await service.createTerminalBinding({ workspaceId, agentId: agent.id, tmuxSessionName: 'tns-watchdog' })
    const task = await makeActiveTask(service, db, workspaceId, agent.id, 'Gemini stuck task')

    const results = await service.evaluateSessionWatchdogAlerts(workspaceId, {
      nowMs: Date.now(),
      stallMs: 10 * 60 * 1000
    })
    const result = results.find((entry) => entry.agentId === agent.id)
    assert.ok(result)
    assert.equal(result!.status, 'stalled')
    assert.equal(result!.actionExecuted, false)

    const storedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    const watchdog = storedAgent?.metadata?.sessionWatchdog as Record<string, unknown> | undefined
    assert.equal(watchdog?.warningOnly, true)
    assert.equal(watchdog?.actionExecuted, false)
    assert.equal(watchdog?.taskId, task.id)
    assert.match(String(watchdog?.recommendation), /\/compress/)

    const message = db.raw().prepare(`
      SELECT content, metadata_json as metadataJson
      FROM messages
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(`workspace/${workspaceId}/instructions`) as { content: string; metadataJson: string }
    assert.match(message.content, /Gemini stuck task/)
    const metadata = JSON.parse(message.metadataJson)
    assert.equal(metadata.kind, 'session_watchdog')
    assert.equal(metadata.actionExecuted, false)
  } finally {
    await db.close()
  }
})

// Regression for finding d8914d5a: a warning-only watchdog left a stalled active-status agent
// stopped until the operator manually typed c, because nothing besides a human noticing the
// alert ever nudged it again. When the stalled agent has a resolvable terminal binding, the
// watchdog must now attempt one bounded resume wake before falling back to a pure warning.
test('service watchdog sends a bounded resume wake when the stalled agent has a resolvable terminal binding', async () => {
  const calls: string[][] = []
  // The stalled agent runs Claude Code, so its pane renders Claude's composer (4965d4c5).
  const capturePane = createPaneCaptureStub({ claudeTargets: true })
  let pasteSeen = false
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'set-buffer') capturePane(args) // the emulated pane learns the prompt it will show
    if (args[0] === 'paste-buffer') pasteSeen = true
    // tmux reports a pane out of copy mode as 0; a Claude wake reads it before paste and Enter.
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return { status: 0, stdout: '0\n', stderr: '' }
    // Once the wake is pasted, delivery is verified against the pane's reaction, which a static
    // capture can never show.
    const emulated = pasteSeen ? capturePane(args) : null
    if (emulated) return emulated
    if (args[0] === 'capture-pane') return { status: 0, stdout: claudeComposerCapture(['❯ '], ['agent ready', '']), stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service, provider } = await makeServiceWithTmuxRunner(runner)
  try {
    const workspaceId = 'ws-watchdog-resume'
    service.upsertWorkspace({ id: workspaceId, title: 'Watchdog Resume', paths: ['/tmp/ws-watchdog-resume'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-watchdog-resume',
      metadata: { activityState: 'active', activityReason: 'thinking' }
    })
    provider.declare({ id: '%900001', session: 'tns-watchdog-resume', window: 0, index: 1, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'sess-watchdog-resume',
      tmuxSessionName: 'tns-watchdog-resume',
      primaryWindowIndex: 0,
      primaryPaneId: '%900001'
    })
    await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      sessionId: 'sess-watchdog-resume',
      tmuxSessionName: 'tns-watchdog-resume',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    const task = await makeActiveTask(service, db, workspaceId, agent.id, 'Stalled resumable task')
    calls.length = 0

    const results = await service.evaluateSessionWatchdogAlerts(workspaceId, {
      nowMs: Date.now(),
      stallMs: 10 * 60 * 1000
    })
    const result = results.find((entry) => entry.agentId === agent.id)
    assert.ok(result)
    assert.equal(result!.status, 'stalled')

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'a resolvable binding must receive one bounded resume wake')

    const storedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    const watchdog = storedAgent?.metadata?.sessionWatchdog as Record<string, unknown> | undefined
    assert.equal(watchdog?.actionExecuted, true)
    assert.equal(watchdog?.warningOnly, false)
    assert.equal(watchdog?.taskId, task.id)

    const message = db.raw().prepare(`
      SELECT content, metadata_json as metadataJson
      FROM messages
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(`workspace/${workspaceId}/instructions`) as { content: string; metadataJson: string }
    assert.match(message.content, /Sent one bounded resume wake/)
    const metadata = JSON.parse(message.metadataJson)
    assert.equal(metadata.actionExecuted, true)
  } finally {
    await db.close()
  }
})

test('service watchdog is safe when an active task has no terminal binding', async () => {
  const { db, service } = await makeService()
  try {
    const workspaceId = 'ws-watchdog-no-binding'
    service.upsertWorkspace({ id: workspaceId, title: 'No Binding', paths: ['/tmp/ws-watchdog-no-binding'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'antigravity',
      roles: ['dev'],
      metadata: { activityState: 'active', activityReason: 'thinking' }
    })
    await makeActiveTask(service, db, workspaceId, agent.id)

    const results = await service.evaluateSessionWatchdogAlerts(workspaceId)
    const result = results.find((entry) => entry.agentId === agent.id)
    assert.ok(result)
    assert.equal(result!.status, 'stalled')
    assert.match(result!.recommendation, /terminal binding|reattach/)
    assert.doesNotMatch(result!.recommendation, /Esc\/Ctrl-C|\/compress/)
    assert.equal(result!.actionExecuted, false)
  } finally {
    await db.close()
  }
})

test('service watchdog warns when active task has transport-dead terminal binding', async () => {
  const { db, service } = await makeService()
  try {
    const workspaceId = 'ws-watchdog-transport-dead'
    service.upsertWorkspace({ id: workspaceId, title: 'Transport dead', paths: ['/tmp/ws-watchdog-transport-dead'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { activityState: 'active', activityReason: 'editing' }
    })
    const binding = await service.createTerminalBinding({ workspaceId, agentId: agent.id })
    db.raw().prepare(`UPDATE terminal_bindings SET status = 'transport_dead', last_heartbeat_at = NULL WHERE id = ?`).run(binding.id)
    await makeActiveTask(service, db, workspaceId, agent.id)

    const results = await service.evaluateSessionWatchdogAlerts(workspaceId, {
      nowMs: Date.now(),
      stallMs: 10 * 60 * 1000
    })
    const result = results.find((entry) => entry.agentId === agent.id)
    assert.ok(result)
    assert.equal(result!.status, 'stalled')
    assert.equal(result!.shouldAlert, true)
    assert.match(result!.recommendation, /transport|reattach the Codex terminal session/)
    assert.equal(result!.actionExecuted, false)
  } finally {
    await db.close()
  }
})

test('service watchdog uses firstWorkEvidenceAt when lastActivityAt is missing', async () => {
  const { db, service } = await makeService()
  try {
    const workspaceId = 'ws-watchdog-first-work-evidence'
    service.upsertWorkspace({ id: workspaceId, title: 'First work evidence', paths: ['/tmp/ws-watchdog-first-work-evidence'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { activityState: 'active', activityReason: 'working' }
    })
    await service.createTerminalBinding({ workspaceId, agentId: agent.id })
    await makeActiveTask(service, db, workspaceId, agent.id, 'Active task with fresh first work evidence', {
      inProgressSince: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
      firstWorkEvidenceAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      lastActivityAt: undefined
    })

    const results = await service.evaluateSessionWatchdogAlerts(workspaceId, {
      nowMs: Date.now(),
      stallMs: 10 * 60 * 1000
    })
    const result = results.find((entry) => entry.agentId === agent.id)
    assert.ok(result)
    assert.equal(result!.status, 'ok')
    assert.equal(result!.shouldAlert, false)
  } finally {
    await db.close()
  }
})

test('service watchdog rate limits repeated alerts', async () => {
  const { db, service } = await makeService()
  try {
    const workspaceId = 'ws-watchdog-rate-limit'
    service.upsertWorkspace({ id: workspaceId, title: 'Rate Limit', paths: ['/tmp/ws-watchdog-rate-limit'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'antigravity',
      roles: ['dev'],
      metadata: { activityState: 'active', activityReason: 'thinking' }
    })
    await service.createTerminalBinding({ workspaceId, agentId: agent.id })
    await makeActiveTask(service, db, workspaceId, agent.id)

    const nowMs = Date.now()
    const first = await service.evaluateSessionWatchdogAlerts(workspaceId, {
      nowMs,
      stallMs: 10 * 60 * 1000,
      alertCooldownMs: 10 * 60 * 1000
    })
    assert.equal(first.find((entry) => entry.agentId === agent.id)?.shouldAlert, true)

    const second = await service.evaluateSessionWatchdogAlerts(workspaceId, {
      nowMs: nowMs + 60_000,
      stallMs: 10 * 60 * 1000,
      alertCooldownMs: 10 * 60 * 1000
    })
    const repeated = second.find((entry) => entry.agentId === agent.id)
    assert.equal(repeated?.status, 'stalled')
    assert.equal(repeated?.shouldAlert, false)
    assert.equal(repeated?.rateLimited, true)

    const count = db.raw().prepare(`
      SELECT COUNT(*) as count
      FROM messages
      WHERE session_id = ? AND json_extract(metadata_json, '$.kind') = 'session_watchdog'
    `).get(`workspace/${workspaceId}/instructions`) as { count: number }
    assert.equal(count.count, 1)
  } finally {
    await db.close()
  }
})
