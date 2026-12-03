process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { buildIdleWakeAssignmentMetadata } from '../src/core/scheduler-assignment.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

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

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

async function newService() {
  const calls: string[][] = []
  const provider = providerProcessFixture()
  const tmuxRunner: TmuxRunner = (args) => {
    const evidence = provider.evidence(args)
    if (evidence) return evidence
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: 'claude\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') return { status: 0, stdout: '$ \n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    dataDir: testFixturePath('scheduler-dispatch-cas', randomUUID()),
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => {},
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunnerAsync: provider.observationRunner(),
    tmuxRunner
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function registerBoundAgent(
  service: MemoryService,
  workspaceId: string,
  sessionId: string,
  pane: number
): Promise<AgentInstanceRecord> {
  const agent = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId
  })
  providers.get(service)?.declare({ id: namespacedPaneId(pane), session: 'tns-dispatch-cas', window: 0, index: pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: 'tns-dispatch-cas',
    primaryWindowIndex: 0,
    primaryPaneId: namespacedPaneId(pane)
  })
  await service.createTerminalBinding({
    workspaceId,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: 'tns-dispatch-cas',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: pane
  })
  return agent
}

test('same-status scheduler writers compare the task row version and keep one coherent assignee', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-dispatch-cas'
    service.upsertWorkspace({ id: workspaceId, title: 'Dispatch CAS', paths: ['/tmp/ws-dispatch-cas'] })
    const first = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-cas-a' })
    const second = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-cas-b' })
    const draft = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'One coherent scheduler assignee',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await (service as any).writeSchedulerTaskStateAsync(workspaceId, draft, {
      status: 'ready',
      metadata: draft.metadata || {},
      eventReason: 'test_prepare_ready'
    })

    const snapshot = await service.getTaskByIdAsync(draft.id)
    assert.ok(snapshot)
    assert.equal(snapshot.status, 'ready', 'fixture reaches the race regardless of the writer return contract')
    const firstMetadata = buildIdleWakeAssignmentMetadata({ task: snapshot, agent: first, reason: 'first race', now: '2026-09-17T00:00:00.000Z' })
    const secondMetadata = buildIdleWakeAssignmentMetadata({ task: snapshot, agent: second, reason: 'second race', now: '2026-09-17T00:00:00.001Z' })
    const results = await Promise.all([
      (service as any).writeSchedulerTaskStateAsync(workspaceId, snapshot, { metadata: firstMetadata, eventReason: 'idle_agent_dispatched' }),
      (service as any).writeSchedulerTaskStateAsync(workspaceId, snapshot, { metadata: secondMetadata, eventReason: 'idle_agent_dispatched' })
    ])
    const raceEvents = (db.raw().prepare(`
      SELECT payload_json as payloadJson
      FROM task_events
      WHERE task_id = ? AND event_type = 'task_updated'
    `).all(draft.id) as Array<{ payloadJson: string }>).filter((row) => {
      const payload = JSON.parse(row.payloadJson) as { scheduler?: { reason?: string } }
      return payload.scheduler?.reason === 'idle_agent_dispatched'
    })
    const stored = await service.getTaskByIdAsync(draft.id)
    assert.ok(stored)
    const winnerId = String(stored.metadata?.assignedAgentId)
    assert.ok(winnerId === first.id || winnerId === second.id)
    assert.equal((stored.metadata?.routing as Record<string, unknown>)?.assignedAgentId, winnerId)
    assert.equal((stored.metadata?.dispatchDecision as Record<string, unknown>)?.assignedAgentId, winnerId)

    const loser = winnerId === first.id ? second : first
    const loserMetadata = winnerId === first.id ? secondMetadata : firstMetadata
    const staleMarker = {
      ...loserMetadata,
      directedWakeRedelivery: { state: 'pending', agentId: loser.id }
    }
    const staleMarkerResult = await (service as any).writeSchedulerTaskStateAsync(workspaceId, snapshot, {
      metadata: staleMarker,
      eventReason: 'directed_wake_redelivery_pending'
    })
    const afterMarkerRace = await service.getTaskByIdAsync(draft.id)
    assert.equal(afterMarkerRace?.metadata?.assignedAgentId, winnerId, 'stale loser metadata cannot overwrite the stored winner')
    assert.equal(afterMarkerRace?.metadata?.directedWakeRedelivery, undefined)
    assert.equal(raceEvents.length, 1, 'only one same-snapshot writer commits a durable update event')
    assert.equal(results.filter(Boolean).length, 1, 'exactly one writer wins the same row version')
    assert.equal(results.filter((result) => result === false).length, 1, 'the stale writer is rejected')
    assert.equal(staleMarkerResult, false, 'stale directed-wake bookkeeping cannot overwrite the winner')
  } finally {
    await db.close()
  }
})

test('scheduler does not overwrite a same-timestamp metadata owner change', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-dispatch-same-timestamp'
    service.upsertWorkspace({ id: workspaceId, title: 'Same timestamp', paths: ['/tmp/ws-dispatch-same-timestamp'] })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Protect newer owner', status: 'draft', actorAgent: 'human',
      metadata: { workspaceId, assignedAgentId: 'old' }
    })
    const newer = { ...task.metadata, assignedAgentId: 'reviewer' }
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(newer), task.id)
    const written = await (service as any).writeSchedulerTaskStateAsync(workspaceId, task, {
      metadata: { ...task.metadata, assignedAgentId: 'stale' }, eventReason: 'stale_owner_test'
    })
    assert.equal(written, false)
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.assignedAgentId, 'reviewer')
  } finally {
    await db.close()
  }
})

test('scheduler finding decision refuses a changed finding generation', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-dispatch-finding-generation'
    service.upsertWorkspace({ id: workspaceId, title: 'Finding generation', paths: ['/tmp/ws-dispatch-finding-generation'] })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`, title: 'Protect changed finding set',
      status: 'draft', actorAgent: 'human', metadata: { workspaceId }
    })
    db.raw().prepare('UPDATE tasks SET finding_generation = finding_generation + 1 WHERE id = ?').run(task.id)
    const written = await (service as any).writeSchedulerTaskStateAsync(workspaceId, task, {
      metadata: { ...task.metadata, findingDecision: 'stale' },
      expectedFindingGeneration: '0', eventReason: 'stale_finding_generation_test'
    })
    assert.equal(written, false)
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.findingDecision, undefined)
  } finally {
    await db.close()
  }
})

test('wake-failure fallback does not wake its candidate after another dispatcher fills the unpinned row', async () => {
  const { db, service, calls } = await newService()
  try {
    const workspaceId = 'ws-dispatch-fallback-race'
    service.upsertWorkspace({ id: workspaceId, title: 'Dispatch fallback race', paths: ['/tmp/ws-dispatch-fallback-race'] })
    const failed = await registerBoundAgent(service, workspaceId, 'sess-failed', 1)
    const candidateA = await registerBoundAgent(service, workspaceId, 'sess-candidate-a', 2)
    const candidateB = await registerBoundAgent(service, workspaceId, 'sess-candidate-b', 3)
    const draft = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Fallback assignment race',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const failedMetadata = buildIdleWakeAssignmentMetadata({ task: draft, agent: failed, reason: 'initial assignment', now: '2026-09-17T00:00:00.000Z' })
    await (service as any).writeSchedulerTaskStateAsync(workspaceId, draft, {
      status: 'ready',
      metadata: failedMetadata,
      eventReason: 'test_prepare_failed_assignment'
    })
    const prepared = await service.getTaskByIdAsync(draft.id)
    assert.equal(prepared?.status, 'ready', 'fixture reaches the fallback window regardless of the writer return contract')
    assert.equal(prepared?.metadata?.assignedAgentId, failed.id)
    calls.length = 0

    const originalAssign = (service as any).assignTaskForIdleWakeAsync.bind(service)
    const originalWrite = (service as any).writeSchedulerTaskStateAsync.bind(service)
    let competingAgent: AgentInstanceRecord | undefined
    let fallbackCandidate: AgentInstanceRecord | undefined
    ;(service as any).assignTaskForIdleWakeAsync = async (
      wsId: string,
      task: any,
      selected: AgentInstanceRecord,
      reason: string
    ) => {
      fallbackCandidate = selected
      competingAgent = [candidateA, candidateB].find((agent) => agent.id !== selected.id)
      assert.ok(competingAgent, 'fixture has a second dispatchable candidate')
      const competingMetadata = buildIdleWakeAssignmentMetadata({
        task,
        agent: competingAgent,
        reason: 'ordinary idle dispatcher won the fallback window',
        now: '2026-09-17T00:00:00.100Z'
      })
      await originalWrite(wsId, task, {
        metadata: competingMetadata,
        eventReason: 'idle_agent_dispatched'
      })
      const filled = await service.getTaskByIdAsync(task.id)
      assert.ok(filled)
      assert.equal(filled.metadata?.assignedAgentId, competingAgent.id, 'the ordinary dispatcher fills the unpinned row')
      const fallbackAssignment = await originalAssign(wsId, filled, selected, reason)
      assert.equal(fallbackAssignment, null, 'the fallback candidate loses when a different agent already owns the row')
      return fallbackAssignment
    }

    const recovered = await (service as any).recoverFailedRoleReadyWakeAsync({
      workspaceId,
      taskId: draft.id,
      listId: `work::workspace-${workspaceId}`,
      title: draft.title,
      status: 'ready',
      failedAgent: failed,
      failedTarget: 'tns-dispatch-cas:0.1',
      failedReason: 'target_shell_prompt_no_agent_cli',
      triggerReason: 'role_ready'
    })
    assert.equal(recovered, false, 'the fallback attempt loses once another dispatcher owns the row')
    assert.ok(competingAgent)
    assert.ok(fallbackCandidate)
    const stored = await service.getTaskByIdAsync(draft.id)
    assert.equal(stored?.metadata?.assignedAgentId, competingAgent.id)
    assert.equal((stored?.metadata?.routing as Record<string, unknown>)?.assignedAgentId, competingAgent.id)
    assert.equal((stored?.metadata?.dispatchDecision as Record<string, unknown>)?.assignedAgentId, competingAgent.id)
    assert.equal(stored?.metadata?.directedWakeRedelivery, undefined)
    assert.equal(
      calls.some((call) => call[0] === 'paste-buffer' && call.includes(`tns-dispatch-cas:0.${fallbackCandidate!.id === candidateA.id ? 2 : 3}`)),
      false,
      'the losing fallback candidate is not woken'
    )
  } finally {
    await db.close()
  }
})
