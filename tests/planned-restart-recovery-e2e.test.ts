import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyPlannedRestartRecovery,
  planPlannedRestartRecovery,
  type PlannedRestartPaneSnapshot
} from '../src/core/planned-restart-recovery.js'
import {
  consumeRestartManifestSlot,
  readRestartManifest,
  recordRestartRecoveryDecision,
  writeRestartManifest,
  type RestartManifest,
  type RestartManifestEntry
} from '../src/core/restart-manifest.js'
import { MemoryService } from '../src/core/service.js'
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

function entry(slotId: string, overrides: Partial<RestartManifestEntry> = {}): RestartManifestEntry {
  return {
    slotId,
    callsign: `cx-orb2-${slotId}`,
    family: 'codex',
    roles: ['worker'],
    cwd: '/tmp/orb2',
    priorAgentId: `codex-orb2-${slotId}`,
    priorSessionId: `before-${slotId}`,
    tmuxSessionName: 'tns-orb2',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: slotId === 'epsilon-lead' ? 0 : slotId === 'beta-worker' ? 2 : 3,
    tmuxPaneId: slotId === 'epsilon-lead' ? '%10' : slotId === 'beta-worker' ? '%12' : '%605',
    isLead: slotId === 'epsilon-lead',
    ...overrides
  }
}

function manifest(entries: RestartManifestEntry[]): RestartManifest {
  return {
    workspaceId: 'orb2-rehearsal',
    fleetRevision: 'orb2-fleet-1',
    restartGeneration: 1,
    capturedAt: '2026-09-10T00:00:00.000Z',
    entries
  }
}

function pane(paneId: string, paneIndex: number): PlannedRestartPaneSnapshot {
  return { paneId, sessionName: 'tns-orb2', windowIndex: 1, paneIndex }
}

test('isolated restart rehearsal persists recovery, executes bind-before-start, and retries decisions', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-restart-e2e-'))
  try {
    const original = manifest([
      entry('epsilon-lead'),
      entry('beta-worker'),
      entry('epsilon-stale-history', { isLead: false })
    ])
    writeRestartManifest(original, dataDir)

    // Boot sees the lead at %10; beta is missing and must be created, while stale epsilon %605 is
    // still a separate declared slot and can never be adopted into beta's %12 bind.
    const first = planPlannedRestartRecovery({
      manifest: readRestartManifest('orb2-rehearsal', dataDir)!,
      panes: [pane('%10', 0)]
    })
    assert.deepEqual(first.actions.map((action) => action.kind), ['bind_before_start', 'create_pane', 'create_pane'])
    const events: string[] = []
    const applied = await applyPlannedRestartRecovery({
      manifest: readRestartManifest('orb2-rehearsal', dataDir)!,
      plan: first,
      executor: {
        async createPane(action) {
          events.push(`create:${action.slotId}`)
          const paneId = action.slotId === 'beta-worker' ? '%12' : '%605'
          return pane(paneId, action.tmuxPaneIndex || 3)
        },
        async bindBeforeStart(action) {
          events.push(`bind:${action.slotId}:${action.paneId}`)
        },
        async markRestored(slotId, paneId) {
          events.push(`mark:${slotId}:${paneId}`)
        }
      }
    })
    assert.equal(applied.dispatchGate.canResume, true)
    assert.deepEqual(events, [
      'bind:epsilon-lead:%10',
      'mark:epsilon-lead:%10',
      'create:beta-worker',
      'bind:beta-worker:%12',
      'mark:beta-worker:%12',
      'create:epsilon-stale-history',
      'bind:epsilon-stale-history:%605',
      'mark:epsilon-stale-history:%605'
    ])

    recordRestartRecoveryDecision('orb2-rehearsal', 'epsilon-stale-history', 'skip', 'operator-ui', 'stale history only', dataDir)
    const skippedManifest = readRestartManifest('orb2-rehearsal', dataDir)!
    const skippedPlan = planPlannedRestartRecovery({
      manifest: skippedManifest,
      panes: [],
      restoredSlotIds: ['epsilon-lead', 'beta-worker']
    })
    assert.equal(skippedPlan.actions[0]?.kind, 'already_restored')
    assert.equal(skippedPlan.actions[2]?.kind, 'operator_decision')
    assert.equal(skippedPlan.dispatchGate.canResume, true)

    recordRestartRecoveryDecision('orb2-rehearsal', 'epsilon-stale-history', 'retry', 'operator-ui', undefined, dataDir)
    const retried = readRestartManifest('orb2-rehearsal', dataDir)!
    assert.equal(retried.recoveryDecisions, undefined)
    assert.equal(consumeRestartManifestSlot('orb2-rehearsal', 'epsilon-stale-history', dataDir), true)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('failed recovery invokes cleanup and leaves the slot operator-gated for retry', async () => {
  const original = manifest([entry('beta-worker')])
  const plan = planPlannedRestartRecovery({ manifest: original, panes: [pane('%12', 2)] })
  const cleaned: string[] = []
  const result = await applyPlannedRestartRecovery({
    manifest: original,
    plan,
    executor: {
      async createPane() { throw new Error('not needed') },
      async bindBeforeStart() { throw new Error('restart_launch_delivery_failed') },
      async markRestored() { throw new Error('must not mark a failed slot') },
      async markFailed(slotId, failedEntry, reason) {
        cleaned.push(`${slotId}:${failedEntry.priorAgentId}:${reason}`)
      }
    }
  })
  assert.deepEqual(cleaned, ['beta-worker:codex-orb2-beta-worker:restart_launch_delivery_failed'])
  assert.deepEqual(result.failed, [{ slotId: 'beta-worker', reason: 'restart_launch_delivery_failed' }])
  assert.equal(result.restoredSlotIds.length, 0)
})

test('MemoryService.planPlannedRestartRecovery forwards requiredSlotIds and acceptedNonDispatchableSlotIds to the plan (not silently dropped)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-restart-service-'))
  try {
    const db = await createTestMemoryDb()
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      dataDir,
      tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
    })

    const original = manifest([
      entry('epsilon-lead'),
      entry('beta-worker')
    ])
    writeRestartManifest(original, dataDir)

    // Neither slot is recovered. Without the fix, requiredSlotIds/acceptedNonDispatchableSlotIds
    // never reach buildPlannedRestartDispatchGate, so canResume stays false even though the
    // operator explicitly accepted beta-worker as non-dispatchable for this boot.
    const plan = service.planPlannedRestartRecovery({
      workspaceId: 'orb2-rehearsal',
      dataDir,
      panes: [],
      requiredSlotIds: ['epsilon-lead', 'beta-worker'],
      acceptedNonDispatchableSlotIds: ['beta-worker']
    })

    assert.ok(plan, 'a manifest exists, so a plan must be returned')
    assert.deepEqual(plan!.dispatchGate.pendingSlotIds, ['epsilon-lead'], 'only the un-accepted required slot is pending')
    assert.deepEqual(plan!.dispatchGate.acceptedNonDispatchableSlotIds, ['beta-worker'])

    db.close?.()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('MemoryService.applyPlannedRestartRecoveryAsync: accepting the only pending required slot as non-dispatchable flips canResume to true', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-restart-service-2-'))
  try {
    const db = await createTestMemoryDb()
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      dataDir,
      tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
    })
    service.upsertWorkspace({ id: 'orb2-rehearsal', title: 'Restart rehearsal', paths: ['/tmp/orb2'] })

    writeRestartManifest(manifest([entry('epsilon-lead'), entry('beta-worker')]), dataDir)
    // A recorded decision forces beta-worker's plan action to 'operator_decision' instead of
    // create_pane/bind_before_start, so the executor below never touches it and it genuinely
    // cannot recover through pane creation - the only path left to clear it is the
    // acceptedNonDispatchableSlotIds parameter under test.
    recordRestartRecoveryDecision('orb2-rehearsal', 'beta-worker', 'abort', 'operator-ui', 'hardware slot unavailable', dataDir)

    const executorTouchedBeta: string[] = []
    const result = await service.applyPlannedRestartRecoveryAsync({
      workspaceId: 'orb2-rehearsal',
      dataDir,
      panes: [pane('%10', 0)],
      requiredSlotIds: ['epsilon-lead', 'beta-worker'],
      acceptedNonDispatchableSlotIds: ['beta-worker'],
      executor: {
        async createPane(action) {
          executorTouchedBeta.push(action.slotId)
          return pane('%stub', action.tmuxPaneIndex || 3)
        },
        async bindBeforeStart(action) {
          executorTouchedBeta.push(action.slotId)
        },
        async markRestored(slotId) {
          executorTouchedBeta.push(slotId)
        }
      }
    })

    assert.ok(result, 'a manifest exists, so applying recovery must return a result')
    assert.ok(!executorTouchedBeta.includes('beta-worker'), 'beta-worker must stay gated by the recorded decision, never physically recovered')
    assert.equal(result!.dispatchGate.canResume, true, 'epsilon-lead recovered + beta-worker explicitly accepted (never recovered) = nothing left pending')
    assert.equal(result!.operatorGates.some((gate) => gate.slotId === 'beta-worker'), true, 'abort remains visible even when explicitly accepted as non-dispatchable')
    assert.equal((await service.getWorkspaceByIdAsync('orb2-rehearsal'))?.status, 'active', 'accepted non-dispatchable slots reopen the workspace')

    await service.setWorkspaceStatusAsync('orb2-rehearsal', 'paused')
    const pausedResult = await service.applyPlannedRestartRecoveryAsync({
      workspaceId: 'orb2-rehearsal',
      dataDir,
      restoredSlotIds: ['epsilon-lead', 'beta-worker'],
      executor: {
        async createPane() { throw new Error('already restored slots must not create panes') },
        async bindBeforeStart() { throw new Error('already restored slots must not bind') },
        async markRestored() { throw new Error('already restored slots must not mark') }
      }
    })
    assert.equal(pausedResult?.dispatchGate.canResume, true)
    assert.equal((await service.getWorkspaceByIdAsync('orb2-rehearsal'))?.status, 'paused', 'recovery must not clear an operator pause')

    db.close?.()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
