process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function newService() {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    // Recorded calls are the wake witness, so fixture topology answers stay out of them.
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  providers.set(service, provider)
  return { db, service, calls, provider }
}

async function registerBoundAgent(
  service: MemoryService,
  wsId: string,
  session: string,
  tmux: { name: string; win: number; pane: number },
  roles: Array<'lead' | 'dev' | 'reviewer' | 'qa'>,
  family: 'claude' | 'codex' | 'antigravity' = 'claude'
) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family, roles, sessionId: session, metadata: { displayName: `agent-${session}` } })
  providers.get(service)?.declare({ id: namespacedPaneId(tmux.pane), session: tmux.name, window: tmux.win, index: tmux.pane, family })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    primaryWindowIndex: tmux.win,
    primaryPaneId: namespacedPaneId(tmux.pane)
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    tmuxWindowIndex: tmux.win,
    tmuxPaneIndex: tmux.pane
  })
  return agent
}

const schedulerRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)

const skipReasons = (service: MemoryService, wsId: string) =>
  schedulerRows(service, wsId)
    .map((row) => (typeof row.message === 'string' ? row.message : ''))
    .filter((m) => m.includes('skipped') || m.includes('wake'))

// SANITY: a plain ready task assigned to a bound dev must wake (this is the
// existing, working path). If this fails, the harness itself cannot wake.
test('repro sanity: ready task assigned to a bound dev triggers a terminal wake', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wake-repro-dev'
    service.upsertWorkspace({ id: wsId, title: 'Wake repro dev', paths: ['/tmp/ws-wake-repro-dev'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wr-d', win: 0, pane: 1 }, ['dev'])
    calls.length = 0

    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Ready dev task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    assert.ok(calls.length > 0, `expected a terminal wake for a ready dev assignment; scheduler rows: ${JSON.stringify(skipReasons(service, wsId))}`)
  } finally {
    await db.close()
  }
})

// REPRO TARGET: a ready_for_qa task pinned to a live, bound, SoD-clean QA agent
// (exactly the lead re-pin scenario that bounced during the 481cb2e9 roulette).
// This asserts the wake is delivered. If it fails, the failure message captures
// the exact skip reason (no-terminal-control / ghost / no-actionable-work).
test('repro target: ready_for_qa task pinned to a bound QA agent triggers a terminal wake', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wake-repro-qa'
    service.upsertWorkspace({ id: wsId, title: 'Wake repro qa', paths: ['/tmp/ws-wake-repro-qa'] })
    // Lead drives every transition (isLead exempts role/SoD gates), so the walk to
    // ready_for_qa is not blocked by multi-agent routing. Two bound QA candidates are
    // registered so the automatic role-ready wake (which now picks a dispatchable
    // antigravity agent by default, d81badf1) claims one of them, and the lead's
    // explicit re-pin targets the OTHER one — an assignedAgentId change distinct from
    // whatever auto-selection already did, exactly the re-pin scenario under test.
    const lead = await registerBoundAgent(service, wsId, 'sess-lead', { name: 'tns-codorq-wr-lead', win: 0, pane: 1 }, ['lead', 'dev', 'reviewer'], 'claude')
    const qaA = await registerBoundAgent(service, wsId, 'sess-qa-a', { name: 'tns-codorq-wr-qa-a', win: 0, pane: 3 }, ['qa'], 'antigravity')
    const qaB = await registerBoundAgent(service, wsId, 'sess-qa-b', { name: 'tns-codorq-wr-qa-b', win: 0, pane: 4 }, ['qa'], 'antigravity')

    const taskId = 'repro-qa-task'
    service.createTask({
      id: taskId,
      listId: `work::workspace-${wsId}`,
      title: 'Task heading to QA',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: lead.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: lead.id })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: lead.id })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: lead.id })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: lead.id })
    await tick()
    calls.length = 0

    // Lead re-pins QA to whichever bound candidate automatic role-ready selection did
    // NOT already claim, so the re-pin is a real assignedAgentId change.
    const afterAutoAssign = service['getTaskById'](taskId)
    const autoAssignedId = afterAutoAssign?.metadata?.assignedAgentId as string | undefined
    const qa = autoAssignedId === qaA.id ? qaB : qaA

    service.updateTask({
      id: taskId,
      actorAgentId: lead.id,
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], assignedAgentId: qa.id }
    })
    await tick()

    assert.ok(
      calls.length > 0,
      `expected a terminal wake when a ready_for_qa task is pinned to a bound QA agent; ` +
      `tmux calls=${calls.length}; scheduler wake rows: ${JSON.stringify(skipReasons(service, wsId))}`
    )
  } finally {
    await db.close()
  }
})

// PRODUCTION FAILURE MODE: the assignee is registered+active but its terminal
// binding decayed (missing/stale) — exactly the overnight binding-decay symptom.
// The wake is then SKIPPED with a no-terminal-control reason and NO tmux injection
// lands. This is why production shows "0 sent" even though the wake IS wired: the
// fix belongs in binding freshness (4ffce8fc), not in the wake wiring.
test('production repro: re-pin to an active agent whose binding decayed is skipped, not sent', async () => {
  const { db, service, calls, provider } = await newService()
  try {
    const wsId = 'ws-wake-repro-decay'
    service.upsertWorkspace({ id: wsId, title: 'Wake repro decay', paths: ['/tmp/ws-wake-repro-decay'] })
    const lead = await registerBoundAgent(service, wsId, 'sess-lead', { name: 'tns-codorq-wr-lead2', win: 0, pane: 1 }, ['lead', 'dev', 'reviewer'], 'claude')
    // QA agent is registered + has a runtime session (active) but NO terminal
    // binding — the decayed-binding state a live agent falls into overnight.
    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['qa'], sessionId: 'sess-qa2' })
    provider.declare({ id: '%900009', session: 'tns-codorq-wr-qa2', window: 0, index: 9, family: 'antigravity' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: qa.id, sessionId: 'sess-qa2', tmuxSessionName: 'tns-codorq-wr-qa2', primaryWindowIndex: 0, primaryPaneId: '%900009' })
    provider.retire('%900009')

    const taskId = 'repro-decay-task'
    service.createTask({
      id: taskId,
      listId: `work::workspace-${wsId}`,
      title: 'Task heading to QA (decayed assignee)',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: lead.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: lead.id })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: lead.id })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: lead.id })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: lead.id })
    await tick()
    calls.length = 0

    service.updateTask({
      id: taskId,
      actorAgentId: lead.id,
      metadata: { workspaceId: wsId, requiredRoles: ['qa'], assignedAgentId: qa.id }
    })
    await tick()

    // The wake path may run a read-only pane scan (list-panes) looking for a
    // rebind candidate; only actual injection commands are forbidden here.
    const injectionCalls = calls.filter((call) =>
      call[0] === 'set-buffer' || call[0] === 'paste-buffer' || call[0] === 'send-keys'
    )
    assert.equal(injectionCalls.length, 0, 'a decayed-binding assignee must not receive a real tmux injection')
    assert.ok(
      skipReasons(service, wsId).some((m) =>
        m.includes('no-terminal-control') || m.includes('missing_binding') || m.includes('no candidate panes')),
      `expected a no-terminal-control/missing_binding skip for the decayed assignee; rows: ${JSON.stringify(skipReasons(service, wsId))}`
    )
  } finally {
    await db.close()
  }
})
