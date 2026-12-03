process.env.NODE_ENV = 'test'

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createRuntimeLogger } from '../src/runtime/logger.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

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

test('idle wake never overlaps a prior unfinished tick and records the skipped attempt', async () => {
  const events: Array<{ event: string; data: Record<string, unknown> }> = []
  const runtimeLogger = {
    debug: () => {},
    info: (_component: string, event: string, data: Record<string, unknown>) => events.push({ event, data }),
    warn: (_component: string, event: string, data: Record<string, unknown>) => events.push({ event, data }),
    error: () => {}
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    runtimeLogger: runtimeLogger as any
  })
  const internals = service as any
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
  let pendingAckCalls = 0
  internals.checkPendingAcksAsync = async () => {
    pendingAckCalls += 1
    if (pendingAckCalls === 1) await firstGate
  }
  internals.listWorkspacesAsync = async () => []

  try {
    const first = internals.runIdleWakeTick()
    await Promise.resolve()
    await internals.runIdleWakeTick()
    assert.equal(pendingAckCalls, 1)
    assert.equal(events.filter((entry) => entry.event === 'idle-wake-overlap-skipped').length, 1)

    releaseFirst()
    await first
    await internals.runIdleWakeTick()
    assert.equal(pendingAckCalls, 2, 'a completed tick releases the guard for the next interval')
    assert.ok(events.some((entry) => entry.event === 'idle-wake-phase-finished' && entry.data.phase === 'list-workspaces'))
  } finally {
    releaseFirst()
    await service.close()
    await db.close()
  }
})

test('idle wake logs each workspace phase with bounded memory and duration fields', async () => {
  const events: Array<{ event: string; data: Record<string, unknown> }> = []
  const runtimeLogger = {
    debug: () => {},
    info: (_component: string, event: string, data: Record<string, unknown>) => events.push({ event, data }),
    warn: (_component: string, event: string, data: Record<string, unknown>) => events.push({ event, data }),
    error: () => {}
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    runtimeLogger: runtimeLogger as any
  })
  const internals = service as any
  internals.checkPendingAcksAsync = async () => {}
  internals.listWorkspacesAsync = async () => [{ id: 'ws-oom', status: 'active' }]
  internals.rehydrateLiveTerminalBoundAgentsAsync = async () => 0
  internals.runPreStaleHeartbeatForWorkspaceAsync = async () => {}
  internals.maybeWakeIdleAgentsForWorkspaceAsync = async () => {}
  internals.evaluateAssignedNotClaimedForWorkspaceAsync = async () => {}

  try {
    await internals.runIdleWakeTick()
    const phases = events
      .filter((entry) => entry.event === 'idle-wake-phase-finished' && entry.data.workspaceId === 'ws-oom')
      .map((entry) => entry.data.phase)
    assert.deepEqual(phases, [
      'rehydrate-bindings',
      'lead-supervision-period',
      'pre-stale-heartbeat',
      'idle-agent-dispatch',
      'assigned-not-claimed',
      'approval-agent-wakes'
    ])
    for (const entry of events.filter((item) => item.event === 'idle-wake-phase-finished')) {
      assert.equal(typeof entry.data.durationMs, 'number')
      assert.equal(typeof entry.data.heapUsedMb, 'number')
      assert.equal(typeof entry.data.heapDeltaMb, 'number')
      assert.equal(typeof entry.data.rssMb, 'number')
    }
  } finally {
    await service.close()
    await db.close()
  }
})

test('idle wake continues and releases its guard when every diagnostic log write throws', async () => {
  const db = await createTestMemoryDb()
  const failingLogger = {
    debug: () => {},
    info: () => { throw new Error('log volume unavailable') },
    warn: () => { throw new Error('log volume unavailable') },
    error: () => {}
  }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    runtimeLogger: failingLogger as any
  })
  const internals = service as any
  let pendingAckCalls = 0
  let workspaceReads = 0
  internals.checkPendingAcksAsync = async () => {
    pendingAckCalls++
    if (pendingAckCalls === 1) throw new Error('ack read failed')
  }
  internals.listWorkspacesAsync = async () => { workspaceReads++; return [] }

  try {
    await assert.doesNotReject(internals.runIdleWakeTick())
    await assert.doesNotReject(internals.runIdleWakeTick())
    assert.equal(pendingAckCalls, 2, 'a failed log does not stop this or the next tick')
    assert.equal(workspaceReads, 1, 'a later tick still reaches workspace work')
    assert.equal(internals.idleWakeTickInFlight, false)
  } finally {
    await service.close()
    await db.close()
  }
})

test('a dispatch checkpoint log failure does not skip a nonempty workspace', async () => {
  const db = await createTestMemoryDb()
  const events: string[] = []
  const runtimeLogger = {
    debug: () => {},
    info: (_component: string, event: string) => {
      if (event === 'idle-wake-dispatch-progress') throw new Error('log volume unavailable')
    },
    warn: (_component: string, event: string) => { events.push(event) },
    error: () => {}
  }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    runtimeLogger: runtimeLogger as any
  })
  const internals = service as any
  let drainCalls = 0
  let backlogCalls = 0
  internals.checkPendingAcksAsync = async () => {}
  internals.listWorkspacesAsync = async () => [{ id: 'ws-log-failure', status: 'active' }]
  internals.rehydrateLiveTerminalBoundAgentsAsync = async () => 0
  internals.runPreStaleHeartbeatForWorkspaceAsync = async () => {}
  internals.getWorkspaceByIdAsync = async () => ({ id: 'ws-log-failure', status: 'active' })
  internals.listTerminalBindings = async () => []
  internals.getActiveChannelStateFiles = () => []
  internals.listAgentInstancesAsync = async () => []
  internals.awaitRoleReadyWakesForWorkspaceAsync = async () => { drainCalls++ }
  internals.fillWorkspaceReadyBacklogAsync = async () => {
    backlogCalls++
    throw new Error('stop after proving dispatch progressed')
  }
  internals.evaluateAssignedNotClaimedForWorkspaceAsync = async () => {}

  try {
    await internals.runIdleWakeTick()
    assert.equal(drainCalls, 1)
    assert.equal(backlogCalls, 1)
    assert.deepEqual(events, ['idle-wake-workspace-failed'])
    assert.equal(internals.idleWakeTickInFlight, false)
  } finally {
    await service.close()
    await db.close()
  }
})

test('real file logger failure during the five-second sample is nonfatal', { timeout: 15_000 }, async () => {
  const logDir = mkdtempSync(join(tmpdir(), 'codorq-idle-wake-log-'))
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    runtimeLogger: createRuntimeLogger({ dir: logDir, console: false })
  })
  const internals = service as any
  let releaseTick!: () => void
  const gate = new Promise<void>((resolve) => { releaseTick = resolve })
  internals.checkPendingAcksAsync = async () => { await gate }
  internals.listWorkspacesAsync = async () => []

  try {
    const tick = internals.runIdleWakeTick()
    await Promise.resolve()
    rmSync(logDir, { recursive: true })
    await new Promise((resolve) => setTimeout(resolve, 5_200))
    assert.equal(internals.idleWakeTickInFlight, true, 'sample did not crash the running tick')
    releaseTick()
    await assert.doesNotReject(tick)
    assert.equal(internals.idleWakeTickInFlight, false)
  } finally {
    releaseTick()
    await service.close()
    await db.close()
    rmSync(logDir, { recursive: true, force: true })
  }
})

test('lead flush releases its active count when start, finish or failure logging throws', async () => {
  const db = await createTestMemoryDb()
  let failingPhase = 'started'
  const logger = {
    debug: () => {},
    info: (_component: string, event: string, data: Record<string, unknown>) => {
      if (event === 'lead-wake-flush-progress' && data.phase === failingPhase) {
        throw new Error('log volume unavailable')
      }
    },
    warn: () => { throw new Error('log volume unavailable') },
    error: () => {}
  }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    runtimeLogger: logger as any
  })
  const internals = service as any
  internals.getWorkspaceByIdAsync = async () => null

  try {
    for (const phase of ['started', 'finished']) {
      failingPhase = phase
      await assert.doesNotReject(internals.flushLeadWakeAsync('ws-log-failure', ['test']))
      assert.equal(internals.activeLeadWakeFlushes, 0, `${phase} failure released active count`)
    }
    internals.getWorkspaceByIdAsync = async () => { throw new Error('workspace read failed') }
    await assert.doesNotReject(internals.flushLeadWakeAsync('ws-log-failure', ['test']))
    assert.equal(internals.activeLeadWakeFlushes, 0, 'failed warning log released active count')
  } finally {
    await service.close()
    await db.close()
  }
})

test('lead wake bounds same-workspace flushes without dropping queued reasons or blocking another workspace', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    wakeLeadDebounceMs: 1
  })
  const internals = service as any
  const started: Array<{ workspaceId: string; reasons: string[]; taskId?: string; milestoneKey?: string }> = []
  let activeA = 0
  let peakA = 0
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
  internals.flushLeadWakeAsync = async (workspaceId: string, reasons: string[], taskId?: string, milestoneKey?: string) => {
    started.push({ workspaceId, reasons, taskId, milestoneKey })
    if (workspaceId !== 'workspace-a') return
    activeA++
    peakA = Math.max(peakA, activeA)
    if (started.filter((entry) => entry.workspaceId === workspaceId).length === 1) await firstGate
    activeA--
  }
  const waitUntil = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    assert.ok(predicate(), 'timed out waiting for a lead flush')
  }

  try {
    internals.maybeWakeLeadForEventAsync('workspace-a', 'first')
    await waitUntil(() => started.length === 1)
    for (let index = 0; index < 20; index++) {
      internals.maybeWakeLeadForEventAsync('workspace-a', `queued-${index}`, index === 0 ? 'task-1' : undefined, index === 0 ? 'milestone-1' : undefined)
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    internals.maybeWakeLeadForEventAsync('workspace-b', 'independent')
    await waitUntil(() => started.some((entry) => entry.workspaceId === 'workspace-b'))
    assert.equal(started.filter((entry) => entry.workspaceId === 'workspace-a').length, 1, 'later debounce windows do not overlap the first flush')
    releaseFirst()
    await waitUntil(() => started.filter((entry) => entry.workspaceId === 'workspace-a').length === 2)
    assert.equal(peakA, 1)
    const drained = started.filter((entry) => entry.workspaceId === 'workspace-a').at(-1)!
    assert.deepEqual(drained.reasons, Array.from({ length: 20 }, (_, index) => `queued-${index}`))
    assert.equal(drained.taskId, 'task-1')
    assert.equal(drained.milestoneKey, 'milestone-1')
  } finally {
    releaseFirst()
    await service.close()
    await db.close()
  }
})

test('a failed lead flush releases its workspace, logs the failure and drains reasons queued behind it', async () => {
  const events: Array<{ event: string; data: Record<string, unknown> }> = []
  const runtimeLogger = {
    debug: () => {},
    info: () => {},
    warn: (_component: string, event: string, data: Record<string, unknown>) => events.push({ event, data }),
    error: () => {}
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    wakeLeadDebounceMs: 1,
    runtimeLogger: runtimeLogger as any
  })
  const internals = service as any
  const started: string[][] = []
  let rejectFirst!: (error: Error) => void
  const firstGate = new Promise<void>((_resolve, reject) => { rejectFirst = reject })
  internals.flushLeadWakeAsync = async (_workspaceId: string, reasons: string[]) => {
    started.push(reasons)
    if (started.length === 1) await firstGate
  }
  const waitUntil = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    assert.ok(predicate(), 'timed out waiting for a lead flush')
  }

  try {
    internals.maybeWakeLeadForEventAsync('workspace-a', 'first')
    await waitUntil(() => started.length === 1)
    internals.maybeWakeLeadForEventAsync('workspace-a', 'queued')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(started.length, 1)
    rejectFirst(new Error('graph materialization failed'))
    await waitUntil(() => started.length === 2)
    assert.deepEqual(started[1], ['queued'])
    const failures = events.filter((entry) => entry.event === 'lead-wake-flush-failed')
    assert.equal(failures.length, 1)
    assert.equal(failures[0].data.workspaceId, 'workspace-a')
    assert.equal(failures[0].data.error, 'graph materialization failed')
    assert.equal(internals.leadWakeFlushInFlight.size, 0)
  } finally {
    await service.close()
    await db.close()
  }
})

test('closing the service stops queued lead flushes from starting', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    backgroundTimersDisabled: true,
    wakeLeadDebounceMs: 1
  })
  const internals = service as any
  const started: string[][] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
  internals.flushLeadWakeAsync = async (_workspaceId: string, reasons: string[]) => {
    started.push(reasons)
    if (started.length === 1) await firstGate
  }

  try {
    internals.maybeWakeLeadForEventAsync('workspace-a', 'first')
    for (let attempt = 0; attempt < 100 && started.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    internals.maybeWakeLeadForEventAsync('workspace-a', 'queued')
    const closing = service.close()
    internals.maybeWakeLeadForEventAsync('workspace-a', 'during-close')
    releaseFirst()
    await closing
    internals.maybeWakeLeadForEventAsync('workspace-a', 'after-close')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(started, [['first']])
  } finally {
    releaseFirst()
    await db.close()
  }
})
