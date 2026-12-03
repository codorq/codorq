process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()
const declarePane = (service: MemoryService, session: string, index: number) =>
  providers.get(service)?.declare({ id: namespacedPaneId(index), session, window: 0, index, family: 'claude' })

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
    tmuxRunnerAsync: provider.observationRunner(),
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  providers.set(service, provider)
  return { db, service }
}

async function shareLabel(service: MemoryService, aId: string, bId: string, label: string) {
  await service.updateAgentInstanceAsync({ agentId: aId, metadata: { operatorLabel: label, displayName: label } })
  await service.updateAgentInstanceAsync({ agentId: bId, metadata: { operatorLabel: label, displayName: label } })
}

function createPinnedTask(service: MemoryService, db: any, wsId: string, title: string, pinnedAgentId: string, requiredRoles: string[] = ['dev']) {
  // A retained historical pin may name an already retired identity. Seed that state
  // from draft: creating an unassigned ready task would launch a competing producer
  // before the raw historical pin exists. No live registration/claim guard is bypassed.
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title,
    status: 'draft',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  const row = db.raw().prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(task.id) as { metadata_json: string }
  const metadata = { ...JSON.parse(row.metadata_json), assignedAgentId: pinnedAgentId }
  db.raw().prepare("UPDATE tasks SET status = 'ready', metadata_json = ? WHERE id = ?").run(JSON.stringify(metadata), task.id)
  return task
}

function taskMetadata(db: any, taskId: string): Record<string, any> {
  const row = db.raw().prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(taskId) as { metadata_json: string }
  return JSON.parse(row.metadata_json)
}

test('watchdog transfers a pin held by a retired twin to its live replacement (beta 481/486 case)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-claim-transfer'
    service.upsertWorkspace({ id: wsId, title: 'Claim transfer', paths: ['/tmp/ws-claim-transfer'] })

    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-ghost' })
    const successor = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-successor' })
    await shareLabel(service, ghost.id, successor.id, 'cl-transfer-beta')
    declarePane(service, 'tns-codorq-transfer', 3)
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: successor.id, sessionId: 'sess-successor', tmuxSessionName: 'tns-codorq-transfer', primaryWindowIndex: 0, primaryPaneId: '%900003' })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: successor.id, sessionId: 'sess-successor', tmuxSessionName: 'tns-codorq-transfer', tmuxWindowIndex: 0, tmuxPaneIndex: 3 })
    await service.unregisterAgentInstanceAsync(ghost.id, 'rotate', successor.id)
    assert.equal((await service.getAgentInstanceByIdAsync(ghost.id))?.metadata?.replacedByAgentId, successor.id, 'precondition: rotate links ghost to successor')

    const task = createPinnedTask(service, db, wsId, 'P1 pinned to retired twin', ghost.id)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const metadata = taskMetadata(db, task.id)
    assert.equal(metadata.assignedAgentId, successor.id, 'pin transfers to the live replacement instead of unpinning')
    assert.equal(metadata.assignmentRecoveredFrom, ghost.id)
    assert.equal(metadata.assignmentRecoveredTo, successor.id)
    assert.equal(metadata.assignedClaim?.agentId, successor.id, 'claim watchdog now tracks the replacement')
    assert.equal(metadata.assignedClaim?.state, 'tracking')
    assert.equal(metadata.routing?.assignedAgentId, successor.id)

    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)
    assert.ok(
      rows.some((row) => typeof row.message === 'string' && row.message.includes('assignment transferred')),
      'transfer is recorded as scheduler attention evidence'
    )
  } finally {
    await db.close()
  }
})

test('watchdog transfer follows a replaced terminal binding link when agent metadata lacks one', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-claim-transfer-binding'
    service.upsertWorkspace({ id: wsId, title: 'Claim transfer binding', paths: ['/tmp/ws-claim-transfer-binding'] })

    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-ghost-b' })
    const successor = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-successor-b' })
    assert.notEqual(successor.id, ghost.id, 'precondition: registration must not reclaim the ghost slot')
    declarePane(service, 'tns-codorq-transfer-b', 7)
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: successor.id, sessionId: 'sess-successor-b', tmuxSessionName: 'tns-codorq-transfer-b', primaryWindowIndex: 0, primaryPaneId: '%900007' })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: successor.id, sessionId: 'sess-successor-b', tmuxSessionName: 'tns-codorq-transfer-b', tmuxWindowIndex: 0, tmuxPaneIndex: 7 })
    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO terminal_bindings (
        id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index,
        tmux_pane_index, last_heartbeat_at, status, replaced_by_agent_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'replaced', ?, ?, ?)
    `).run('ghost-replaced-binding', wsId, ghost.id, null, 'tns-codorq-transfer-b', 0, 7, now, successor.id, now, now)
    await service.unregisterAgentInstanceAsync(ghost.id, 'expired')

    const task = createPinnedTask(service, db, wsId, 'P1 pinned via binding link', ghost.id)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const metadata = taskMetadata(db, task.id)
    assert.equal(metadata.assignedAgentId, successor.id, 'replaced binding link resolves the live replacement')
    assert.equal(metadata.assignmentRecoveredFrom, ghost.id)
  } finally {
    await db.close()
  }
})

test('watchdog does not transfer to a role-mismatched replacement; the pin is recovered normally', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-claim-transfer-mismatch'
    service.upsertWorkspace({ id: wsId, title: 'Claim transfer mismatch', paths: ['/tmp/ws-claim-transfer-mismatch'] })

    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'], sessionId: 'sess-ghost-m' })
    const successor = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['docs_dev'], sessionId: 'sess-successor-m' })
    assert.notEqual(successor.id, ghost.id, 'precondition: registration must not reclaim the ghost slot')
    declarePane(service, 'tns-codorq-transfer-m', 9)
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: successor.id, sessionId: 'sess-successor-m', tmuxSessionName: 'tns-codorq-transfer-m', primaryWindowIndex: 0, primaryPaneId: '%900009' })
    await service.unregisterAgentInstanceAsync(ghost.id, 'rotate', successor.id)

    const task = createPinnedTask(service, db, wsId, 'QA task pinned to retired twin', ghost.id, ['qa'])
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const metadata = taskMetadata(db, task.id)
    assert.notEqual(metadata.assignedAgentId, successor.id, 'role-mismatched replacement must not receive the pin')
  } finally {
    await db.close()
  }
})

test('watchdog does not reroute an explicit lead assignment to a role-compatible but non-dispatchable duplicate', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-claim-transfer-nondispatchable'
    service.upsertWorkspace({ id: wsId, title: 'Claim transfer non-dispatchable', paths: ['/tmp/ws-claim-transfer-nondispatchable'] })

    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-ghost-nd' })
    // Successor is role-compatible and linked via the same rotate chain as the happy-path
    // case, but — unlike that case — never gets a runtime session or terminal binding, so
    // it is not in the live dispatchable set (missing_binding).
    const successor = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-successor-nd' })
    assert.notEqual(successor.id, ghost.id, 'precondition: registration must not reclaim the ghost slot')
    await service.unregisterAgentInstanceAsync(ghost.id, 'rotate', successor.id)
    assert.equal((await service.getAgentInstanceByIdAsync(ghost.id))?.metadata?.replacedByAgentId, successor.id, 'precondition: rotate links ghost to successor')

    const task = createPinnedTask(service, db, wsId, 'P1 pinned, replacement not dispatchable', ghost.id)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const metadata = taskMetadata(db, task.id)
    assert.notEqual(metadata.assignedAgentId, successor.id, 'non-dispatchable replacement must not silently receive the pin')
    assert.equal(metadata.assignmentRecoveredTo, undefined, 'no replacement transfer should be recorded')
  } finally {
    await db.close()
  }
})

test('retired twin no longer appears as idle capacity while its replacement does', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-ghost-capacity'
    service.upsertWorkspace({ id: wsId, title: 'Ghost capacity', paths: ['/tmp/ws-ghost-capacity'] })

    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev', 'reviewer'], sessionId: 'sess-ghost-cap' })
    const successor = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev', 'reviewer'], sessionId: 'sess-cap' })
    assert.notEqual(successor.id, ghost.id, 'precondition: registration must not reclaim the ghost slot')
    await shareLabel(service, ghost.id, successor.id, 'cl-ghost-capacity')
    declarePane(service, 'tns-codorq-cap', 3)
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: successor.id, sessionId: 'sess-cap', tmuxSessionName: 'tns-codorq-cap', primaryWindowIndex: 0, primaryPaneId: '%900003' })

    const report = await service.workspaceIdleReport(wsId)
    assert.equal((await service.getAgentInstanceByIdAsync(ghost.id))?.status, 'expired', 'reconciliation sweep retires the non-live twin')
    assert.equal(report.idleAgents.some((agent) => agent.id === ghost.id), false, 'retired twin is not idle capacity')
    assert.equal(report.idleAgents.some((agent) => agent.id === successor.id), true, 'live replacement remains idle capacity')
  } finally {
    await db.close()
  }
})

for (const boundary of ['lost CAS', 'conflicting session', 'live original'] as const) {
  test(`replacement transfer preserves the ${boundary} boundary`, async () => {
    const { db, service } = await newService()
    try {
      const wsId = 'replacement-boundary'
      service.upsertWorkspace({ id: wsId, title: 'Boundary', paths: ['/tmp/replacement-boundary'] })
      const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'old-session' })
      const successor = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'new-session' })
      declarePane(service, 'tns-boundary-pane', 13)
      await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: successor.id, sessionId: 'new-session', tmuxSessionName: 'tns-boundary-pane', primaryWindowIndex: 0, primaryPaneId: '%900013' })
      await service.createTerminalBinding({ workspaceId: wsId, agentId: successor.id, sessionId: 'new-session', tmuxSessionName: 'tns-boundary-pane', tmuxWindowIndex: 0, tmuxPaneIndex: 13 })
      if (boundary === 'live original') {
        declarePane(service, 'tns-boundary-original', 12)
        await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: ghost.id, sessionId: 'old-session', tmuxSessionName: 'tns-boundary-original', primaryWindowIndex: 0, primaryPaneId: '%900012' })
        await service.createTerminalBinding({ workspaceId: wsId, agentId: ghost.id, sessionId: 'old-session', tmuxSessionName: 'tns-boundary-original', tmuxWindowIndex: 0, tmuxPaneIndex: 12 })
      }
      if (boundary === 'live original') {
        await service.updateAgentInstanceAsync({ agentId: ghost.id, metadata: { replacedByAgentId: successor.id } })
      } else {
        await service.unregisterAgentInstanceAsync(ghost.id, 'rotate', successor.id)
      }
      const task = createPinnedTask(service, db, wsId, 'Boundary task', ghost.id)
      if (boundary === 'conflicting session') {
        service.upsertSession({ id: 'another-session', agent: 'claude', title: 'Conflicting fixture session' })
        db.raw().prepare('UPDATE terminal_bindings SET session_id = ? WHERE agent_id = ?').run('another-session', successor.id)
        const fixtureService = service as any
        fixtureService.getActiveChannelStateFiles = () => [{
          name: 'fixture-conflicting-session', agentId: successor.id,
          tmuxPane: 'tns-boundary-pane:0.13', watchPid: process.pid, sessionId: 'new-session'
        }]
        const dispatch = await service.getDispatchableAgentsAsync(wsId)
        assert.equal(dispatch.dispatchable.some(agent => agent.id === successor.id), false)
        assert.ok(dispatch.diagnostics.some(row => row.agentId === successor.id), 'conflict must have a dispatch diagnostic')
      }
      let lostWrites = 0
      if (boundary === 'lost CAS') {
        const target = service as any
        const write = target.writeSchedulerTaskStateAsync.bind(service)
        target.writeSchedulerTaskStateAsync = async (workspaceId: string, snapshot: any, input: any) => {
          if (input.eventReason === 'assigned_claim_replacement_transfer') {
            const winner = { ...snapshot.metadata, concurrentWinner: 'retained' }
            const version = new Date(Date.parse(snapshot.updatedAt) + 60_000).toISOString()
            db.raw().prepare('UPDATE tasks SET updated_at = ?, metadata_json = ? WHERE id = ?')
              .run(version, JSON.stringify(winner), snapshot.id)
            const written = await write(workspaceId, snapshot, input)
            assert.equal(written, false, 'actual guarded write must lose to the newer version')
            lostWrites++
            return written
          }
          return write(workspaceId, snapshot, input)
        }
      }
      await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
      const metadata = taskMetadata(db, task.id)
      assert.equal(metadata.assignedAgentId, ghost.id, 'the original/winning pin stays authoritative')
      assert.equal(metadata.assignmentRecoveredTo, undefined)
      if (boundary === 'lost CAS') {
        assert.equal(lostWrites, 1, 'no reload or retry may adopt the winner version')
        assert.equal(metadata.concurrentWinner, 'retained')
      }
      assert.equal(service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)
        .some(row => row.message?.includes('assignment transferred')), false, 'no false success attention')
      const events = await service.listTaskEventsForTaskAsync(task.id)
      assert.equal(events.some(event => (event.payload?.scheduler as any)?.reason === 'assigned_claim_replacement_transfer'), false)
    } finally {
      await service.close()
      await db.close()
    }
  })
}
