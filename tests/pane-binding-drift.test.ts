process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import {
  ensureTerminalBindingFromPaneEvidenceAsync,
  findOtherLiveAgentAtPaneCoordinatesAsync
} from '../src/core/terminal-bindings.js'
import { verifyRegisteredPaneBinding } from '../src/mcp/server.js'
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

async function newService(opts: { tmuxRunner?: TmuxRunner } = {}) {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const configuredRunner = opts.tmuxRunner
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: configuredRunner
      ? (args) => {
        const result = configuredRunner(args)
        if (!provider.evidence(args)) calls.push([...args])
        return provider.merge(args, result)
      }
      : (args) => provider.evidence(args) ?? (calls.push([...args]), { status: 0, stdout: '', stderr: '' })
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function registerBoundAgent(
  service: MemoryService,
  wsId: string,
  session: string,
  tmux: { name: string; win: number; pane: number },
  roles: Array<'lead' | 'dev' | 'reviewer' | 'qa'> = ['dev']
) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles, sessionId: session })
  providers.get(service)?.declare({ id: namespacedPaneId(tmux.pane), session: tmux.name, window: tmux.win, index: tmux.pane, family: 'claude' })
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

// Task 308d658a AC4: a resolved wake target pane bound to a DIFFERENT live agent must be refused
// with a distinct reason and alert the lead, not delivered and reported as "target busy".
test('legacy coordinate-only wake to a drifted binding pointing at another live agent pane is refused, not misreported as busy', async () => {
  // The pane must look genuinely busy for the misclassification this task fixes to be
  // reachable at all: hasVisibleAgentWorkInPane gates the check this guard sits inside.
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: '• Working (5s · esc to interrupt)\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service, calls } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-pbd-conflict'
    service.upsertWorkspace({ id: wsId, title: 'Pane binding conflict', paths: [`/tmp/${wsId}`] })
    const agentA = await registerBoundAgent(service, wsId, 'sess-a', { name: 'tns-codorq-pbd', win: 0, pane: 1 })
    const agentB = await registerBoundAgent(service, wsId, 'sess-b', { name: 'tns-codorq-pbd', win: 0, pane: 2 })

    // Simulate the observed drift: B's stored binding now points at A's live pane.
    // Explicit legacy coordinate-only rows: modern stable IDs would heal B back to pane 2.
    // Keep current provider/session proof; only these two collision rows lack stable IDs.
    db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = NULL WHERE agent_id IN (?, ?)').run(agentA.id, agentB.id)
    db.raw().prepare(`
      UPDATE terminal_bindings SET tmux_pane_index = 1 WHERE agent_id = ?
    `).run(agentB.id)

    calls.length = 0
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Drifted-binding assigned task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agentB.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'the drifted target must never receive the wake injection')
    assert.equal(calls.filter((c) => c[0] === 'set-buffer' || c[0] === 'send-keys').length, 0, 'no buffer or key write may reach a foreign target')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('target_pane_bound_to_different_agent')
      ),
      'refusal is recorded with the distinct binding-conflict reason, not target_busy_agent_work_visible'
    )
    assert.ok(
      schedulerRows(service, wsId).every((row) =>
        !(typeof row.message === 'string' && row.message.includes('target_busy_agent_work_visible'))
      ),
      'the drifted delivery must never be classified as ordinary busy-pane backoff'
    )

    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 50)
    assert.ok(
      leadRows.some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Pane binding conflict') &&
        row.message.includes(agentB.id) &&
        row.message.includes(agentA.id)
      ),
      'a binding-conflict alert naming both agents reaches the lead channel'
    )
    void task
  } finally {
    await db.close()
  }
})

// Regression for finding 26e6aa9b: the busy-pane test above only reaches the conflict check
// because hasVisibleAgentWorkInPane gated it. A drifted binding onto an otherwise QUIET pane
// must be refused too -- AC4 does not limit the safety property to visibly busy panes.
test('legacy coordinate-only wake to a drifted binding pointing at a QUIET other-live-agent pane is refused, not delivered', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-pbd-conflict-quiet'
    service.upsertWorkspace({ id: wsId, title: 'Pane binding conflict quiet', paths: [`/tmp/${wsId}`] })
    const agentA = await registerBoundAgent(service, wsId, 'sess-a-quiet', { name: 'tns-codorq-pbdq', win: 0, pane: 1 })
    const agentB = await registerBoundAgent(service, wsId, 'sess-b-quiet', { name: 'tns-codorq-pbdq', win: 0, pane: 2 })

    // Simulate the observed drift: B's stored binding now points at A's live pane, which is
    // quiet (the default mock tmuxRunner reports no visible work).
    // Explicit legacy coordinate-only rows: modern stable IDs would heal B back to pane 2.
    // Keep current provider/session proof; only these two collision rows lack stable IDs.
    db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = NULL WHERE agent_id IN (?, ?)').run(agentA.id, agentB.id)
    db.raw().prepare(`
      UPDATE terminal_bindings SET tmux_pane_index = 1 WHERE agent_id = ?
    `).run(agentB.id)

    calls.length = 0
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Drifted-binding assigned task onto a quiet pane',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agentB.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'the drifted target must never receive the wake injection, even quiet')
    assert.equal(calls.filter((c) => c[0] === 'set-buffer' || c[0] === 'send-keys').length, 0, 'no buffer or key write may reach a foreign target')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('target_pane_bound_to_different_agent')
      ),
      'a quiet drifted pane is refused with the distinct binding-conflict reason too'
    )

    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 50)
    assert.ok(
      leadRows.some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Pane binding conflict') &&
        row.message.includes(agentB.id) &&
        row.message.includes(agentA.id)
      ),
      'a binding-conflict alert naming both agents reaches the lead channel for the quiet case too'
    )
    void task
  } finally {
    await db.close()
  }
})

// Task 308d658a AC5 (register-time half): agent A bound to pane X, agent B's stored binding
// drifted onto the same pane X, B re-registers with primaryPaneId alone naming its own pane Y --
// B must end up bound to Y, with A's binding untouched.
test('re-registering with the correct primaryPaneId alone corrects a drifted binding without touching the other agent', async () => {
  const paneListing = [
    `${namespacedPaneId(1)}\ttns-codorq-pbd2\t0\t1\tcl-a\t/tmp\tnode`,
    `${namespacedPaneId(2)}\ttns-codorq-pbd2\t0\t2\tcl-b\t/tmp\tnode`
  ].join('\n')
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'list-panes' && args.includes('-a')) return { status: 0, stdout: paneListing, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-pbd-correct'
    service.upsertWorkspace({ id: wsId, title: 'Pane binding correction', paths: [`/tmp/${wsId}`] })
    const agentA = await registerBoundAgent(service, wsId, 'sess-a2', { name: 'tns-codorq-pbd2', win: 0, pane: 1 })
    const agentB = await registerBoundAgent(service, wsId, 'sess-b2', { name: 'tns-codorq-pbd2', win: 0, pane: 2 })
    db.raw().prepare(`UPDATE terminal_bindings SET tmux_pane_index = 1 WHERE agent_id = ?`).run(agentB.id)

    const deps = (service as any).terminalBindingsDeps()
    // primaryPaneId alone (task's own AC3): the live tmux lookup for B's actual pane succeeds
    // because the test tmuxRunner reports pane 2 as B's namespaced pane id.
    const corrected = await ensureTerminalBindingFromPaneEvidenceAsync(deps, {
      workspaceId: wsId,
      agentId: agentB.id,
      sessionId: 'sess-b2',
      primaryPaneId: namespacedPaneId(2)
    })

    assert.ok(corrected)
    assert.equal(corrected!.tmuxPaneIndex, 2, 'B is corrected to its own pane')

    const bindingA = await service.getTerminalBinding(agentA.id, wsId)
    assert.equal(bindingA?.tmuxPaneIndex, 1, "A's binding is untouched")
    const bindingB = await service.getTerminalBinding(agentB.id, wsId)
    assert.equal(bindingB?.tmuxPaneIndex, 2, "B's stored binding now matches its real pane")
  } finally {
    await db.close()
  }
})

// Task 308d658a AC1/AC2: when register cannot verify the resulting binding against the supplied
// primaryPaneId, it must surface that loudly rather than a bare ok:true (the reported defect).
test('verifyRegisteredPaneBinding surfaces a warning when the stored binding disagrees with the supplied primaryPaneId', async () => {
  const warnings: unknown[] = []
  const sessionService = {
    getTerminalBinding: async () => ({
      id: 'b1',
      workspaceId: 'ws',
      agentId: 'agent-1',
      status: 'live' as const,
      tmuxSessionName: 'tns-codorq-pbd-verify',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 7,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z'
    }),
    resolveTmuxPaneByIdAsync: async () => ({ tmuxSessionName: 'tns-codorq-pbd-verify', tmuxWindowIndex: 1, tmuxPaneIndex: 9 })
  } as any

  const outcome = await verifyRegisteredPaneBinding('agent-1', 'ws', '%679', sessionService, {
    warn: (...args: unknown[]) => { warnings.push(args) }
  })

  assert.ok(outcome.paneBindingWarning, 'a mismatched binding must produce a loud warning, not silent ok:true')
  assert.match(outcome.paneBindingWarning!, /tns-codorq-pbd-verify:1\.9/)
  assert.match(outcome.paneBindingWarning!, /tns-codorq-pbd-verify:1\.7/)
  assert.equal(warnings.length, 1)
})

test('verifyRegisteredPaneBinding is silent when the stored binding already matches the supplied primaryPaneId', async () => {
  const sessionService = {
    getTerminalBinding: async () => ({
      id: 'b1',
      workspaceId: 'ws',
      agentId: 'agent-1',
      status: 'live' as const,
      tmuxSessionName: 'tns-codorq-pbd-verify',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 9,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z'
    }),
    resolveTmuxPaneByIdAsync: async () => ({ tmuxSessionName: 'tns-codorq-pbd-verify', tmuxWindowIndex: 1, tmuxPaneIndex: 9 })
  } as any

  const outcome = await verifyRegisteredPaneBinding('agent-1', 'ws', '%679', sessionService)

  assert.equal(outcome.paneBindingWarning, undefined)
  assert.deepEqual(outcome.boundPane, { tmuxSessionName: 'tns-codorq-pbd-verify', tmuxWindowIndex: 1, tmuxPaneIndex: 9 })
})

test('verifyRegisteredPaneBinding warns when the live pane cannot be resolved and no binding exists at all', async () => {
  const sessionService = {
    getTerminalBinding: async () => null,
    resolveTmuxPaneByIdAsync: async () => null
  } as any

  const outcome = await verifyRegisteredPaneBinding('agent-1', 'ws', '%679', sessionService)

  assert.ok(outcome.paneBindingWarning, 'an unverifiable pane with no binding at all must not be a silent success')
  assert.equal(outcome.boundPane, undefined)
})

test('findOtherLiveAgentAtPaneCoordinatesAsync finds a different live agent at the same coordinates', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-pbd-find'
    service.upsertWorkspace({ id: wsId, title: 'Find conflict', paths: [`/tmp/${wsId}`] })
    const agentA = await registerBoundAgent(service, wsId, 'sess-a3', { name: 'tns-codorq-pbd3', win: 0, pane: 1 })
    const deps = (service as any).terminalBindingsDeps()

    const conflict = await findOtherLiveAgentAtPaneCoordinatesAsync(deps, {
      agentId: 'someone-else',
      tmuxPaneId: namespacedPaneId(1),
      tmuxSessionName: 'tns-codorq-pbd3',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    assert.equal(conflict?.id, agentA.id)
  } finally {
    await db.close()
  }
})
