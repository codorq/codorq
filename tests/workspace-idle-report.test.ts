import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, rmSync, existsSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService, getAgentDispatchDiagnostics } from '../src/core/service.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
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

const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), 'codorq-idle-report-'))

async function newService(opts: { tmuxRunner?: TmuxRunner } = {}) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const configuredRunner = opts.tmuxRunner
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    dataDir: TEST_DATA_DIR,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: configuredRunner ? (args) => provider.merge(args, configuredRunner(args)) : ((args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      throw new Error('tmux disabled in workspace idle report tests')
    })
  })
  return { db, service, provider }
}

function paneRunner(panes: Array<{
  paneId: string
  session: string
  window: number
  pane: number
  title?: string
  path?: string
}>): TmuxRunner {
  return (args) => {
    if (args[0] === 'list-panes' && args.includes('-a')) {
      return {
        status: 0,
        stdout: panes
          .map((pane) => `${pane.paneId}\t${pane.session}\t${pane.window}\t${pane.pane}\t${pane.title || ''}\t${pane.path || '/tmp/ws'}`)
          .join('\n'),
        stderr: ''
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

test('workspaceIdleReport returns idle agents, actionable buckets, and status-derived pairings', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-report-1'
    service.upsertWorkspace({ id: wsId, title: 'Idle Report', paths: ['/tmp/ws-idle-report-1'] })

    const busyDev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], metadata: { nonTerminal: true } })
    const idleDev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], metadata: { nonTerminal: true } })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'], metadata: { nonTerminal: true } })
    const sameFamilyReviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer'], metadata: { nonTerminal: true } })
    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['qa'], metadata: { nonTerminal: true } })

    await service.startRuntimeSessionAsync({ agentId: busyDev.id, workspaceId: wsId, sessionId: 'busy-dev-live' })
    await service.startRuntimeSessionAsync({ agentId: idleDev.id, workspaceId: wsId, sessionId: 'idle-dev-live' })
    await service.startRuntimeSessionAsync({ agentId: reviewer.id, workspaceId: wsId, sessionId: 'reviewer-live' })
    await service.startRuntimeSessionAsync({ agentId: sameFamilyReviewer.id, workspaceId: wsId, sessionId: 'same-family-reviewer-live' })
    await service.startRuntimeSessionAsync({ agentId: qa.id, workspaceId: wsId, sessionId: 'qa-live' })

    const readyTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Ready implementation',
      status: 'ready',
      priority: 3,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev', 'reviewer', 'qa'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    const reviewTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review gemini work',
      status: 'ready',
      priority: 1,
      ownerAgent: 'claude',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev', 'reviewer', 'qa'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    const qaTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'QA reviewed work',
      status: 'ready',
      priority: 1,
      ownerAgent: 'claude',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev', 'reviewer', 'qa'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    const busyTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Busy implementation',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: busyDev.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: reviewTask.id, status: 'in_progress', actorAgentId: busyDev.id, actorAgent: 'codex' })
    service.updateTask({ id: reviewTask.id, status: 'ready_for_review', actorAgentId: busyDev.id, actorAgent: 'codex' })
    service.updateTask({ id: qaTask.id, status: 'in_progress', actorAgentId: busyDev.id, actorAgent: 'codex' })
    service.updateTask({ id: qaTask.id, status: 'ready_for_review', actorAgentId: busyDev.id, actorAgent: 'codex' })
    service.updateTask({
      id: qaTask.id,
      status: 'review_in_progress',
      actorAgentId: reviewer.id,
      actorAgent: 'claude',
      metadata: { assignedAgentId: reviewer.id }
    })
    service.updateTask({ id: qaTask.id, status: 'ready_for_qa', actorAgentId: reviewer.id, actorAgent: 'claude' })
    service.updateTask({ id: busyTask.id, status: 'in_progress', actorAgentId: busyDev.id, actorAgent: 'codex' })

    const report = await service.workspaceIdleReport(wsId)
    const idleIds = new Set(report.idleAgents.map((agent) => agent.id))
    assert.equal(idleIds.has(busyDev.id), false)
    assert.equal(idleIds.has(idleDev.id), true)
    assert.equal(idleIds.has(reviewer.id), true)
    assert.equal(idleIds.has(sameFamilyReviewer.id), true)
    assert.equal(idleIds.has(qa.id), true)

    assert.equal(report.actionableTasks.ready.some((task) => task.id === readyTask.id), true)
    assert.equal(report.actionableTasks.ready_for_review.some((task) => task.id === reviewTask.id), true)
    assert.equal(report.actionableTasks.ready_for_qa.some((task) => task.id === qaTask.id), true)
    assert.equal(report.actionableTasks.ready_for_review[0].requiredRoles.includes('reviewer'), true)

    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === reviewer.id && pairing.taskId === reviewTask.id),
      true
    )
    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === sameFamilyReviewer.id && pairing.taskId === reviewTask.id),
      true
    )
    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === qa.id && pairing.taskId === qaTask.id),
      true
    )
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport pairs a live idle QA/reviewer agent with its own assigned downstream task instead of reporting depleted backlog', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-report-assigned-downstream'
    service.upsertWorkspace({ id: wsId, title: 'Assigned Downstream', paths: ['/tmp/ws-idle-report-assigned-downstream'] })

    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'], metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ agentId: qa.id, workspaceId: wsId, sessionId: 'qa-live' })

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], metadata: { nonTerminal: true } })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'], metadata: { nonTerminal: true } })

    const qaTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Assigned QA downstream task',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev', 'reviewer', 'qa'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: qaTask.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })
    service.updateTask({ id: qaTask.id, status: 'ready_for_review', actorAgentId: dev.id, actorAgent: 'codex' })
    service.updateTask({
      id: qaTask.id,
      status: 'review_in_progress',
      actorAgentId: reviewer.id,
      actorAgent: 'codex',
      metadata: { assignedAgentId: reviewer.id }
    })
    service.updateTask({
      id: qaTask.id,
      status: 'ready_for_qa',
      actorAgentId: reviewer.id,
      actorAgent: 'codex',
      metadata: { assignedAgentId: qa.id }
    })

    const report = await service.workspaceIdleReport(wsId)
    const idleIds = new Set(report.idleAgents.map((agent) => agent.id))
    assert.equal(idleIds.has(qa.id), true, 'the assigned qa agent is idle, not occupied')

    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === qa.id && pairing.taskId === qaTask.id),
      true,
      'the idle qa agent is paired with its own assigned downstream task'
    )
    assert.ok(report.leadAction)
    assert.equal(
      report.leadAction.reasons.some((reason) => reason.includes('no executable scheduler-wake task')),
      false,
      'assigned downstream work owned by a live idle agent must not read as a depleted executable backlog'
    )
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport surfaces assigned-to-non-live-agent lead attention', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-report-assigned-non-live'
    service.upsertWorkspace({ id: wsId, title: 'Assigned Non Live', paths: ['/tmp/ws-idle-report-assigned-non-live'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'assigned-non-live-session' })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Pinned to missing assignee',
      status: 'ready',
      priority: 0,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service['db'].prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?").run(dev.id)
    service['db'].prepare("UPDATE sessions SET status = 'detached', updated_at = datetime('now', '-70 seconds') WHERE id = ?").run('assigned-non-live-session')

    const report = await service.workspaceIdleReport(wsId)

    assert.equal(report.leadAction?.stalled, true)
    assert.ok(
      report.leadAction?.reasons.some((reason) =>
        reason.includes('Assigned-to-non-live-agent') &&
        reason.includes('Pinned to missing assignee') &&
        reason.includes(dev.displayName)
      ),
      'lead attention names the task and non-live assignee display name'
    )
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport exposes recent wake delivery counts and skip reasons', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-report-wake-delivery'
    service.upsertWorkspace({ id: wsId, title: 'Wake Delivery', paths: ['/tmp/ws-idle-report-wake-delivery'] })
    const sentAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], metadata: { displayName: 'cx-wake-sent' } })
    const skippedAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer'], metadata: { displayName: 'cl-wake-skip' } })

    await (service as any).recordSchedulerWakeAsync({
      workspaceId: wsId,
      kind: 'sent',
      title: 'Sent wake task',
      agent: sentAgent,
      target: 'tns-codorq:0.1',
      reason: 'idle_tick',
      taskId: 'task-sent'
    })
    await (service as any).recordSchedulerWakeAsync({
      workspaceId: wsId,
      kind: 'skipped',
      title: 'Skipped wake task',
      agent: skippedAgent,
      target: 'tns-codorq:0.2',
      reason: 'no-terminal-control: not dispatchable: duplicate_identity (duplicate active identity)',
      taskId: 'task-skipped'
    })

    const report = await service.workspaceIdleReport(wsId)

    assert.equal(report.wakeDelivery?.attempted, 2)
    assert.equal(report.wakeDelivery?.sent, 1)
    assert.equal(report.wakeDelivery?.skipped, 1)
    assert.equal(report.wakeDelivery?.reasonCodes.duplicate_identity, 1)
    assert.ok(report.wakeDelivery?.targetDisplayNames.includes(sentAgent.displayName))
    assert.ok(report.wakeDelivery?.targetDisplayNames.includes(skippedAgent.displayName))
  } finally {
    await db.close()
  }
})

test('resolveAgentForPaneEvidenceAsync refuses binding recovery that disagrees with pane self-report', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-pane-self-report-conflict'
    const stateDir = join(TEST_DATA_DIR, 'channel-state')
    rmSync(stateDir, { recursive: true, force: true })
    mkdirSync(stateDir, { recursive: true })
    service.upsertWorkspace({ id: wsId, title: 'Pane self-report conflict', paths: ['/tmp/ws-pane-self-report-conflict'] })
    const now = new Date().toISOString()
    const bindingAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const selfReportedAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: bindingAgent.id, workspaceId: wsId, sessionId: 'binding-session' })
    await service.startRuntimeSessionAsync({ agentId: selfReportedAgent.id, workspaceId: wsId, sessionId: 'self-report-session' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-conflicted-pane', wsId, bindingAgent.id, 'binding-session', 'tns-tmux-session', 0, 3, 'live', now, now)
    writeFileSync(join(stateDir, 'codex-self-report-conflict.json'), JSON.stringify({
      agentId: selfReportedAgent.id,
      workspaceId: wsId,
      sessionId: 'self-report-session',
      tmuxPane: 'tns-tmux-session:0.3',
      watchPid: process.pid
    }))

    const resolved = await service.resolveAgentForPaneEvidenceAsync({
      workspaceId: wsId,
      family: 'codex',
      tmuxSessionName: 'tns-tmux-session',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 3
    })

    assert.equal(resolved.ok, false)
    assert.equal(resolved.reason, 'ambiguous_pane_evidence')
    assert.deepEqual(resolved.ambiguousAgentIds, [bindingAgent.id, selfReportedAgent.id].sort())
  } finally {
    db.close()
  }
})

test('workspaceIdleReport marks duplicate operator-facing labels non-dispatchable even when display names differ', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-duplicate-operator-label'
    const stateDir = join(TEST_DATA_DIR, 'channel-state')
    rmSync(stateDir, { recursive: true, force: true })
    mkdirSync(stateDir, { recursive: true })
    service.upsertWorkspace({ id: wsId, title: 'Duplicate operator label', paths: ['/tmp/ws-duplicate-operator-label'] })
    const now = new Date().toISOString()
    const first = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const second = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: first.id, workspaceId: wsId, sessionId: 'label-session-1' })
    await service.startRuntimeSessionAsync({ agentId: second.id, workspaceId: wsId, sessionId: 'label-session-2' })
    service['db'].prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ operatorCallsign: 'cl-shared', operatorLabel: 'cl-shared' }), first.id)
    service['db'].prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ operatorCallsign: 'cl-shared', operatorLabel: 'cl-shared' }), second.id)
    writeFileSync(join(stateDir, 'label-session-1.json'), JSON.stringify({
      agentId: first.id,
      workspaceId: wsId,
      sessionId: 'label-session-1',
      tmuxPane: '%900021',
      watchPid: process.pid
    }))
    writeFileSync(join(stateDir, 'label-session-2.json'), JSON.stringify({
      agentId: second.id,
      workspaceId: wsId,
      sessionId: 'label-session-2',
      tmuxPane: '%900022',
      watchPid: process.pid
    }))
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'bind-label-1', wsId, first.id, 'label-session-1', 'tns-tmux-session', 0, 21, 'live', now, now,
      'bind-label-2', wsId, second.id, 'label-session-2', 'tns-tmux-session', 0, 22, 'live', now, now
    )

    const report = await service.workspaceIdleReport(wsId)
    assert.ok(report.nonDispatchableDiagnostics)
    const duplicateDiagnostics = report.nonDispatchableDiagnostics.filter((diag: any) =>
      [first.id, second.id].includes(diag.agentId) && diag.reason === 'duplicate_identity'
    )

    assert.equal(duplicateDiagnostics.length, 2)
    assert.ok(duplicateDiagnostics.every((diag: any) => String(diag.details).includes('cl-shared')))
    assert.ok(!report.idleAgents.some((agent: any) => [first.id, second.id].includes(agent.id)))
  } finally {
    db.close()
  }
})

test('workspaceIdleReport ignores expired duplicate labels after rotate unregister', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-expired-duplicate-label'
    service.upsertWorkspace({ id: wsId, title: 'Expired duplicate label', paths: ['/tmp/ws-expired-duplicate-label'] })
    const prior = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { nonTerminal: true }
    })
    const replacement = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { nonTerminal: true }
    })

    service['db'].prepare('UPDATE agent_instances SET display_name = ?, metadata_json = ? WHERE id = ?')
      .run('cx-samplesi-old', JSON.stringify({
        nonTerminal: true,
        operatorCallsign: 'cx-samplesi-beta',
        operatorLabel: 'cx-samplesi-beta'
      }), prior.id)
    service['db'].prepare('UPDATE agent_instances SET display_name = ?, metadata_json = ? WHERE id = ?')
      .run('cx-samplesi-18', JSON.stringify({
        nonTerminal: true,
        operatorCallsign: 'cx-samplesi-beta',
        operatorLabel: 'cx-samplesi-beta'
      }), replacement.id)

    await service.startRuntimeSessionAsync({ agentId: prior.id, workspaceId: wsId, sessionId: 'prior-session' })
    await service.startRuntimeSessionAsync({ agentId: replacement.id, workspaceId: wsId, sessionId: 'replacement-session' })
    assert.equal(service.unregisterAgentInstance(prior.id, 'rotate', replacement.id), true)

    const report = await service.workspaceIdleReport(wsId)
    assert.ok(report.nonDispatchableDiagnostics)
    const replacementDiag = report.nonDispatchableDiagnostics.find((diag: any) => diag.agentId === replacement.id)
    const priorDiag = report.nonDispatchableDiagnostics.find((diag: any) => diag.agentId === prior.id)
    assert.notEqual(replacementDiag?.reason, 'duplicate_identity', 'expired prior slot must not make replacement duplicate_identity')
    assert.equal(priorDiag?.reason, undefined, 'expired prior slot should not appear as an active dispatch diagnostic')
    assert.ok(report.idleAgents.some((agent: any) => agent.id === replacement.id), 'replacement remains dispatchable')

    const myWork = await service.workspaceMyWork(wsId, replacement.id)
    assert.equal(myWork.ok, true, 'workspace_my_work agrees that replacement is not duplicate-blocked')
  } finally {
    db.close()
  }
})

test('workspaceIdleReport ignores stale metadata operator labels when effective labels are unique', async () => {
  const { db, service, provider } = await newService()
  try {
    const wsId = 'ws-stale-operator-label'
    const stateDir = join(TEST_DATA_DIR, 'channel-state')
    rmSync(stateDir, { recursive: true, force: true })
    mkdirSync(stateDir, { recursive: true })
    service.upsertWorkspace({ id: wsId, title: 'Stale operator label', paths: ['/tmp/ws-stale-operator-label'] })
    const now = new Date().toISOString()
    const first = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const second = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })

    service['db'].prepare('UPDATE agent_instances SET display_name = ?, metadata_json = ? WHERE id = ?')
      .run('claude-stale-operator-label-10', JSON.stringify({
        logicalDisplayName: 'claude-stale-operator-label-10',
        operatorCallsign: 'cl-stale-10',
        operatorLabel: 'cl-stale-10'
      }), first.id)
    service['db'].prepare('UPDATE agent_instances SET display_name = ?, metadata_json = ? WHERE id = ?')
      .run('claude-stale-operator-label-11', JSON.stringify({
        logicalDisplayName: 'claude-stale-operator-label-11',
        operatorCallsign: 'cl-stale-10',
        operatorLabel: 'cl-stale-10'
      }), second.id)

    provider.declare({ id: '%900031', session: 'tns-tmux-session', window: 0, index: 31, family: 'claude' })
    provider.declare({ id: '%900032', session: 'tns-tmux-session', window: 0, index: 32, family: 'claude' })
    await service.startRuntimeSessionAsync({
      agentId: first.id,
      workspaceId: wsId,
      sessionId: 'stale-label-session-1',
      tmuxSessionName: 'tns-tmux-session',
      primaryWindowIndex: 0,
      primaryPaneId: '%900031'
    })
    await service.startRuntimeSessionAsync({
      agentId: second.id,
      workspaceId: wsId,
      sessionId: 'stale-label-session-2',
      tmuxSessionName: 'tns-tmux-session',
      primaryWindowIndex: 0,
      primaryPaneId: '%900032'
    })
    writeFileSync(join(stateDir, 'stale-label-session-1.json'), JSON.stringify({
      agentId: first.id,
      workspaceId: wsId,
      sessionId: 'stale-label-session-1',
      tmuxPane: '%900031',
      watchPid: process.pid
    }))
    writeFileSync(join(stateDir, 'stale-label-session-2.json'), JSON.stringify({
      agentId: second.id,
      workspaceId: wsId,
      sessionId: 'stale-label-session-2',
      tmuxPane: '%900032',
      watchPid: process.pid
    }))
    // Session start now materializes each declared pane's binding; these explicit rows replace them.
    service['db'].prepare(`
      INSERT OR REPLACE INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'bind-stale-label-1', wsId, first.id, 'stale-label-session-1', 'tns-tmux-session', 0, 31, 'live', now, now,
      'bind-stale-label-2', wsId, second.id, 'stale-label-session-2', 'tns-tmux-session', 0, 32, 'live', now, now
    )

    const report = await service.workspaceIdleReport(wsId)
    const idleIds = report.idleAgents.map((agent: any) => agent.id)
    assert.ok(report.nonDispatchableDiagnostics)
    const duplicateDiagnostics = report.nonDispatchableDiagnostics.filter((diag: any) =>
      [first.id, second.id].includes(diag.agentId) && diag.reason === 'duplicate_identity'
    )

    assert.equal(duplicateDiagnostics.length, 0)
    assert.ok(idleIds.includes(first.id))
    assert.ok(idleIds.includes(second.id))
  } finally {
    db.close()
  }
})

test('workspaceIdleReport handles stale, duplicate, missing binding, paused, and dead pane diagnostics correctly', async () => {
  const { db, service } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true })
  }

  try {
    const wsId = 'ws-diag-test-1'
    service.upsertWorkspace({ id: wsId, title: 'Diagnostics Workspace', paths: ['/tmp/ws-diag-test-1'] })

    // 1. Real idle bound agent (should be dispatchable/idle)
    const realAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: realAgent.id, workspaceId: wsId, sessionId: 'real-session' })
    const now = new Date().toISOString()
    // Create live terminal binding
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-real', wsId, realAgent.id, 'real-session', 'tns-tmux-session', 0, 1, 'live', now, now)
    // Create channel state file
    writeFileSync(join(stateDir, `claude-real-session.json`), JSON.stringify({
      agentId: realAgent.id,
      sessionId: 'real-session',
      tmuxPane: '%900001',
      watchPid: process.pid
    }))

    // 2. Paused agent
    const pausedAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { paused: true }
    })
    await service.startRuntimeSessionAsync({ agentId: pausedAgent.id, workspaceId: wsId, sessionId: 'paused-session' })

    // 3. Stale agent (no recent heartbeat)
    const staleAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: staleAgent.id, workspaceId: wsId, sessionId: 'stale-session', pid: process.pid })
    // Backdate lastHeartbeatAt
    const staleTime = new Date(Date.now() - 3600_000).toISOString()
    service['db'].prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?, updated_at = ?
      WHERE id = ?
    `).run(staleTime, staleTime, 'stale-session')
    service['db'].prepare(`
      UPDATE agent_instances
      SET updated_at = ?
      WHERE id = ?
    `).run(staleTime, staleAgent.id)

    // 4. Missing binding (active agent, no terminal binding row)
    const missingBindingAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    // Create channel state file
    writeFileSync(join(stateDir, `claude-missing-session.json`), JSON.stringify({
      agentId: missingBindingAgent.id,
      sessionId: 'missing-session',
      tmuxPane: '%900002',
      watchPid: process.pid
    }))

    // 5. Dead pane agent (valid binding, watchPid is dead)
    const deadPaneAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: deadPaneAgent.id, workspaceId: wsId, sessionId: 'dead-pane-session' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-dead', wsId, deadPaneAgent.id, 'dead-pane-session', 'tns-tmux-session', 0, 3, 'live', now, now)
    writeFileSync(join(stateDir, `claude-dead-pane-session.json`), JSON.stringify({
      agentId: deadPaneAgent.id,
      sessionId: 'dead-pane-session',
      tmuxPane: '%900003',
      watchPid: 999999 // Dead PID
    }))

    // 6. Duplicate identity (two active agents registered on the same physical pane)
    // Agent A (older heartbeat)
    const dupAgentA = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dupAgentA.id, workspaceId: wsId, sessionId: 'dup-session-a' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-dup-a', wsId, dupAgentA.id, 'dup-session-a', 'tns-tmux-session', 0, 4, 'live', now, now)
    writeFileSync(join(stateDir, `claude-dup-session-a.json`), JSON.stringify({
      agentId: dupAgentA.id,
      sessionId: 'dup-session-a',
      tmuxPane: '%900004',
      watchPid: process.pid
    }))
    // Backdate dupAgentA slightly so Agent B is newer
    const dupTime = new Date(Date.now() - 5000).toISOString()
    service['db'].prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?, updated_at = ?
      WHERE id = ?
    `).run(dupTime, dupTime, 'dup-session-a')
    service['db'].prepare(`
      UPDATE agent_instances
      SET updated_at = ?
      WHERE id = ?
    `).run(dupTime, dupAgentA.id)

    // Agent B (newer heartbeat)
    const dupAgentB = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dupAgentB.id, workspaceId: wsId, sessionId: 'dup-session-b' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-dup-b', wsId, dupAgentB.id, 'dup-session-b', 'tns-tmux-session', 0, 4, 'live', now, now)
    writeFileSync(join(stateDir, `claude-dup-session-b.json`), JSON.stringify({
      agentId: dupAgentB.id,
      sessionId: 'dup-session-b',
      tmuxPane: '%900004',
      watchPid: process.pid
    }))

    // 7. No current occupant confirmation (physical pane occupied by another agent session)
    const occupantAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: occupantAgent.id, workspaceId: wsId, sessionId: 'occupant-session' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-occupant', wsId, occupantAgent.id, 'occupant-session', 'tns-tmux-session', 0, 5, 'live', now, now)
    // Write channel state file claiming pane %900005 for occupantAgent but with mismatched session ID
    writeFileSync(join(stateDir, `claude-different-session.json`), JSON.stringify({
      agentId: occupantAgent.id,
      sessionId: 'different-session',
      tmuxPane: '%900005',
      watchPid: process.pid
    }))

    // 8. No work evidence after assignment
    const priorFailAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: priorFailAgent.id, workspaceId: wsId, sessionId: 'prior-fail-session' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-prior-fail', wsId, priorFailAgent.id, 'prior-fail-session', 'tns-tmux-session', 0, 6, 'live', now, now)
    writeFileSync(join(stateDir, `claude-prior-fail-session.json`), JSON.stringify({
      agentId: priorFailAgent.id,
      sessionId: 'prior-fail-session',
      tmuxPane: '%900006',
      watchPid: process.pid
    }))
    // Create a task that was recovered from priorFailAgent with no work evidence
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Recovered task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignmentRecoveredFrom: priorFailAgent.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })

    const report = await service.workspaceIdleReport(wsId)

    // Verify real idle bound agent is dispatchable and in idleAgents
    const idleIds = report.idleAgents.map(a => a.id)
    assert.ok(idleIds.includes(realAgent.id))
    assert.ok(idleIds.includes(dupAgentB.id)) // newer duplicate agent gets pane ownership

    // Verify diagnostics output
    const diags = report.nonDispatchableDiagnostics || []

    // 1. paused agent
    const pausedDiag = diags.find(d => d.agentId === pausedAgent.id)
    assert.equal(pausedDiag?.reason, 'paused')

    // 2. stale agent
    const staleDiag = diags.find(d => d.agentId === staleAgent.id)
    assert.equal(staleDiag?.reason, 'stale_identity')

    // 3. missing binding agent
    const missingDiag = diags.find(d => d.agentId === missingBindingAgent.id)
    assert.equal(missingDiag?.reason, 'missing_binding')

    // 4. dead pane agent — a live binding whose only process evidence is a dead watchPid on
    //    its own session is now expired outright by the bounded-expiry sweep, so it drops out
    //    of the roster entirely instead of lingering as a non-dispatchable 'dead_pane' entry.
    const activeIds = (await service.listActiveAgentInstancesAsync(wsId)).map(a => a.id)
    assert.equal(activeIds.includes(deadPaneAgent.id), false)
    assert.equal(idleIds.includes(deadPaneAgent.id), false)

    // 5. same-pane duplicate identity — idle-report does NOT auto-retire either agent;
    //    it surfaces dupAgentA as non-dispatchable with reason 'duplicate_identity'.
    //    The same-pane merge (which actually retires the loser) is triggered only by
    //    session_start with pane evidence or an explicit mergeLiveSamePaneDuplicatesAsync
    //    call, never by a read-only idle-report query.
    const dupDiag = diags.find(d => d.agentId === dupAgentA.id)
    assert.equal(dupDiag?.reason, 'duplicate_identity')
    // dupAgentA is still active in the DB — idle-report is read-only here
    const dupARow = service['db'].prepare(`
      SELECT status FROM agent_instances WHERE id = ?
    `).get(dupAgentA.id) as { status: string } | undefined
    assert.equal(dupARow?.status, 'active')
    // Verify that an explicit same-pane merge does retire the loser
    const merged = await service.mergeLiveSamePaneDuplicatesAsync(wsId)
    assert.ok(merged.length > 0, 'explicit merge should retire the older same-pane duplicate')
    const dupARowAfterMerge = service['db'].prepare(`
      SELECT status, metadata_json AS metadataJson FROM agent_instances WHERE id = ?
    `).get(dupAgentA.id) as { status: string; metadataJson: string | null } | undefined
    assert.equal(dupARowAfterMerge?.status, 'expired')
    assert.equal(JSON.parse(dupARowAfterMerge?.metadataJson || '{}').replacedByAgentId, dupAgentB.id)


    // 6. no current occupant confirmation agent
    const occupantDiag = diags.find(d => d.agentId === occupantAgent.id)
    assert.equal(occupantDiag?.reason, 'no_current_occupant_confirmation')

    // 7. no work evidence after assignment agent
    const priorFailDiag = diags.find(d => d.agentId === priorFailAgent.id)
    assert.equal(priorFailDiag?.reason, 'no_work_evidence_after_assignment')

  } finally {
    try {
      rmSync(stateDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    await db.close()
  }
})

test('dispatch gate keeps fresh non-pane runtime sessions MCP-dispatchable (AC6)', async () => {
  const { db, service } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true })
  }

  try {
    const wsId = 'ws-ac6-gate'
    service.upsertWorkspace({ id: wsId, title: 'AC6 gate', paths: ['/tmp/ws-ac6-gate'] })
    const now = new Date().toISOString()

    // Plain-terminal agent with a fresh runtime session but no pane evidence.
    // It cannot receive terminal wake/title updates, but it is still valid for
    // MCP-backed task lifecycle and must remain dispatchable.
    const plainTerminal = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: plainTerminal.id, workspaceId: wsId, sessionId: 'plain-terminal-session' })

    // Live bound terminal agent with a current channel-state file -> dispatchable.
    const liveAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: liveAgent.id, workspaceId: wsId, sessionId: 'live-session' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-live', wsId, liveAgent.id, 'live-session', 'tns-tmux-session', 0, 1, 'live', now, now)
    writeFileSync(join(stateDir, `claude-live-session.json`), JSON.stringify({
      agentId: liveAgent.id,
      sessionId: 'live-session',
      tmuxPane: '%900001',
      watchPid: process.pid
    }))

    // Non-tmux/manual agent stays valid for MCP-only work even without a binding.
    const manual = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'], metadata: { nonTerminal: true } })

    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(wsId)
    const dispatchableIds = dispatchable.map((a) => a.id)

    assert.equal(
      diagnostics.some((d) => d.agentId === plainTerminal.id),
      false,
      'fresh non-pane runtime session is not flagged non-dispatchable'
    )
    assert.ok(dispatchableIds.includes(plainTerminal.id), 'fresh non-pane runtime session is MCP-dispatchable')
    assert.ok(dispatchableIds.includes(liveAgent.id), 'live bound agent stays dispatchable')
    assert.ok(dispatchableIds.includes(manual.id), 'non-tmux agent remains MCP-dispatchable')
    assert.equal(
      diagnostics.some((d) => d.agentId === manual.id),
      false,
      'non-tmux agent is not flagged non-dispatchable'
    )
  } finally {
    try {
      rmSync(stateDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    await db.close()
  }
})

test('workspace_my_work returns assigned work for fresh generic non-tmux runtime session', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-generic-non-tmux-my-work'
    service.upsertWorkspace({ id: wsId, title: 'Generic Non Tmux', paths: ['/tmp/ws-generic-non-tmux-my-work'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { terminalMode: 'none' }
    })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'generic-non-tmux-session'
    })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Generic non-tmux assigned work',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['The agent sees assigned work without tmux or WezTerm pane evidence.'],
        testPlan: ['workspace_my_work assignedToMe includes the task.']
      }
    })

    const response = await service.workspaceMyWork(wsId, agent.id)

    assert.equal(response.ok, true)
    assert.equal(response.presenceRemediation, undefined)
    assert.equal(response.assignedToMe.some((entry) => entry.id === task.id), true)
    assert.equal(response.readyForMyRoles.dev?.some((entry) => entry.id === task.id), undefined)
  } finally {
    await db.close()
  }
})

test('workspace_my_work blocks live terminal agent without current channel-state', async () => {
  const { db, service } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true })
  }
  try {
    const wsId = 'ws-presence-remediation'
    service.upsertWorkspace({ id: wsId, title: 'Presence Remediation', paths: ['/tmp/ws-presence-remediation'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-no-pane'
    })

    const response = await service.workspaceMyWork(wsId, agent.id, 5, { includeRecentResults: true })

    assert.equal(response.ok, false)
    assert.equal(response.errorCode, 'agent_not_dispatchable')
    assert.equal(response.reconnectRequired, true)
    assert.equal(response.presenceRemediation?.status, 'needs_rebind')
    assert.equal(response.presenceRemediation?.reason, 'no_current_channel_state')
    assert.match(response.presenceRemediation?.requiredAction || '', /session_start/)
    assert.match(response.presenceRemediation?.requiredAction || '', /primaryPaneId/)
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport suggestedPairings exclude same-agent review and QA stage chaining', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-sod-pairings'
    service.upsertWorkspace({ id: wsId, title: 'Idle SoD Pairings', paths: ['/tmp/ws-idle-sod-pairings'] })
    const multi = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev', 'reviewer', 'qa'],
      metadata: { nonTerminal: true }
    })
    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      metadata: { nonTerminal: true }
    })
    const qa = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['qa'],
      metadata: { nonTerminal: true }
    })

    const reviewTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review SoD pairing task',
      status: 'ready',
      actorAgentId: multi.id,
      metadata: {
        workspaceId: wsId,
        assignedAgentId: multi.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: reviewTask.id, status: 'in_progress', actorAgentId: multi.id })
    service.updateTask({ id: reviewTask.id, status: 'ready_for_review', actorAgentId: multi.id })

    const qaTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'QA SoD pairing task',
      status: 'ready',
      actorAgentId: multi.id,
      metadata: {
        workspaceId: wsId,
        assignedAgentId: multi.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: qaTask.id, status: 'in_progress', actorAgentId: multi.id })
    service.updateTask({ id: qaTask.id, status: 'ready_for_review', actorAgentId: multi.id })
    service.updateTask({ id: qaTask.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: qaTask.id, status: 'ready_for_qa', actorAgentId: reviewer.id })

    const report = await service.workspaceIdleReport(wsId)

    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === multi.id && pairing.taskId === reviewTask.id),
      false,
      'implementer/reviewer/qa multi-role agent must not be suggested to review its own implementation'
    )
    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === reviewer.id && pairing.taskId === qaTask.id),
      false,
      'reviewer must not be suggested to QA the same task'
    )
    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === qa.id && pairing.taskId === qaTask.id),
      true,
      'distinct QA agent remains eligible for QA pairing'
    )
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport suggestedPairings honor routing last-agent SoD provenance', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-routing-last-sod'
    service.upsertWorkspace({ id: wsId, title: 'Idle Routing Last SoD', paths: ['/tmp/ws-idle-routing-last-sod'] })
    const implementer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev', 'reviewer'],
      metadata: { nonTerminal: true }
    })
    const sameFamilyReviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer', 'qa'],
      metadata: { nonTerminal: true }
    })
    const sameFamilyQa = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['qa'],
      metadata: { nonTerminal: true }
    })

    const reviewTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Routing last implementer review pairing',
      status: 'ready',
      ownerAgent: 'codex',
      actorAgentId: implementer.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['reviewer'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    const qaTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Routing last reviewer QA pairing',
      status: 'ready',
      ownerAgent: 'codex',
      actorAgentId: sameFamilyReviewer.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['qa'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service['db'].prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(
      'ready_for_review',
      JSON.stringify({
        workspaceId: wsId,
        requiredRoles: ['reviewer'],
        routing: { lastImplementerAgentId: implementer.id },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }),
      reviewTask.id
    )
    service['db'].prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(
      'ready_for_qa',
      JSON.stringify({
        workspaceId: wsId,
        requiredRoles: ['qa'],
        routing: {
          lastImplementerAgentId: implementer.id,
          lastReviewerAgentId: sameFamilyReviewer.id
        },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }),
      qaTask.id
    )

    const report = await service.workspaceIdleReport(wsId)

    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === implementer.id && pairing.taskId === reviewTask.id),
      false,
      'routing.lastImplementerAgentId must exclude that same agent from review suggestions even when it has reviewer role'
    )
    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === sameFamilyReviewer.id && pairing.taskId === reviewTask.id),
      true,
      'same-family reviewer distinct from routing.lastImplementerAgentId remains eligible'
    )
    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === sameFamilyReviewer.id && pairing.taskId === qaTask.id),
      false,
      'routing.lastReviewerAgentId must exclude that same agent from QA suggestions even when it has QA role'
    )
    assert.equal(
      report.suggestedPairings.some((pairing) => pairing.agentId === sameFamilyQa.id && pairing.taskId === qaTask.id),
      true,
      'same-family QA distinct from routing.lastReviewerAgentId remains eligible'
    )
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport marks channel-state claims for panes absent from tmux as non-dispatchable', async () => {
  const { db, service } = await newService({
    tmuxRunner: paneRunner([
      { paneId: '%900999', session: 'tns-other-workspace', window: 0, pane: 1, title: 'other-agent dev' }
    ])
  })
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })

  try {
    const wsId = 'ws-ghost-pane-missing'
    const now = new Date().toISOString()
    service.upsertWorkspace({ id: wsId, title: 'Ghost Pane Missing', paths: ['/tmp/ws-ghost-pane-missing'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-samplesi-beta', operatorLabel: 'cx-samplesi-beta' }
    })
    await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: wsId, sessionId: 'ghost-pane-session' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-ghost-pane-missing', wsId, agent.id, 'ghost-pane-session', 'tns-samplesite', 0, 7, 'live', now, now)
    writeFileSync(join(stateDir, 'codex-ghost-pane-missing.json'), JSON.stringify({
      agentId: agent.id,
      workspaceId: wsId,
      sessionId: 'ghost-pane-session',
      tmuxPane: '%900707',
      watchPid: process.pid
    }))

    const report = await service.workspaceIdleReport(wsId)
    assert.ok(report.nonDispatchableDiagnostics)
    const diagnostic = report.nonDispatchableDiagnostics.find((entry) => entry.agentId === agent.id)

    assert.equal(report.idleAgents.some((entry) => entry.id === agent.id), false)
    assert.equal(diagnostic?.reason, 'dead_pane')
    assert.match(diagnostic?.details || '', /not present in current tmux list-panes/)
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport keeps an agent dispatchable when only the pane title is stale and no other agent occupies the pane', async () => {
  const { db, service } = await newService({
    tmuxRunner: paneRunner([
      {
        paneId: '%900505',
        session: 'tns-samplesite',
        window: 0,
        pane: 5,
        title: 'cx-samplesi-alpha dev · idle',
        path: '/tmp/ws-pane-title-mismatch'
      }
    ])
  })
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })

  try {
    const wsId = 'ws-pane-title-mismatch'
    const now = new Date().toISOString()
    service.upsertWorkspace({ id: wsId, title: 'Pane Title Mismatch', paths: ['/tmp/ws-pane-title-mismatch'] })
    const alpha = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-samplesi-alpha', operatorLabel: 'cx-samplesi-alpha' }
    })
    await service.startRuntimeSessionAsync({ agentId: alpha.id, workspaceId: wsId, sessionId: 'alpha-session' })
    const gamma = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-samplesi-gamma', operatorLabel: 'cx-samplesi-gamma' }
    })
    await service.startRuntimeSessionAsync({ agentId: gamma.id, workspaceId: wsId, sessionId: 'gamma-session' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-gamma-pane-title-mismatch', wsId, gamma.id, 'gamma-session', 'tns-samplesite', 0, 5, 'live', now, now)
    writeFileSync(join(stateDir, 'codex-gamma-pane-title-mismatch.json'), JSON.stringify({
      agentId: gamma.id,
      workspaceId: wsId,
      sessionId: 'gamma-session',
      tmuxPane: '%900505',
      watchPid: process.pid
    }))

    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(wsId)
    const diagnostic = diagnostics.find((entry) => entry.agentId === gamma.id)

    // gamma owns %900505 via a live binding + channel-state claim; the pane title still
    // reads cx-samplesi-alpha (stale), but alpha has no channel-state occupancy on
    // %900505, so the lagging title must not block gamma's process-owned pane evidence.
    assert.equal(dispatchable.some((entry) => entry.id === gamma.id), true)
    assert.notEqual(diagnostic?.reason, 'no_current_occupant_confirmation')
  } finally {
    await db.close()
  }
})

test('getAgentDispatchDiagnostics blocks a stale-titled pane only when the titled owner holds channel-state occupancy', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-pane-occupant-dispute'
    service.upsertWorkspace({ id: wsId, title: 'Pane Occupant Dispute', paths: ['/tmp/ws-pane-occupant-dispute'] })
    const workspace = (await service.getWorkspaceByIdAsync(wsId))!
    const alpha = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-samplesi-alpha', operatorLabel: 'cx-samplesi-alpha' }
    })
    const gamma = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-samplesi-gamma', operatorLabel: 'cx-samplesi-gamma' }
    })
    // gamma physically owns %900505 (live binding + its own channel-state claim); the
    // pane title still reads cx-samplesi-alpha (stale display string).
    const gammaBinding = {
      id: 'bind-gamma-dispute', workspaceId: wsId, agentId: gamma.id, sessionId: 'gamma-session',
      tmuxSessionName: 'tns-samplesite', tmuxWindowIndex: 0, tmuxPaneIndex: 5, status: 'live'
    } as any
    const currentTmuxPanes = [
      { paneId: '%900505', sessionName: 'tns-samplesite', windowIndex: 0, paneIndex: 5, paneTitle: 'cx-samplesi-alpha dev · idle' }
    ] as any[]
    const gammaClaim = { name: 'codex-gamma.json', agentId: gamma.id, tmuxPane: '%900505', watchPid: process.pid, sessionId: 'gamma-session' }
    const alphaClaim = { name: 'codex-alpha.json', agentId: alpha.id, tmuxPane: '%900505', watchPid: process.pid, sessionId: 'alpha-session' }

    // Titled owner (alpha) actually holds current channel-state occupancy on %900505 ->
    // genuine dispute -> gamma is refused.
    const blocked = getAgentDispatchDiagnostics(
      gamma, gammaBinding, workspace,
      [gammaClaim, alphaClaim], [gammaBinding], [gamma, alpha],
      new Map(), undefined, undefined, undefined, currentTmuxPanes
    )
    assert.equal(blocked.reason, 'no_current_occupant_confirmation')
    assert.match(blocked.details || '', /cx-samplesi-alpha/)

    // Same stale title, but alpha has NO channel-state occupancy on %900505 -> the lagging
    // title must not override gamma's process-owned pane evidence.
    const allowed = getAgentDispatchDiagnostics(
      gamma, gammaBinding, workspace,
      [gammaClaim], [gammaBinding], [gamma, alpha],
      new Map(), undefined, undefined, undefined, currentTmuxPanes
    )
    assert.notEqual(allowed.reason, 'no_current_occupant_confirmation')
  } finally {
    await db.close()
  }
})

test('getAgentDispatchDiagnostics reports shell_pane_no_agent when the bound pane current command is a shell', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-shell-pane-no-agent'
    service.upsertWorkspace({ id: wsId, title: 'Shell Pane No Agent', paths: ['/tmp/ws-shell-pane-no-agent'] })
    const workspace = (await service.getWorkspaceByIdAsync(wsId))!
    const worker = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-shellpane-1', operatorLabel: 'cx-shellpane-1' }
    })
    const binding = {
      id: 'bind-shellpane', workspaceId: wsId, agentId: worker.id, sessionId: 'worker-session',
      tmuxSessionName: 'tns-shellws', tmuxWindowIndex: 0, tmuxPaneIndex: 7, status: 'live'
    } as any
    const claim = { name: 'codex-worker.json', agentId: worker.id, tmuxPane: '%900707', watchPid: process.pid, sessionId: 'worker-session' }

    // Pane exists but its current command is a plain shell -> the agent CLI exited.
    const shellPanes = [
      { paneId: '%900707', sessionName: 'tns-shellws', windowIndex: 0, paneIndex: 7, paneTitle: 'cx-shellpane-1 dev · idle', currentCommand: 'zsh' }
    ] as any[]
    const shellDiag = getAgentDispatchDiagnostics(
      worker, binding, workspace,
      [claim], [binding], [worker],
      new Map(), undefined, undefined, undefined, shellPanes
    )
    assert.equal(shellDiag.reason, 'shell_pane_no_agent')
    assert.match(shellDiag.details || '', /shell/)

    // Same pane running an agent CLI (node) is not classified as a shell pane.
    const agentPanes = [
      { paneId: '%900707', sessionName: 'tns-shellws', windowIndex: 0, paneIndex: 7, paneTitle: 'cx-shellpane-1 dev · idle', currentCommand: 'node' }
    ] as any[]
    const agentDiag = getAgentDispatchDiagnostics(
      worker, binding, workspace,
      [claim], [binding], [worker],
      new Map(), undefined, undefined, undefined, agentPanes
    )
    assert.notEqual(agentDiag.reason, 'shell_pane_no_agent')

    // Non-terminal (MCP-only) agents stay dispatchable even if a shell pane is reported.
    const mcpWorker = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-shellpane-mcp', operatorLabel: 'cx-shellpane-mcp', nonTerminal: true }
    })
    const mcpDiag = getAgentDispatchDiagnostics(
      mcpWorker, undefined, workspace,
      [], [], [mcpWorker],
      new Map(), undefined, undefined, undefined, shellPanes
    )
    assert.notEqual(mcpDiag.reason, 'shell_pane_no_agent')
  } finally {
    await db.close()
  }
})

test('ghost cleanup gate additional regression tests for tmux and manual modes', async () => {
  const { db, service } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true })
  }

  try {
    const wsId = 'ws-ghost-cleanup-extra'
    service.upsertWorkspace({ id: wsId, title: 'Extra Cleanup WS', paths: [`/tmp/${wsId}`] })
    const now = new Date().toISOString()

    // 1. Tmux missing binding
    // Not manual, has presence record, but no terminal binding in database.
    const tmuxMissingBind = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    writeFileSync(join(stateDir, `claude-tmux-missing-bind.json`), JSON.stringify({
      agentId: tmuxMissingBind.id,
      sessionId: 'tmux-missing-bind-session',
      tmuxPane: '%900010',
      watchPid: process.pid
    }))

    // 2. Manual fresh agent (terminalMode = 'manual')
    // No binding, no presence, fresh heartbeat -> dispatchable
    const manualFresh = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { terminalMode: 'manual' }
    })
    await service.startRuntimeSessionAsync({ agentId: manualFresh.id, workspaceId: wsId, sessionId: 'manual-fresh-session' })

    // 3. Manual stale agent (terminalMode = 'none')
    // No binding, no presence, stale heartbeat -> stale_identity
    const manualStale = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { terminalMode: 'none' }
    })
    await service.startRuntimeSessionAsync({ agentId: manualStale.id, workspaceId: wsId, sessionId: 'manual-stale-session' })

    // 4. Duplicate identity: Multiple live terminal bindings
    const dupBindingsAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dupBindingsAgent.id, workspaceId: wsId, sessionId: 'dup-bindings-session' })
    writeFileSync(join(stateDir, `claude-dup-bindings.json`), JSON.stringify({
      agentId: dupBindingsAgent.id,
      sessionId: 'dup-bindings-session',
      tmuxPane: '%900011',
      watchPid: process.pid
    }))
    writeFileSync(join(stateDir, `claude-dup-bindings-2.json`), JSON.stringify({
      agentId: dupBindingsAgent.id,
      sessionId: 'dup-bindings-session-2',
      tmuxPane: '%900012',
      watchPid: process.pid
    }))
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-dup-b1', wsId, dupBindingsAgent.id, 'dup-bindings-session', 'tns-tmux-session', 0, 11, 'live', now, now)

    // 5. Duplicate identity: Multiple active fresh agents with same displayName
    const nameDupAgent1 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { operatorCallsign: 'identical-callsign' }
    })
    await service.startRuntimeSessionAsync({ agentId: nameDupAgent1.id, workspaceId: wsId, sessionId: 'name-dup-s1' })
    writeFileSync(join(stateDir, `claude-name-dup-s1.json`), JSON.stringify({
      agentId: nameDupAgent1.id,
      sessionId: 'name-dup-s1',
      tmuxPane: '%900013',
      watchPid: process.pid
    }))
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-name-dup-b1', wsId, nameDupAgent1.id, 'name-dup-s1', 'tns-tmux-session', 0, 13, 'live', now, now)

    const nameDupAgent2 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { operatorCallsign: 'identical-callsign' }
    })
    await service.startRuntimeSessionAsync({ agentId: nameDupAgent2.id, workspaceId: wsId, sessionId: 'name-dup-s2' })
    writeFileSync(join(stateDir, `claude-name-dup-s2.json`), JSON.stringify({
      agentId: nameDupAgent2.id,
      sessionId: 'name-dup-s2',
      tmuxPane: '%900014',
      watchPid: process.pid
    }))
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-name-dup-b2', wsId, nameDupAgent2.id, 'name-dup-s2', 'tns-tmux-session', 0, 14, 'live', now, now)

    // Registration now repairs explicit operator-label collisions. Preserve this
    // ghost-cleanup fixture by simulating legacy/churned rows that still carry the
    // same operator-facing label.
    service['db'].prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ operatorCallsign: 'identical-callsign', operatorLabel: 'identical-callsign' }), nameDupAgent1.id)
    service['db'].prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ operatorCallsign: 'identical-callsign', operatorLabel: 'identical-callsign' }), nameDupAgent2.id)

    // Backdate manualStale now so it remains in DB with active status but stale timestamps
    const staleTime = new Date(Date.now() - 3600_000).toISOString()
    service['db'].prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?, updated_at = ?
      WHERE id = ?
    `).run(staleTime, staleTime, 'manual-stale-session')
    service['db'].prepare(`
      UPDATE agent_instances
      SET updated_at = ?
      WHERE id = ?
    `).run(staleTime, manualStale.id)

    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(wsId)
    const dispatchableIds = dispatchable.map(a => a.id)

    // Asserts
    // 1. Tmux missing binding
    const diag1 = diagnostics.find(d => d.agentId === tmuxMissingBind.id)
    assert.equal(diag1?.reason, 'missing_binding')
    assert.ok(!dispatchableIds.includes(tmuxMissingBind.id))

    // 2. Manual fresh agent
    assert.ok(dispatchableIds.includes(manualFresh.id))

    // 3. Manual stale agent
    const diag3 = diagnostics.find(d => d.agentId === manualStale.id)
    assert.equal(diag3?.reason, 'stale_identity')
    assert.ok(!dispatchableIds.includes(manualStale.id))

    // 4. Duplicate live bindings (tested directly via getAgentDispatchDiagnostics)
    const workspaceRecord = await service.getWorkspaceByIdAsync(wsId)
    const mockBindings = [
      { id: 'bind-dup-b1', workspaceId: wsId, agentId: dupBindingsAgent.id, sessionId: 'dup-bindings-session', tmuxSessionName: 'tns-tmux-session', tmuxWindowIndex: 0, tmuxPaneIndex: 11, status: 'live' },
      { id: 'bind-dup-b2', workspaceId: wsId, agentId: dupBindingsAgent.id, sessionId: 'dup-bindings-session', tmuxSessionName: 'tns-tmux-session', tmuxWindowIndex: 0, tmuxPaneIndex: 12, status: 'live' }
    ] as any[]
    const mockDiagnostics = getAgentDispatchDiagnostics(
      dupBindingsAgent,
      mockBindings[0],
      workspaceRecord!,
      [{ name: 'claude-dup-bindings.json', agentId: dupBindingsAgent.id, tmuxPane: '%900011', watchPid: process.pid, sessionId: 'dup-bindings-session' }],
      mockBindings,
      [dupBindingsAgent],
      new Map()
    )
    assert.equal(mockDiagnostics.reason, 'duplicate_identity')
    assert.ok(mockDiagnostics.details?.includes('multiple live terminal bindings'))

    // Verify dupBindingsAgent is also excluded in the main query because of multiple claims:
    const diag4_real = diagnostics.find(d => d.agentId === dupBindingsAgent.id)
    assert.equal(diag4_real?.reason, 'duplicate_identity')
    assert.ok(!dispatchableIds.includes(dupBindingsAgent.id))

    // 5. Same displayName duplicate identity
    const diag5a = diagnostics.find(d => d.agentId === nameDupAgent1.id)
    assert.equal(diag5a?.reason, 'duplicate_identity')
    assert.ok(!dispatchableIds.includes(nameDupAgent1.id))

    const diag5b = diagnostics.find(d => d.agentId === nameDupAgent2.id)
    assert.equal(diag5b?.reason, 'duplicate_identity')
    assert.ok(!dispatchableIds.includes(nameDupAgent2.id))

    // Test that selectRoleReadyWakeCandidate excludes these diagnostic-blocked agents:
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Ready task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    const graph = await service.getTaskGraphAsync(`work::workspace-${wsId}`)
    const workspace = await service.getWorkspaceByIdAsync(wsId)
    const bindings = await service.listTerminalBindings(wsId)
    const agentRoutingScores = new Map(dispatchable.map(a => [a.id, 1]))

    // Verify that if we pass the raw agents list directly to the selector (including ghosts),
    // a ghost with a live binding (dupBindingsAgent) would get chosen due to its live binding score boost:
    const selectedWithGhosts = selectRoleReadyWakeCandidate({
      task,
      graph,
      workspace,
      bindings,
      agents: [...dispatchable, tmuxMissingBind, manualStale, dupBindingsAgent, nameDupAgent1, nameDupAgent2],
      agentRoutingScores: new Map([...agentRoutingScores, [dupBindingsAgent.id, 1]]),
      occupiedAgentIds: new Set()
    })
    assert.ok(selectedWithGhosts)
    assert.equal(selectedWithGhosts.agent.id, dupBindingsAgent.id)

    // Verify that when using the filtered dispatchable agents list, the ghost is successfully excluded:
    const selectedClean = selectRoleReadyWakeCandidate({
      task,
      graph,
      workspace,
      bindings,
      agents: dispatchable,
      agentRoutingScores,
      occupiedAgentIds: new Set()
    })
    assert.ok(selectedClean)
    assert.equal(selectedClean.agent.id, manualFresh.id)

  } finally {
    try {
      rmSync(stateDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    await db.close()
  }
})

test('workspaceIdleReport treats a fresh runtime session with pane evidence as live presence', async () => {
  const { db, service, provider } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  try {
    const wsId = 'ws-session-evidence'
    service.upsertWorkspace({ id: wsId, title: 'Session evidence', paths: ['/tmp/ws-session-evidence'] })

    // No terminal binding row and no channel-state file: presence comes only from
    // the runtime session started via session_start with tmux pane coordinates.
    const sessionBound = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    provider.declare({ id: '%901055', session: 'tns-codorq', window: 1, index: 1055, family: 'claude' })
    await service.startRuntimeSessionAsync({
      agentId: sessionBound.id,
      workspaceId: wsId,
      sessionId: 'session-bound-live',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      primaryPaneId: '%901055'
    })

    // Same setup without any tmux evidence on the session is still valid for
    // MCP-backed work; only terminal wake/title delivery degrades.
    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: ghost.id, workspaceId: wsId, sessionId: 'ghost-session-no-pane' })

    const report = await service.workspaceIdleReport(wsId)
    const idleIds = report.idleAgents.map((a) => a.id)
    const diags = report.nonDispatchableDiagnostics || []

    assert.ok(idleIds.includes(sessionBound.id), 'session-bound agent is reported idle')
    assert.equal(diags.some((d) => d.agentId === sessionBound.id), false, 'session-bound agent has no ghost diagnostic')
    assert.equal(diags.some((d) => d.agentId === ghost.id), false, 'fresh non-pane runtime session has no ghost diagnostic')
    assert.equal(idleIds.includes(ghost.id), true)
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport detects duplicate pane claims across runtime sessions', async () => {
  const { db, service, provider } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  try {
    const wsId = 'ws-session-pane-dup'
    service.upsertWorkspace({ id: wsId, title: 'Session pane duplicate', paths: ['/tmp/ws-session-pane-dup'] })

    const older = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    provider.declare({ id: '%900077', session: 'tns-codorq', window: 1, index: 77, family: 'claude' })
    await service.startRuntimeSessionAsync({
      agentId: older.id,
      workspaceId: wsId,
      sessionId: 'pane-dup-older',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      primaryPaneId: '%900077'
    })
    const olderTime = new Date(Date.now() - 5000).toISOString()
    service['db'].prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?')
      .run(olderTime, olderTime, 'pane-dup-older')

    const newer = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({
      agentId: newer.id,
      workspaceId: wsId,
      sessionId: 'pane-dup-newer',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1
    })
    // Historical corruption is injected directly: new session_start calls now reject this claim.
    const duplicateRow = service['db'].prepare('SELECT metadata_json FROM sessions WHERE id = ?').get('pane-dup-newer') as { metadata_json: string }
    service['db'].prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...JSON.parse(duplicateRow.metadata_json), primaryPaneId: '%900077' }), 'pane-dup-newer')

    const report = await service.workspaceIdleReport(wsId)
    const idleIds = report.idleAgents.map((a) => a.id)
    const olderDiag = (report.nonDispatchableDiagnostics || []).find((d) => d.agentId === older.id)

    assert.ok(idleIds.includes(newer.id), 'newest pane claimant stays dispatchable')
    assert.equal(olderDiag?.reason, 'duplicate_identity')
    assert.equal(idleIds.includes(older.id), false)
  } finally {
    await db.close()
  }
})

test('no_work_evidence_after_assignment respects nested work evidence and the recovery window', async () => {
  const { db, service } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })
  try {
    const wsId = 'ws-recovery-window'
    service.upsertWorkspace({ id: wsId, title: 'Recovery window', paths: ['/tmp/ws-recovery-window'] })
    const now = new Date().toISOString()
    const recoveredRecentlyAt = new Date(Date.now() - 60_000).toISOString()

    const setupLiveAgent = async (key: string, paneIndex: number) => {
      const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
      await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: wsId, sessionId: `${key}-session` })
      service['db'].prepare(`
        INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(`bind-${key}`, wsId, agent.id, `${key}-session`, 'tns-tmux-session', 0, paneIndex, 'live', now, now)
      writeFileSync(join(stateDir, `claude-${key}.json`), JSON.stringify({
        agentId: agent.id,
        sessionId: `${key}-session`,
        tmuxPane: namespacedPaneId(paneIndex),
        watchPid: process.pid
      }))
      return agent
    }

    // Recovery with nested execution work evidence -> not a ghost.
    const evidenced = await setupLiveAgent('evidenced', 30)
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Recovered with nested evidence',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignmentRecoveredFrom: evidenced.id,
        assignmentRecoveredAt: now,
        execution: { firstWorkEvidenceAt: now },
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })

    // Recovery outside the ghost window without evidence -> no longer a ghost.
    const oldRecovery = await setupLiveAgent('old-recovery', 31)
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Recovered long ago',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignmentRecoveredFrom: oldRecovery.id,
        assignmentRecoveredAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })

    // Recent recovery followed by durable actor evidence on another task -> not a ghost.
    const postRecoveryEvidence = await setupLiveAgent('post-recovery-evidence', 33)
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Recovered recently before later work',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignmentRecoveredFrom: postRecoveryEvidence.id,
        assignmentRecoveredAt: recoveredRecentlyAt,
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Later evidenced transition',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        execution: {
          lastTransition: {
            at: now,
            actorAgentId: postRecoveryEvidence.id,
            from: 'review_in_progress',
            to: 'ready_for_qa'
          }
        },
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })

    // Recent recovery without any evidence -> still a ghost.
    const recentGhost = await setupLiveAgent('recent-ghost', 32)
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Recovered recently without evidence',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignmentRecoveredFrom: recentGhost.id,
        assignmentRecoveredAt: now,
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })

    const report = await service.workspaceIdleReport(wsId)
    const idleIds = report.idleAgents.map((a) => a.id)
    const diags = report.nonDispatchableDiagnostics || []

    assert.ok(idleIds.includes(evidenced.id), 'nested execution evidence counts as work evidence')
    assert.ok(idleIds.includes(oldRecovery.id), 'recovery outside the window does not blacklist a live agent')
    assert.ok(idleIds.includes(postRecoveryEvidence.id), 'post-recovery actor evidence on another task clears the ghost window')
    assert.equal(diags.find((d) => d.agentId === recentGhost.id)?.reason, 'no_work_evidence_after_assignment')
    assert.equal(idleIds.includes(recentGhost.id), false)
  } finally {
    try {
      rmSync(stateDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    await db.close()
  }
})

test('no_work_evidence_after_assignment does not blacklist a placeholder assignment the agent never claimed, but still blocks a claim gone silent', async () => {
  const { db, service } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })
  try {
    const wsId = 'ws-unclaimed-vs-claimed-recovery'
    service.upsertWorkspace({ id: wsId, title: 'Unclaimed vs claimed recovery', paths: ['/tmp/ws-unclaimed-vs-claimed-recovery'] })
    const now = new Date().toISOString()

    const setupLiveAgent = async (key: string, paneIndex: number) => {
      const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
      await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: wsId, sessionId: `${key}-session` })
      service['db'].prepare(`
        INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(`bind-${key}`, wsId, agent.id, `${key}-session`, 'tns-tmux-session', 0, paneIndex, 'live', now, now)
      writeFileSync(join(stateDir, `claude-${key}.json`), JSON.stringify({
        agentId: agent.id,
        sessionId: `${key}-session`,
        tmuxPane: namespacedPaneId(paneIndex),
        watchPid: process.pid
      }))
      return agent
    }

    // Idle agent with completed prior work (on another task) that was then pinned
    // to a placeholder assignment it never claimed/activated; the assigned-but-not-
    // claimed watchdog unpinned it (assignedNotClaimed present). This must not
    // blacklist the agent, even though its work evidence predates the recovery.
    const neverClaimed = await setupLiveAgent('never-claimed', 40)
    const earlierWorkAt = new Date(Date.now() - 3 * 60_000).toISOString()
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Completed prior work',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        execution: { lastTransition: { at: earlierWorkAt, actorAgentId: neverClaimed.id, from: 'review_in_progress', to: 'done' } },
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Unclaimed placeholder assignment recovered',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignmentRecoveredFrom: neverClaimed.id,
        assignmentRecoveredAt: now,
        assignedNotClaimed: { targetAgentId: neverClaimed.id, classification: 'retry_exhausted', action: 'unassigned_after_retry' },
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })

    // Agent that DID claim (moved the task to an active status) and then went
    // silent -- a genuine claimed-then-abandoned recovery. Must still be refused.
    const claimedThenSilent = await setupLiveAgent('claimed-then-silent', 41)
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Claimed then abandoned',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignmentRecoveredFrom: claimedThenSilent.id,
        assignmentRecoveredAt: now,
        assignmentRecoveryKind: 'stale_assignment',
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })

    const report = await service.workspaceIdleReport(wsId)
    const idleIds = report.idleAgents.map((a) => a.id)
    const diags = report.nonDispatchableDiagnostics || []

    assert.ok(idleIds.includes(neverClaimed.id), 'unclaimed placeholder recovery does not blacklist the agent')
    assert.equal(diags.find((d) => d.agentId === claimedThenSilent.id)?.reason, 'no_work_evidence_after_assignment')
    assert.equal(idleIds.includes(claimedThenSilent.id), false)
  } finally {
    try {
      rmSync(stateDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    await db.close()
  }
})

test('no_work_evidence_after_assignment does not block an agent claiming its OWN assigned task (self-claim bypass)', async () => {
  const { db, service } = await newService()
  const stateDir = join(TEST_DATA_DIR, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })
  try {
    const wsId = 'ws-self-claim-bypass'
    service.upsertWorkspace({ id: wsId, title: 'Self-claim bypass', paths: ['/tmp/ws-self-claim-bypass'] })
    const now = new Date().toISOString()

    // Present live agent: runtime session + live terminal binding + channel-state presence.
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev', 'qa'] })
    await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: wsId, sessionId: 'self-claim-session' })
    service['db'].prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('bind-self-claim', wsId, agent.id, 'self-claim-session', 'tns-tmux-session', 0, 40, 'live', now, now)
    writeFileSync(join(stateDir, 'claude-self-claim.json'), JSON.stringify({
      agentId: agent.id,
      sessionId: 'self-claim-session',
      tmuxPane: '%900040',
      watchPid: process.pid
    }))

    // Recent recovery from this agent with no work evidence -> agent is
    // no_work_evidence_after_assignment in the shared dispatch diagnostic.
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Recovered from agent, no evidence',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignmentRecoveredFrom: agent.id,
        assignmentRecoveredAt: now,
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        requiredRoles: ['dev']
      }
    })

    // Distinct implementer + reviewer so the agent's QA claim is SoD-clean.
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], metadata: { nonTerminal: true } })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'], metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: wsId, sessionId: 'sc-dev' })
    await service.startRuntimeSessionAsync({ agentId: reviewer.id, workspaceId: wsId, sessionId: 'sc-reviewer' })

    // A task walked to ready_for_qa by the distinct dev + reviewer.
    const own = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Own assigned QA task',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    await service.updateTaskAsync({ id: own.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })
    await service.updateTaskAsync({ id: own.id, status: 'ready_for_review', actorAgentId: dev.id, actorAgent: 'codex' })
    await service.updateTaskAsync({ id: own.id, status: 'review_in_progress', actorAgentId: reviewer.id, actorAgent: 'codex' })
    await service.updateTaskAsync({ id: own.id, status: 'ready_for_qa', actorAgentId: reviewer.id, actorAgent: 'codex' })

    // Regression: scheduler dispatch gating stays intact — the agent is still
    // non-dispatchable (no_work_evidence_after_assignment) for auto-dispatch.
    const report = await service.workspaceIdleReport(wsId)
    assert.equal(report.idleAgents.map((a) => a.id).includes(agent.id), false, 'genuine no-evidence ghost stays out of auto-dispatch')
    assert.equal(
      (report.nonDispatchableDiagnostics || []).find((d) => d.agentId === agent.id)?.reason,
      'no_work_evidence_after_assignment'
    )

    // Fix: the agent CAN still claim its OWN assigned task (self-claim bypass).
    // assignedAgentId is set in the same claim call the gate reads via preflight metadata.
    const claimed = await service.updateTaskAsync({
      id: own.id,
      status: 'qa_in_progress',
      actorAgentId: agent.id,
      actorAgent: 'claude',
      metadata: { assignedAgentId: agent.id }
    })
    assert.equal(claimed.status, 'qa_in_progress', 'self-claim of own assigned task succeeds despite no_work_evidence block')
  } finally {
    try {
      rmSync(stateDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    await db.close()
  }
})

test('workspaceIdleReport uses current agent roles when dispatchability snapshot is stale', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-current-role-source'
    service.upsertWorkspace({ id: wsId, title: 'Current Role Source', paths: ['/tmp/ws-idle-current-role-source'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { nonTerminal: true, operatorLabel: 'cx-samplesi-1040' }
    })
    await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: wsId, sessionId: 'current-role-source-session' })
    service.updateAgentInstance({ agentId: agent.id, roles: ['reviewer', 'qa'] })
    const current = await service.getAgentInstanceByIdAsync(agent.id)
    if (!current) throw new Error('agent not found')

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Ready dev work should not pair with stale dev role',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Idle report uses current roles.'],
        testPlan: ['Compare idle report, agent brief, role brief, and workspace_my_work.']
      }
    })

    const staleDispatchSnapshot = { ...current, roles: ['dev'] as typeof current.roles }
    const originalDispatchable = service.getDispatchableAgentsAsync.bind(service)
    service.getDispatchableAgentsAsync = async () => ({
      dispatchable: [staleDispatchSnapshot],
      diagnostics: []
    })
    try {
      const [report, agentBrief, myWork] = await Promise.all([
        service.workspaceIdleReport(wsId),
        service.agentBrief(wsId, agent.id),
        service.workspaceMyWork(wsId, agent.id, 5, { includeRecentResults: false })
      ])

      assert.deepEqual(report.idleAgents.find((entry) => entry.id === agent.id)?.roles, ['reviewer', 'qa'])
      assert.equal(
        report.suggestedPairings.some((pairing) => pairing.agentId === agent.id && pairing.taskId === task.id),
        false,
        'stale dev snapshot must not advertise a dev pairing'
      )
      assert.deepEqual(agentBrief?.roles, ['reviewer', 'qa'])
      assert.equal(myWork.ok, true)
      assert.deepEqual(myWork.roles, ['reviewer', 'qa'])
      await assert.rejects(
        () => service.roleBrief(wsId, 'dev', agent.id),
        /does not satisfy dev/
      )
    } finally {
      service.getDispatchableAgentsAsync = originalDispatchable
    }
  } finally {
    await db.close()
  }
})

test('quota_blocked agent is excluded from idleAgents and appears in nonDispatchableDiagnostics', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-quota-test'
    service.upsertWorkspace({ id: wsId, title: 'Quota Test', paths: ['/tmp/ws-quota-test'] })

    // Healthy non-terminal agent — should be dispatchable/idle
    const healthy = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ agentId: healthy.id, workspaceId: wsId, sessionId: 'healthy-session' })

    // Quota-blocked non-terminal agent — excluded from dispatch
    const blocked = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'],
      metadata: { nonTerminal: true, quotaBlocked: true }
    })
    await service.startRuntimeSessionAsync({ agentId: blocked.id, workspaceId: wsId, sessionId: 'blocked-session' })

    const report = await service.workspaceIdleReport(wsId)
    const idleIds = report.idleAgents.map((a) => a.id)
    const diagIds = (report.nonDispatchableDiagnostics ?? []).map((d) => d.agentId)
    const blockedDiag = (report.nonDispatchableDiagnostics ?? []).find((d) => d.agentId === blocked.id)

    assert.ok(idleIds.includes(healthy.id), 'healthy agent is idle')
    assert.ok(!idleIds.includes(blocked.id), 'quota-blocked agent is NOT in idleAgents')
    assert.ok(diagIds.includes(blocked.id), 'quota-blocked agent appears in nonDispatchableDiagnostics')
    assert.equal(blockedDiag?.reason, 'quota_blocked')
  } finally {
    await db.close()
  }
})

test('workspaceIdleReport explains a Fable agent as reserved for exceptional use, from the canonical model column', async () => {
  // Finding fa339cc1: the first implementation read agent.metadata.model only. The model can live
  // in the agent_instances.model COLUMN with nothing in metadata - registration resolves
  // CODORQ_AGENT_MODEL that way - and toAgentInstanceRecord applies column-then-metadata
  // precedence, so agent.model is the canonical value. Reading metadata alone left such an agent
  // fenced by the scheduler but unexplained in the report, which is the silent half of the failure.
  // This test builds that exact row shape rather than relying on how any one registration path
  // happens to populate it.
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-report-exceptional'
    service.upsertWorkspace({ id: wsId, title: 'Exceptional use', paths: ['/tmp/ws-idle-report-exceptional'] })

    const fable = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], metadata: { nonTerminal: true } })
    const routine = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], model: 'claude-opus-5', metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ agentId: fable.id, workspaceId: wsId, sessionId: 'fable-live' })
    await service.startRuntimeSessionAsync({ agentId: routine.id, workspaceId: wsId, sessionId: 'routine-live' })

    // The shape the finding named: canonical column set, metadata deliberately silent.
    db.getAdapter().requireSqlite()
      .prepare('UPDATE agent_instances SET model = ? WHERE id = ?')
      .run('claude-fable-5-1', fable.id)
    const stored = db.getAdapter().requireSqlite()
      .prepare('SELECT model, metadata_json FROM agent_instances WHERE id = ?')
      .get(fable.id) as { model: string | null; metadata_json: string | null }
    assert.equal(stored.model, 'claude-fable-5-1', 'the column carries the model')
    assert.equal(
      JSON.parse(stored.metadata_json || '{}').model,
      undefined,
      'and metadata does not, which is the case the first implementation missed'
    )

    const report = await service.workspaceIdleReport(wsId)
    const reported = report.idleAgents.find((agent) => agent.id === fable.id)
    assert.ok(reported, 'the Fable agent is genuinely idle and must still appear on the roster')
    assert.equal(reported!.exceptionalUse?.model, 'claude-fable-5-1')
    assert.equal(reported!.exceptionalUse?.minTaskComplexity, 5)
    assert.match(reported!.exceptionalUse?.reason || '', /reserved for exceptional use/i)
    assert.match(reported!.exceptionalUse?.reason || '', /complexity-5/)

    // The other half: a routine sibling must carry no such marker, or the field would be noise.
    const reportedRoutine = report.idleAgents.find((agent) => agent.id === routine.id)
    assert.ok(reportedRoutine, 'the routine agent is reported too')
    assert.equal(reportedRoutine!.exceptionalUse, undefined, 'a routinely routable model must not be marked reserved')

    // Operator-designated PR reviewer explains its workspace authorization in exceptionalUse.
    const { buildOperatorPrReviewAuthorization } = await import('../src/core/pr-reviewer-authorization.js')
    await service.updateAgentInstanceAsync({ agentId: fable.id, roles: ['reviewer'] })
    await service.updateAgentInstanceAsync({
      agentId: fable.id,
      metadata: {
        prReviewAuthorization: buildOperatorPrReviewAuthorization({
          workspaceId: wsId,
          roles: ['reviewer'],
          aspects: ['correctness']
        })
      }
    }, { allowPrReviewAuthorizationWrite: true })
    const authorizedReport = await service.workspaceIdleReport(wsId)
    const reportedAuthorized = authorizedReport.idleAgents.find((agent) => agent.id === fable.id)
    assert.deepEqual(reportedAuthorized?.exceptionalUse?.prReviewAuthorization, {
      workspaceId: wsId,
      aspects: ['correctness'],
      source: 'operator_web'
    })
    assert.match(reportedAuthorized?.exceptionalUse?.reason || '', /Operator-authorized in .* for automatic PR review \(correctness\)/)
  } finally {
    await db.close()
  }
})
