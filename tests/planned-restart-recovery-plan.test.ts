import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPlannedRestartRecovery,
  planPlannedRestartRecovery,
  type PlannedRestartPaneSnapshot,
  type PlannedRestartRecoveryAction
} from '../src/core/planned-restart-recovery.js'
import type { RestartManifest, RestartManifestEntry } from '../src/core/restart-manifest.js'

/** Only `bind_before_start` (and optionally `already_restored`) carries a resolved paneId. */
function boundPaneId(action: PlannedRestartRecoveryAction | undefined): string | undefined {
  if (action?.kind === 'bind_before_start' || action?.kind === 'already_restored') return action.paneId
  return undefined
}

function entry(overrides: Partial<RestartManifestEntry> = {}): RestartManifestEntry {
  return {
    slotId: 'slot-worker',
    callsign: 'cx-codorq-iota',
    family: 'codex',
    roles: ['worker'],
    cwd: '/tmp/codorq',
    priorAgentId: 'codex-codorq-runtime-319',
    priorSessionId: 'session-before-restart',
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 2,
    tmuxPaneId: '%19',
    isLead: false,
    ...overrides
  }
}

function manifest(entries: RestartManifestEntry[]): RestartManifest {
  return {
    workspaceId: 'codorq-runtime',
    fleetRevision: 'fleet-7',
    restartGeneration: 4,
    capturedAt: '2026-09-10T00:00:00.000Z',
    entries
  }
}

function pane(overrides: Partial<PlannedRestartPaneSnapshot> = {}): PlannedRestartPaneSnapshot {
  return {
    paneId: '%19',
    sessionName: 'tns-codorq',
    windowIndex: 1,
    paneIndex: 2,
    ...overrides
  }
}

test('an exact live pane is bound before the CLI is started', () => {
  const plan = planPlannedRestartRecovery({ manifest: manifest([entry()]), panes: [pane()] })
  assert.equal(plan.manifestValid, true)
  assert.deepEqual(plan.dispatchGate, {
    requiredSlotIds: ['slot-worker'],
    recoveredSlotIds: [],
    pendingSlotIds: ['slot-worker'],
    acceptedNonDispatchableSlotIds: [],
    canResume: false
  })
  assert.deepEqual(plan.actions, [{
    kind: 'bind_before_start',
    slotId: 'slot-worker',
    paneId: '%19',
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 2,
    isLead: false
  }])
})

test('a missing pane is created instead of binding by reused coordinates', () => {
  const plan = planPlannedRestartRecovery({ manifest: manifest([entry()]), panes: [] })
  assert.deepEqual(plan.actions, [{
    kind: 'create_pane',
    slotId: 'slot-worker',
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 2,
    isLead: false
  }])
})

test('a pane id reused at the old coordinates is operator-gated', () => {
  const plan = planPlannedRestartRecovery({
    manifest: manifest([entry()]),
    panes: [pane({ paneId: '%605' })]
  })
  assert.deepEqual(plan.actions, [{
    kind: 'operator_gate',
    slotId: 'slot-worker',
    isLead: false,
    reason: 'pane_id_changed',
    detail: 'declared pane %19 is absent; coordinates tns-codorq:1.2 now belong to %605'
  }])
})

test('ORB2 fixture keeps epsilon lead at %10, beta worker at %12, and stale epsilon %605 gated', () => {
  const plan = planPlannedRestartRecovery({
    manifest: manifest([
      entry({ slotId: 'epsilon-lead', callsign: 'cx-orb2-epsilon', tmuxPaneId: '%10', tmuxPaneIndex: 0, isLead: true }),
      entry({ slotId: 'beta-worker', callsign: 'cx-orb2-beta', tmuxPaneId: '%12', tmuxPaneIndex: 2 }),
      entry({ slotId: 'epsilon-stale-history', callsign: 'cx-orb2-epsilon', tmuxPaneId: '%605', tmuxPaneIndex: 3 })
    ]),
    panes: [
      pane({ paneId: '%10', paneIndex: 0 }),
      pane({ paneId: '%12', paneIndex: 2 }),
      pane({ paneId: '%605', paneIndex: 3 })
    ]
  })
  assert.deepEqual(plan.actions.map((action) => action.kind), ['bind_before_start', 'bind_before_start', 'bind_before_start'])
  assert.equal(plan.actions[0]?.isLead, true)
  assert.equal(boundPaneId(plan.actions[0]), '%10')
  assert.equal(boundPaneId(plan.actions[1]), '%12')
  assert.equal(boundPaneId(plan.actions[2]), '%605')
  assert.equal(plan.actions[2]?.slotId, 'epsilon-stale-history')
})

test('persisted skip is an explicit non-dispatchable decision while abort/retry remain gated', () => {
  const base = manifest([
    entry({ slotId: 'slot-worker' }),
    entry({ slotId: 'slot-lead', isLead: true, tmuxPaneId: '%10', tmuxPaneIndex: 0 })
  ])
  const withSkip = planPlannedRestartRecovery({
    manifest: {
      ...base,
      recoveryDecisions: {
        'slot-worker': { decision: 'skip', decidedAt: '2026-09-10T00:00:00.000Z' }
      }
    },
    panes: [],
    restoredSlotIds: ['slot-lead']
  })
  assert.equal(withSkip.actions[0]?.kind, 'operator_decision')
  assert.equal(withSkip.dispatchGate.canResume, true)
  assert.deepEqual(withSkip.dispatchGate.acceptedNonDispatchableSlotIds, ['slot-worker'])

  const withAbort = planPlannedRestartRecovery({
    manifest: {
      ...base,
      recoveryDecisions: {
        'slot-worker': { decision: 'abort', decidedAt: '2026-09-10T00:00:00.000Z' }
      }
    },
    panes: [],
    restoredSlotIds: ['slot-lead']
  })
  assert.equal(withAbort.actions[0]?.kind, 'operator_decision')
  assert.equal(withAbort.dispatchGate.canResume, false)
})

test('a stable pane id at changed coordinates is operator-gated', () => {
  const plan = planPlannedRestartRecovery({
    manifest: manifest([entry()]),
    panes: [pane({ windowIndex: 2, paneIndex: 1 })]
  })
  assert.equal(plan.actions[0]?.kind, 'operator_gate')
  assert.equal(plan.actions[0]?.reason, 'pane_coordinates_mismatch')
})

test('completed slots are no-ops on a retry and the lead flag is preserved', () => {
  const plan = planPlannedRestartRecovery({
    manifest: manifest([
      entry({ slotId: 'slot-lead', callsign: 'cx-codorq-alpha', tmuxPaneId: '%10', tmuxPaneIndex: 0, isLead: true }),
      entry({ slotId: 'slot-worker' })
    ]),
    panes: [],
    restoredSlotIds: ['slot-lead']
  })
  assert.deepEqual(plan.actions, [
    { kind: 'already_restored', slotId: 'slot-lead', paneId: '%10', isLead: true },
    {
      kind: 'create_pane',
      slotId: 'slot-worker',
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2,
      isLead: false
    }
  ])
  assert.deepEqual(plan.dispatchGate, {
    requiredSlotIds: ['slot-lead', 'slot-worker'],
    recoveredSlotIds: ['slot-lead'],
    pendingSlotIds: ['slot-worker'],
    acceptedNonDispatchableSlotIds: [],
    canResume: false
  })
})

test('dispatch resumes only after required slots recover or an operator accepts them as non-dispatchable', () => {
  const manifestValue = manifest([
    entry({ slotId: 'slot-lead', callsign: 'cx-codorq-alpha', tmuxPaneId: '%10', tmuxPaneIndex: 0, isLead: true }),
    entry({ slotId: 'slot-worker' })
  ])
  const blocked = planPlannedRestartRecovery({
    manifest: manifestValue,
    panes: [pane({ paneId: '%10', paneIndex: 0 })],
    requiredSlotIds: ['slot-lead', 'slot-worker'],
    restoredSlotIds: ['slot-lead']
  })
  assert.equal(blocked.dispatchGate.canResume, false)
  assert.deepEqual(blocked.dispatchGate.pendingSlotIds, ['slot-worker'])

  const accepted = planPlannedRestartRecovery({
    manifest: manifestValue,
    panes: [pane({ paneId: '%10', paneIndex: 0 })],
    requiredSlotIds: ['slot-lead', 'slot-worker'],
    restoredSlotIds: ['slot-lead'],
    acceptedNonDispatchableSlotIds: ['slot-worker']
  })
  assert.equal(accepted.dispatchGate.canResume, true)
  assert.deepEqual(accepted.dispatchGate.acceptedNonDispatchableSlotIds, ['slot-worker'])
  assert.deepEqual(accepted.dispatchGate.pendingSlotIds, [])
})

test('invalid manifests fail closed before any pane action is planned', () => {
  const plan = planPlannedRestartRecovery({
    manifest: manifest([
      entry({ slotId: 'lead-a', isLead: true, tmuxPaneId: '%10', tmuxPaneIndex: 0 }),
      entry({ slotId: 'lead-b', isLead: true, tmuxPaneId: '%11', tmuxPaneIndex: 1 })
    ]),
    panes: []
  })
  assert.equal(plan.manifestValid, false)
  assert.equal(plan.actions.length, 0)
  assert.equal(plan.dispatchGate.canResume, false)
  assert.match(plan.blockingReasons[0] || '', /restart_manifest_multiple_lead_slots/)
})

test('the executor binds before marking a slot restored and then opens dispatch', async () => {
  const manifestValue = manifest([entry()])
  const plan = planPlannedRestartRecovery({ manifest: manifestValue, panes: [pane()] })
  const events: string[] = []
  const result = await applyPlannedRestartRecovery({
    manifest: manifestValue,
    plan,
    executor: {
      async createPane() {
        throw new Error('create_not_expected')
      },
      async bindBeforeStart(action) {
        events.push(`bind:${action.paneId}`)
      },
      async markRestored(slotId, paneId) {
        events.push(`mark:${slotId}:${paneId}`)
      }
    }
  })
  assert.deepEqual(events, ['bind:%19', 'mark:slot-worker:%19'])
  assert.deepEqual(result.restoredSlotIds, ['slot-worker'])
  assert.equal(result.dispatchGate.canResume, true)
  assert.deepEqual(result.failed, [])
})

test('a created pane is verified, then bound, before it can be marked restored', async () => {
  const manifestValue = manifest([entry()])
  const plan = planPlannedRestartRecovery({ manifest: manifestValue, panes: [] })
  const events: string[] = []
  const result = await applyPlannedRestartRecovery({
    manifest: manifestValue,
    plan,
    executor: {
      async createPane() {
        events.push('create')
        return pane({ paneId: '%77' })
      },
      async bindBeforeStart(action) {
        events.push(`bind:${action.paneId}`)
      },
      async markRestored(slotId) {
        events.push(`mark:${slotId}`)
      }
    }
  })
  assert.deepEqual(events, ['create', 'bind:%77', 'mark:slot-worker'])
  assert.equal(result.dispatchGate.canResume, true)
})

test('a created pane with unexpected coordinates fails before bind or restore', async () => {
  const manifestValue = manifest([entry()])
  const plan = planPlannedRestartRecovery({ manifest: manifestValue, panes: [] })
  const events: string[] = []
  const result = await applyPlannedRestartRecovery({
    manifest: manifestValue,
    plan,
    executor: {
      async createPane() {
        return pane({ paneId: '%77', paneIndex: 3 })
      },
      async bindBeforeStart() {
        events.push('bind')
      },
      async markRestored() {
        events.push('mark')
      }
    }
  })
  assert.deepEqual(events, [])
  assert.deepEqual(result.failed, [{ slotId: 'slot-worker', reason: 'created_pane_coordinates_mismatch' }])
  assert.equal(result.dispatchGate.canResume, false)
})
