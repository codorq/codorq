import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createTestMemoryDb } from './support/memory-db.js'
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

type TmuxResult = { status: number | null; stdout: string; stderr: string }
type TmuxRunner = (args: ReadonlyArray<string>) => TmuxResult

async function newService(dataDir?: string, tmuxRunner?: TmuxRunner) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    dataDir,
    tmuxRunner: tmuxRunner && ((args) => provider.merge(args, tmuxRunner(args) as { status: number; stdout: string; stderr: string })),
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    schedulerDisabled: true
  })
  return { db, service, provider }
}

test('planned restart marks active sessions planned_offline without expiring identities', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-planned-offline'
    service.upsertWorkspace({ id: workspaceId, title: 'Planned offline', paths: ['/tmp/ws-planned-offline'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-planned-offline'
    })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Keep assignment across restart',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'session-planned-offline'
    })
    const binding = await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      sessionId: 'session-planned-offline',
      tmuxSessionName: 'tns-planned-offline',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    assert.equal(binding.sessionId, 'session-planned-offline')

    assert.equal((await service.getRuntimeSessionByIdAsync('session-planned-offline'))?.status, 'active')
    assert.equal(await service.markWorkspaceSessionsPlannedOfflineAsync(workspaceId), 1)
    assert.equal((await service.getRuntimeSessionByIdAsync('session-planned-offline'))?.status, 'planned_offline')
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.status, 'active', 'planned restart does not expire the identity')
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.assignedAgentId, agent.id, 'planned restart preserves assignment')
    assert.equal((await service.getTerminalBinding(agent.id, workspaceId))?.status, 'stale', 'planned restart preserves coordinates without live occupancy')

    await assert.rejects(
      () => service.heartbeatRuntimeSessionAsync({ sessionId: 'session-planned-offline', agentId: agent.id }),
      /planned_offline.*session_start/
    )

    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId,
        agentId: agent.id,
        sessionId: 'session-planned-offline'
      }),
      /single-use manifest token|primaryPaneId evidence/
    )
    assert.equal(await service.markWorkspaceSessionsPlannedOfflineAsync(workspaceId), 0, 'repeated drain is idempotent')
  } finally {
    await db.close()
  }
})

test('the TTL reaper must not erase planned_offline before recovery can use it (regression for a critical boot-race bug)', async () => {
  const dataDir = mkdtempSync(`${tmpdir()}/codorq-restart-reaper-`)
  const tmuxRunner: TmuxRunner = (args) => args[0] === 'list-panes'
    ? { status: 0, stdout: '%900123\ttns-planned-restart\t0\t1\tpane-title\t/tmp\tnode\n', stderr: '' }
    : { status: 0, stdout: '', stderr: '' }
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    dataDir,
    tmuxRunner: (args) => provider.merge(args, tmuxRunner(args) as { status: number; stdout: string; stderr: string }),
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    schedulerDisabled: true,
    agentHeartbeatTtlMs: 2000
  })
  try {
    const workspaceId = 'ws-planned-restart-reaper'
    service.upsertWorkspace({ id: workspaceId, title: 'Reaper race', paths: ['/tmp/ws-planned-restart-reaper'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-reaper-race'
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'session-reaper-race' })

    const manifest = {
      workspaceId,
      fleetRevision: 'fleet-reaper-1',
      restartGeneration: 1,
      capturedAt: new Date().toISOString(),
      entries: [{
        slotId: 'slot-reaper',
        callsign: agent.displayName || agent.id,
        family: 'claude',
        roles: ['dev'],
        cwd: '/tmp/ws-planned-restart-reaper',
        priorAgentId: agent.id,
        priorSessionId: 'session-reaper-race',
        tmuxSessionName: 'tns-planned-restart',
        tmuxWindowIndex: 0,
        tmuxPaneIndex: 1,
        tmuxPaneId: '%900123',
        isLead: false
      }]
    }
    // Drains the workspace and persists the manifest: the exact state a real "machine is off"
    // restart leaves behind, with nothing heartbeating until this test's own boot-side calls.
    await service.preparePlannedRestartAsync({ workspaceId, manifest, dataDir })
    assert.equal((await service.getRuntimeSessionByIdAsync('session-reaper-race'))?.status, 'planned_offline')

    // Age both rows well past the TTL/activity thresholds the real reaper query checks - this is
    // exactly what elapses while a machine sits powered off overnight.
    const longAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(longAgo, 'session-reaper-race')
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(longAgo, agent.id)

    // Exercise both production paths: agent_register invokes the per-workspace sweep while boot
    // invokes the global sweep. Neither query may expire an intentional planned_offline session.
    await service.expireStaleAgents(workspaceId)
    await service.expireAllStaleAgents()

    const agentAfterSweep = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(agentAfterSweep?.status, 'active', 'the reaper must not expire an identity whose session is planned_offline')
    const sessionAfterSweep = await service.getRuntimeSessionByIdAsync('session-reaper-race')
    assert.equal(sessionAfterSweep?.status, 'planned_offline', 'the reaper must not detach a planned-offline session')
    assert.equal(sessionAfterSweep?.agentId, agent.id, 'the reaper must not null out the agent link the lease rebind depends on')

    // The lease rebind must still succeed after the sweep - this is the actual failure mode: if
    // the reaper erased either row above, assertPlannedRestartRebindAllowedAsync silently returns
    // null and this call falls through to ordinary operator-gated takeover instead.
    provider.declare({ id: '%900123', session: 'tns-planned-restart', window: 0, index: 1, family: 'claude' })
    const rebound = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'session-reaper-race',
      primaryPaneId: '%900123',
      tmuxSessionName: 'tns-planned-restart',
      primaryWindowIndex: 0,
      metadata: {
        plannedRestart: {
          workspaceId,
          fleetRevision: 'fleet-reaper-1',
          restartGeneration: 1,
          slotId: 'slot-reaper',
          tmuxPaneIndex: 1,
          tmuxPaneId: '%900123'
        }
      }
    })
    assert.equal(rebound.status, 'active')
    assert.equal(rebound.agentId, agent.id)
    assert.deepEqual(service.readPlannedRestartManifest(workspaceId, dataDir)?.entries, [], 'the single-use lease was consumed by the successful rebind')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    await db.close()
  }
})

test('planned restart persists the manifest before draining the workspace', async () => {
  const dataDir = mkdtempSync(`${tmpdir()}/codorq-restart-`)
  let paneId = '%900123'
  const tmuxRunner: TmuxRunner = (args) => args[0] === 'list-panes'
    ? { status: 0, stdout: `${paneId}\ttns-planned-restart\t0\t1\tpane-title\t/tmp\tnode\n`, stderr: '' }
    : { status: 0, stdout: '', stderr: '' }
  const { db, service, provider } = await newService(dataDir, tmuxRunner)
  try {
    const workspaceId = 'ws-planned-restart'
    service.upsertWorkspace({ id: workspaceId, title: 'Planned restart', paths: ['/tmp/ws-planned-restart'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-planned-restart'
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'session-planned-restart'
    })

    const manifest = {
      workspaceId,
      fleetRevision: 'fleet-r1',
      restartGeneration: 1,
      capturedAt: new Date().toISOString(),
      entries: [{
        slotId: 'slot-claude-1',
        callsign: agent.displayName || agent.id,
        family: 'claude',
        roles: ['dev'],
        cwd: '/tmp/ws-planned-restart',
        priorAgentId: agent.id,
        priorSessionId: 'session-planned-restart',
        tmuxSessionName: 'tns-planned-restart',
        tmuxWindowIndex: 0,
        tmuxPaneIndex: 1,
        tmuxPaneId: '%900123',
        isLead: false
      }]
    }

    const prepared = await service.preparePlannedRestartAsync({ workspaceId, manifest, dataDir })
    assert.equal(prepared.workspace.status, 'draining')
    assert.equal(prepared.sessionsMarkedOffline, 1)
    assert.equal(prepared.checkpointReport.acknowledged.length, 0)
    assert.equal(prepared.checkpointReport.refused.length, 1, 'an agent without a live pane is reported as refused, not falsely acknowledged')
    assert.deepEqual(service.readPlannedRestartManifest(workspaceId, dataDir), manifest)
    assert.equal((await service.getWorkspaceByIdAsync(workspaceId))?.status, 'draining')
    assert.equal((await service.getRuntimeSessionByIdAsync('session-planned-restart'))?.status, 'planned_offline')
    await assert.rejects(
      () => service.preparePlannedRestartAsync({
        workspaceId,
        dataDir,
        manifest: { ...manifest, entries: [{ ...manifest.entries[0], launchRecipe: 'printf REVIEW_ONLY_SENTINEL' }] }
      }),
      /launchRecipe is not accepted/
    )

    paneId = '%900999'
    provider.declare({ id: '%900999', session: 'tns-planned-restart', window: 0, index: 1, family: 'claude' })
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId,
        agentId: agent.id,
        sessionId: 'session-planned-restart-changed-pane',
        primaryPaneId: '%900999',
        tmuxSessionName: 'tns-planned-restart',
        primaryWindowIndex: 0,
        metadata: {
          plannedRestart: {
            workspaceId,
            fleetRevision: 'fleet-r1',
            restartGeneration: 1,
            slotId: 'slot-claude-1',
            tmuxPaneIndex: 1,
            tmuxPaneId: '%900999'
          }
        }
      }),
      /does not match its declared slot/
    )
    assert.equal(service.readPlannedRestartManifest(workspaceId, dataDir)?.entries.length, 1, 'changed pane id must not spend the recovery lease')

    paneId = '%900123'
    provider.retire('%900999')
    provider.declare({ id: '%900123', session: 'tns-planned-restart', window: 0, index: 1, family: 'claude' })
    const rebound = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'session-planned-restart-rebound',
      primaryPaneId: '%900123',
      tmuxSessionName: 'tns-planned-restart',
      primaryWindowIndex: 0,
      metadata: {
        plannedRestart: {
          workspaceId,
          fleetRevision: 'fleet-r1',
          restartGeneration: 1,
          slotId: 'slot-claude-1',
          tmuxPaneIndex: 1,
          tmuxPaneId: '%900123'
        }
      }
    })
    assert.equal(rebound.status, 'active', 'exact manifest identity can rebind without takeover approval')

    assert.deepEqual(service.readPlannedRestartManifest(workspaceId, dataDir)?.entries, [], 'successful rebind spends only the recovered slot lease')
    service.consumePlannedRestartManifest(workspaceId, dataDir)
    assert.equal(service.readPlannedRestartManifest(workspaceId, dataDir), null)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    await db.close()
  }
})

test('planned restart lease is spent before a failed session mutation and cannot be replayed', async () => {
  const dataDir = mkdtempSync(`${tmpdir()}/codorq-restart-lease-`)
  const tmuxRunner: TmuxRunner = (args) => args[0] === 'list-panes'
    ? { status: 0, stdout: '%900123\ttns-planned-restart\t0\t1\tpane-title\t/tmp\tnode\n', stderr: '' }
    : { status: 0, stdout: '', stderr: '' }
  const { db, service, provider } = await newService(dataDir, tmuxRunner)
  try {
    const workspaceId = 'ws-planned-restart-lease'
    service.upsertWorkspace({ id: workspaceId, title: 'Planned restart lease', paths: ['/tmp/ws-planned-restart-lease'] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-planned-lease'
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'session-planned-lease' })

    const manifest = {
      workspaceId,
      fleetRevision: 'fleet-r1',
      restartGeneration: 1,
      capturedAt: new Date().toISOString(),
      entries: [{
        slotId: 'slot-lease',
        callsign: agent.displayName || agent.id,
        family: 'claude',
        roles: ['dev'],
        cwd: '/tmp/ws-planned-restart-lease',
        priorAgentId: agent.id,
        priorSessionId: 'session-planned-lease',
        tmuxSessionName: 'tns-planned-restart',
        tmuxWindowIndex: 0,
        tmuxPaneIndex: 1,
        tmuxPaneId: '%900123',
        isLead: false
      }]
    }
    await service.preparePlannedRestartAsync({ workspaceId, manifest, dataDir })

    const occupied = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'occupied-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: occupied.id, sessionId: 'occupied-session' })

    provider.declare({ id: '%900123', session: 'tns-planned-restart', window: 0, index: 1, family: 'claude' })
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId,
        agentId: agent.id,
        sessionId: 'occupied-session',
        primaryPaneId: '%900123',
        tmuxSessionName: 'tns-planned-restart',
        primaryWindowIndex: 0,
        metadata: {
          plannedRestart: {
            workspaceId,
            fleetRevision: 'fleet-r1',
            restartGeneration: 1,
            slotId: 'slot-lease',
            tmuxPaneIndex: 1,
            tmuxPaneId: '%900123'
          }
        }
      }),
      /already bound to another agent/
    )
    assert.deepEqual(service.readPlannedRestartManifest(workspaceId, dataDir)?.entries, [], 'a failed bind may not leave a replayable lease')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    await db.close()
  }
})
