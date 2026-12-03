import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { agentOperatorIdentityValues } from '../src/core/scheduler-assignment.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'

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

async function newService() {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    // Hermetic tmux: dispatchability checks consult the live tmux server for
    // pane snapshots; without a stub the test's synthetic pane ids collide
    // with (or vanish from) the operator's real tmux and the assertions flake.
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, { status: 0, stdout: '', stderr: '' })
  })
  providers.set(service, provider)
  return { db, service }
}

// Force both agents to share an operator identity value, mirroring the
// warm-restart reclaim collision the finding describes.
async function shareLabel(service: MemoryService, staleId: string, currentId: string, label: string) {
  await service.updateAgentInstanceAsync({ agentId: staleId, metadata: { operatorLabel: label, displayName: label } })
  await service.updateAgentInstanceAsync({ agentId: currentId, metadata: { operatorLabel: label, displayName: label } })
}

async function sharesIdentity(service: MemoryService, a: { id: string }, b: { id: string }): Promise<boolean> {
  const [ra, rb] = await Promise.all([
    service.getAgentInstanceByIdAsync(a.id),
    service.getAgentInstanceByIdAsync(b.id)
  ])
  if (!ra || !rb) return false
  const av = agentOperatorIdentityValues(ra)
  const bv = agentOperatorIdentityValues(rb)
  return [...av].some((v) => bv.has(v))
}

test('session_start retire: stale same-label agent with no live binding is retired', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dup-retire'
    service.upsertWorkspace({ id: wsId, title: 'Dup retire', paths: ['/tmp/ws-dup-retire'] })

    const stale = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const current = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await shareLabel(service, stale.id, current.id, 'cl-dup-retire')
    assert.equal(await sharesIdentity(service, stale, current), true, 'precondition: agents share an operator label')

    // current holds the live pane binding; stale holds none (binding transferred away).
    await service.createTerminalBinding({ workspaceId: wsId, agentId: current.id, tmuxSessionName: 'tns-dup', tmuxPaneIndex: 0 })

    const retired = await service.retireStaleUnboundLabelDuplicatesAsync({
      workspaceId: wsId,
      agentId: current.id,
      includeReplacementLinks: true
    })
    assert.deepEqual(retired, [stale.id])
    assert.equal((await service.getAgentInstanceByIdAsync(stale.id))?.status, 'expired')
    assert.equal((await service.getAgentInstanceByIdAsync(current.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('session_start retire: a same-label agent that still holds a live binding is never retired', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dup-keep'
    service.upsertWorkspace({ id: wsId, title: 'Dup keep', paths: ['/tmp/ws-dup-keep'] })

    const other = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const current = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await shareLabel(service, other.id, current.id, 'cl-dup-keep')
    assert.equal(await sharesIdentity(service, other, current), true, 'precondition: agents share an operator label')

    // Both occupy distinct live panes — a genuinely separate agent must be spared.
    await service.createTerminalBinding({ workspaceId: wsId, agentId: other.id, tmuxSessionName: 'tns-dup', tmuxPaneIndex: 0 })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: current.id, tmuxSessionName: 'tns-dup', tmuxPaneIndex: 1 })

    const retired = await service.retireStaleUnboundLabelDuplicatesAsync({
      workspaceId: wsId,
      agentId: current.id,
      includeReplacementLinks: true
    })
    assert.deepEqual(retired, [])
    assert.equal((await service.getAgentInstanceByIdAsync(other.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('session_start retire: no-op until the current agent itself holds a live binding', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dup-noop'
    service.upsertWorkspace({ id: wsId, title: 'Dup noop', paths: ['/tmp/ws-dup-noop'] })

    const stale = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const current = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await shareLabel(service, stale.id, current.id, 'cl-dup-noop')
    assert.equal(await sharesIdentity(service, stale, current), true, 'precondition: agents share an operator label')

    // Current has not bound a pane yet: we cannot tell who occupies the pane, so retire nothing.
    const retired = await service.retireStaleUnboundLabelDuplicatesAsync({
      workspaceId: wsId,
      agentId: current.id,
      includeReplacementLinks: true
    })
    assert.deepEqual(retired, [])
    assert.equal((await service.getAgentInstanceByIdAsync(stale.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('session_start retire: explicit retirement permits replacement of a same-pane duplicate', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dup-same-pane-session'
    service.upsertWorkspace({ id: wsId, title: 'Dup same pane session', paths: ['/tmp/ws-dup-same-pane-session'] })

    const stale = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    providers.get(service)?.declare({ id: namespacedPaneId(574), session: 'tns-codorq-runtime', window: 1, index: 574, family: 'claude' })

    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: stale.id,
      sessionId: 'claude-codorq-runtime-487',
      primaryPaneId: '%900574',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 1
    })
    assert.equal((await service.getAgentInstanceByIdAsync(stale.id))?.status, 'active')
    // Register the successor after the predecessor session starts; otherwise session-start
    // housekeeping may already retire the unbound successor before explicit rotation.
    const current = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await shareLabel(service, stale.id, current.id, 'cl-codorq-zeta')
    await service.unregisterAgentInstanceAsync(stale.id, 'rotate', current.id)

    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: current.id,
      sessionId: 'claude-codorq-runtime-485',
      primaryPaneId: '%900574',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 1
    })

    assert.equal((await service.getAgentInstanceByIdAsync(stale.id))?.status, 'expired')
    assert.equal((await service.listTerminalBindings(wsId)).some((binding) => binding.agentId === stale.id && binding.status === 'live'), false)
    assert.equal((await service.getAgentInstanceByIdAsync(current.id))?.status, 'active')

    const report = await service.workspaceIdleReport(wsId)
    assert.equal(report.idleAgents.some((agent) => agent.id === current.id), true)
    assert.equal(
      report.nonDispatchableDiagnostics?.some((diag) =>
        [stale.id, current.id].includes(diag.agentId) &&
        (diag.reason === 'duplicate_identity' || diag.reason === 'no_current_channel_state')
      ),
      false
    )
  } finally {
    await db.close()
  }
})

test('session_start retire: replaced-by-current evidence retires stale identity even when labels drift', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dup-replaced-drift'
    service.upsertWorkspace({ id: wsId, title: 'Dup replaced drift', paths: ['/tmp/ws-dup-replaced-drift'] })

    const stale = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { operatorLabel: 'cl-codorq-old', displayName: 'cl-codorq-old' }
    })
    const current = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { operatorLabel: 'cl-codorq-zeta', displayName: 'cl-codorq-zeta' }
    })
    providers.get(service)?.declare({ id: namespacedPaneId(574), session: 'tns-codorq-runtime', window: 1, index: 574, family: 'claude' })

    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: current.id,
      sessionId: 'claude-codorq-runtime-485',
      primaryPaneId: '%900574',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 1
    })
    db.raw().prepare(`
      INSERT INTO terminal_bindings (
        id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index,
        tmux_pane_index, last_heartbeat_at, status, replaced_by_agent_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'replaced', ?, ?, ?)
    `).run(
      'stale-replaced-by-current',
      wsId,
      stale.id,
      null,
      'codorq-runtime',
      1,
      574,
      new Date().toISOString(),
      current.id,
      new Date().toISOString(),
      new Date().toISOString()
    )

    const retired = await service.retireStaleUnboundLabelDuplicatesAsync({
      workspaceId: wsId,
      agentId: current.id,
      includeReplacementLinks: true
    })

    assert.deepEqual(retired, [stale.id])
    assert.equal((await service.getAgentInstanceByIdAsync(stale.id))?.status, 'expired')
    const report = await service.workspaceIdleReport(wsId)
    assert.equal(
      report.nonDispatchableDiagnostics?.some((diag) =>
        diag.agentId === stale.id && diag.reason === 'no_current_channel_state'
      ),
      false
    )
  } finally {
    await db.close()
  }
})

test('mergeLiveSamePaneDuplicatesAsync keeps the identity holding in-progress work over a fresher heartbeat', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-merge-work-wins'
    service.upsertWorkspace({ id: wsId, title: 'Merge work wins', paths: ['/tmp/ws-merge-work-wins'] })

    const holder = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const idle = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })

    // Backdate holder's heartbeat so idle is the fresher identity by heartbeat alone.
    const olderTime = new Date(Date.now() - 5000).toISOString()
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(olderTime, holder.id)

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)
    `).run('bind-holder', wsId, holder.id, null, 'merge-pane', 0, 7, now, now)
    db.raw().prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)
    `).run('bind-idle', wsId, idle.id, null, 'merge-pane', 0, 7, now, now)

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Held task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: holder.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: holder.id })

    const merged = await service.mergeLiveSamePaneDuplicatesAsync(wsId)

    assert.deepEqual(merged, [{ keptAgentId: holder.id, retiredAgentId: idle.id }])
    assert.equal((await service.getAgentInstanceByIdAsync(holder.id))?.status, 'active')
    assert.equal((await service.getAgentInstanceByIdAsync(idle.id))?.status, 'expired')
  } finally {
    await db.close()
  }
})

test('mergeLiveSamePaneDuplicatesAsync never auto-merges a pane group that includes a lead identity', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-merge-lead-protected'
    service.upsertWorkspace({ id: wsId, title: 'Merge lead protected', paths: ['/tmp/ws-merge-lead-protected'] })

    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'] })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id })
    const other = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })

    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)
    `).run('bind-lead', wsId, lead.id, null, 'lead-pane', 0, 8, now, now)
    db.raw().prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)
    `).run('bind-other', wsId, other.id, null, 'lead-pane', 0, 8, now, now)

    const merged = await service.mergeLiveSamePaneDuplicatesAsync(wsId)

    assert.deepEqual(merged, [], 'a pane group containing a lead identity must be left for operator/lead review, not auto-merged')
    assert.equal((await service.getAgentInstanceByIdAsync(lead.id))?.status, 'active')
    assert.equal((await service.getAgentInstanceByIdAsync(other.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('session_start retire: distinct live session pane is not retired without terminal binding', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dup-distinct-session'
    service.upsertWorkspace({ id: wsId, title: 'Dup distinct session', paths: ['/tmp/ws-dup-distinct-session'] })

    const other = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const current = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await shareLabel(service, other.id, current.id, 'cl-dup-distinct-session')
    providers.get(service)?.declare({ id: namespacedPaneId(11), session: 'tns-codorq-runtime', window: 0, index: 11, family: 'claude' })
    providers.get(service)?.declare({ id: namespacedPaneId(12), session: 'tns-codorq-runtime', window: 0, index: 12, family: 'claude' })

    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: other.id,
      sessionId: 'other-live-session',
      primaryPaneId: '%900011',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 0
    })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: current.id,
      sessionId: 'current-live-session',
      primaryPaneId: '%900012',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 0
    })

    assert.equal((await service.getAgentInstanceByIdAsync(other.id))?.status, 'active')
    assert.equal((await service.getAgentInstanceByIdAsync(current.id))?.status, 'active')
  } finally {
    await db.close()
  }
})
