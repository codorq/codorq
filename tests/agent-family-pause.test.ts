import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

const semantic = {
  enabled: false,
  provider: 'local-hash' as const,
  model: 'test',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function registerAgent(service: MemoryService, workspaceId: string, family: 'claude' | 'codex', sessionId: string) {
  const agent = await service.registerAgentInstance({ workspaceId, family, roles: ['dev'], sessionId })
  providers.get(service)?.declare({ id: family === 'claude' ? '%1' : '%2', session: `codorq-${workspaceId}`, window: 0, index: family === 'claude' ? 1 : 2, family })
  await service.startRuntimeSessionAsync({
    workspaceId,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: `codorq-${workspaceId}`,
    primaryWindowIndex: 0,
    primaryPaneId: family === 'claude' ? '%1' : '%2'
  })
  await service.createTerminalBinding({
    workspaceId,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: `codorq-${workspaceId}`,
    tmuxWindowIndex: 0,
    tmuxPaneIndex: family === 'claude' ? 1 : 2
  })
  return agent
}

test('family pause excludes dispatch and workspace_my_work until resumed', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: true,
    agentHeartbeatTtlMs: 60_000,
    semantic,
    policy: 'default',
    sensitivity: 'private',
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  providers.set(service, provider)
  try {
    const workspaceId = 'ws-family-pause'
    service.upsertWorkspace({ id: workspaceId, title: 'Family Pause', paths: ['/tmp/ws-family-pause'] })
    const claude = await registerAgent(service, workspaceId, 'claude', 'sess-claude')
    const codex = await registerAgent(service, workspaceId, 'codex', 'sess-codex')

    const paused = await service.setWorkspaceFamilyPauseAsync({
      workspaceId,
      family: 'claude',
      paused: true,
      reason: 'provider quota exhausted',
      until: 'quota reset'
    })
    assert.equal(paused.familyPauses.length, 1)
    assert.equal(paused.familyPauses[0].family, 'claude')
    assert.equal(paused.familyPauses[0].reason, 'provider quota exhausted')

    const claudeWork = await service.workspaceMyWork(workspaceId, claude.id)
    assert.equal(claudeWork.ok, false)
    assert.equal(claudeWork.errorCode, 'agent_family_paused')

    const codexWork = await service.workspaceMyWork(workspaceId, codex.id)
    assert.equal(codexWork.ok, true)

    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(workspaceId)
    assert.equal(dispatchable.some((agent) => agent.id === claude.id), false)
    assert.equal(dispatchable.some((agent) => agent.id === codex.id), true)
    assert.equal(diagnostics.find((entry) => entry.agentId === claude.id)?.reason, 'family_paused')

    const graph = {
      list: null,
      tasks: [{
        id: 'task-role-ready',
        title: 'Role ready task',
        status: 'ready',
        priority: 1,
        complexity: 2,
        metadata: { workspaceId, requiredRoles: ['dev'] },
        blockedBy: [],
        dependsOn: []
      }],
      dependencies: []
    } as any
    const bindings = await service.listTerminalBindings(workspaceId)
    const selected = selectRoleReadyWakeCandidate({
      task: graph.tasks[0],
      graph,
      workspace: { leadAgentId: undefined },
      bindings,
      agents: [claude, codex],
      // The cheapest capable agent would win on routing alone, so only the pause can exclude it.
      agentRoutingScores: new Map([[claude.id, 2], [codex.id, 5]]),
      occupiedAgentIds: new Set(),
      pausedFamilies: new Set(['claude'])
    })
    assert.equal(selected?.agent.id, codex.id, 'role-ready selection skips the paused family even when routing would prefer it')

    assert.throws(() => {
      service.createTask({
        listId: `work::workspace-${workspaceId}`,
        title: 'Paused family direct task',
        status: 'ready',
        metadata: {
          workspaceId,
          requiredRoles: ['dev'],
          assignedAgentId: claude.id,
          acceptanceCriteria: ['AC'],
          testPlan: ['TP']
        }
      })
    }, /family claude is paused/)

    const forced = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Forced paused family direct task',
      status: 'ready',
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        assignedAgentId: claude.id,
        forceAssignment: true,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    assert.equal(forced.metadata?.assignedAgentId, claude.id)

    await service.setWorkspaceFamilyPauseAsync({ workspaceId, family: 'claude', paused: false })
    const resumedWork = await service.workspaceMyWork(workspaceId, claude.id)
    assert.equal(resumedWork.ok, true)
    const resumedDispatch = await service.getDispatchableAgentsAsync(workspaceId)
    assert.equal(resumedDispatch.dispatchable.some((agent) => agent.id === claude.id), true)
  } finally {
    await service.close()
    await db.close()
  }
})

test('individual pause diagnostic takes precedence over family pause', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: true,
    agentHeartbeatTtlMs: 60_000,
    semantic,
    policy: 'default',
    sensitivity: 'private',
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  providers.set(service, provider)
  try {
    const workspaceId = 'ws-family-pause-precedence'
    service.upsertWorkspace({ id: workspaceId, title: 'Family Pause Precedence', paths: ['/tmp/ws-family-pause-precedence'] })
    const claude = await registerAgent(service, workspaceId, 'claude', 'sess-claude')
    await service.updateAgentInstanceAsync({ agentId: claude.id, metadata: { paused: true } })
    await service.setWorkspaceFamilyPauseAsync({ workspaceId, family: 'claude', paused: true, reason: 'provider outage' })

    const { diagnostics } = await service.getDispatchableAgentsAsync(workspaceId)
    assert.equal(diagnostics.find((entry) => entry.agentId === claude.id)?.reason, 'paused')
  } finally {
    await service.close()
    await db.close()
  }
})
