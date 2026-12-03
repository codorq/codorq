/**
 * Pure post-boot reconciliation for a planned-restart manifest.
 *
 * This module deliberately plans actions instead of starting a CLI. The coordinator can apply
 * the returned actions in order, binding an exact live pane before starting its process. Keeping
 * the decision pure makes retries idempotent and gives the operator an explicit gate whenever a
 * pane was reused or the live tmux state is ambiguous.
 */

import {
  validateRestartManifest,
  type RestartManifest,
  type RestartManifestEntry,
  type RestartRecoveryDecision
} from './restart-manifest.js'

export interface PlannedRestartPaneSnapshot {
  paneId: string
  sessionName: string
  windowIndex?: number
  paneIndex?: number
  dead?: boolean
}

export type PlannedRestartRecoveryAction =
  | {
      kind: 'bind_before_start'
      slotId: string
      paneId: string
      tmuxSessionName: string
      tmuxWindowIndex: number
      tmuxPaneIndex: number
      isLead: boolean
    }
  | {
      kind: 'create_pane'
      slotId: string
      tmuxSessionName?: string
      tmuxWindowIndex?: number
      tmuxPaneIndex?: number
      isLead: boolean
    }
  | {
      kind: 'already_restored'
      slotId: string
      paneId?: string
      isLead: boolean
    }
  | {
      kind: 'operator_decision'
      slotId: string
      isLead: boolean
      decision: RestartRecoveryDecision
    }
  | {
      kind: 'operator_gate'
      slotId: string
      isLead: boolean
      reason: 'pane_id_changed' | 'pane_coordinates_mismatch' | 'duplicate_live_pane'
      detail: string
    }

export type PlannedRestartOperatorGateReason =
  | 'pane_id_changed'
  | 'pane_coordinates_mismatch'
  | 'duplicate_live_pane'

export interface PlannedRestartRecoveryPlan {
  manifestValid: boolean
  blockingReasons: string[]
  actions: PlannedRestartRecoveryAction[]
  dispatchGate: PlannedRestartDispatchGate
}

export interface PlannedRestartRecoveryExecutor {
  /** Create only the missing pane; this callback must not launch a CLI. */
  createPane: (
    action: Extract<PlannedRestartRecoveryAction, { kind: 'create_pane' }>,
    entry: RestartManifestEntry
  ) => Promise<PlannedRestartPaneSnapshot>
  /** Bind the identity and start the CLI only after exact pane evidence is available. */
  bindBeforeStart: (
    action: Extract<PlannedRestartRecoveryAction, { kind: 'bind_before_start' }>,
    entry: RestartManifestEntry
  ) => Promise<void>
  /** Persist the completed slot so a later retry is a no-op. */
  markRestored: (slotId: string, paneId: string) => Promise<void>
  /** Restore a failed lease and persist an operator gate so retry cannot silently duplicate work. */
  markFailed?: (slotId: string, entry: RestartManifestEntry, reason: string) => Promise<void>
}

export interface PlannedRestartRecoveryApplyInput {
  manifest: RestartManifest
  plan: PlannedRestartRecoveryPlan
  executor: PlannedRestartRecoveryExecutor
}

export interface PlannedRestartRecoveryApplyResult {
  restoredSlotIds: string[]
  failed: Array<{ slotId: string; reason: string }>
  operatorGates: Array<{ slotId: string; reason: string; detail: string }>
  dispatchGate: PlannedRestartDispatchGate
}

export interface PlannedRestartDispatchGate {
  requiredSlotIds: string[]
  recoveredSlotIds: string[]
  pendingSlotIds: string[]
  acceptedNonDispatchableSlotIds: string[]
  canResume: boolean
}

export interface PlannedRestartRecoveryInput {
  manifest: RestartManifest
  panes: PlannedRestartPaneSnapshot[]
  /** Slots already completed by an earlier attempt in this same recovery generation. */
  restoredSlotIds?: Iterable<string>
  /** Required slots gate dispatch; defaults to every declared manifest slot. */
  requiredSlotIds?: Iterable<string>
  /** Explicit operator decisions that permit dispatch without restoring a required slot. */
  acceptedNonDispatchableSlotIds?: Iterable<string>
}

function coordinateKey(
  pane: Pick<PlannedRestartPaneSnapshot, 'sessionName' | 'windowIndex' | 'paneIndex'>
): string | null {
  if (typeof pane.paneIndex !== 'number') return null
  return `${pane.sessionName}:${pane.windowIndex ?? 0}.${pane.paneIndex}`
}

function declaredCoordinateKey(entry: RestartManifestEntry): string | null {
  if (!entry.tmuxSessionName || typeof entry.tmuxPaneIndex !== 'number') return null
  return `${entry.tmuxSessionName}:${entry.tmuxWindowIndex ?? 0}.${entry.tmuxPaneIndex}`
}

function gate(
  entry: RestartManifestEntry,
  reason: PlannedRestartOperatorGateReason,
  detail: string
): PlannedRestartRecoveryAction {
  return { kind: 'operator_gate', slotId: entry.slotId, isLead: entry.isLead, reason, detail }
}

/**
 * Reconcile one boot snapshot against one durable manifest.
 *
 * A stable pane id is the identity proof. Coordinates are only used to detect that the old pane
 * was reused by another process; they never authorize a bind on their own. `restoredSlotIds`
 * makes a retry a no-op for slots already completed, while untouched slots receive the same
 * action on every retry.
 */
export function planPlannedRestartRecovery(input: PlannedRestartRecoveryInput): PlannedRestartRecoveryPlan {
  const blockingReasons = validateRestartManifest(input.manifest)
  if (blockingReasons.length > 0) {
    return {
      manifestValid: false,
      blockingReasons,
      actions: [],
      dispatchGate: buildPlannedRestartDispatchGate(input.manifest, [], input.requiredSlotIds, input.acceptedNonDispatchableSlotIds)
    }
  }

  const restored = new Set(input.restoredSlotIds || [])
  const livePanes = input.panes.filter((pane) => !pane.dead)
  const panesById = new Map<string, PlannedRestartPaneSnapshot>()
  const duplicatePaneIds = new Set<string>()
  const panesByCoordinates = new Map<string, PlannedRestartPaneSnapshot>()
  const duplicateCoordinates = new Set<string>()
  for (const pane of livePanes) {
    if (panesById.has(pane.paneId)) duplicatePaneIds.add(pane.paneId)
    panesById.set(pane.paneId, pane)
    const coordinate = coordinateKey(pane)
    if (!coordinate) continue
    if (panesByCoordinates.has(coordinate)) duplicateCoordinates.add(coordinate)
    panesByCoordinates.set(coordinate, pane)
  }

  const actions: PlannedRestartRecoveryAction[] = []
  for (const entry of input.manifest.entries) {
    if (restored.has(entry.slotId)) {
      actions.push({ kind: 'already_restored', slotId: entry.slotId, paneId: entry.tmuxPaneId, isLead: entry.isLead })
      continue
    }
    const decision = input.manifest.recoveryDecisions?.[entry.slotId]?.decision
    if (decision) {
      actions.push({ kind: 'operator_decision', slotId: entry.slotId, isLead: entry.isLead, decision })
      continue
    }

    const declaredCoordinates = declaredCoordinateKey(entry)
    const livePane = entry.tmuxPaneId ? panesById.get(entry.tmuxPaneId) : undefined
    if (livePane && duplicatePaneIds.has(livePane.paneId)) {
      actions.push(gate(entry, 'duplicate_live_pane', `live tmux snapshot contains duplicate pane id ${livePane.paneId}`))
      continue
    }
    if (livePane) {
      const liveCoordinates = coordinateKey(livePane)
      if (declaredCoordinates !== liveCoordinates) {
        actions.push(gate(
          entry,
          'pane_coordinates_mismatch',
          `pane ${livePane.paneId} moved from ${declaredCoordinates || 'unknown'} to ${liveCoordinates || 'unknown'}`
        ))
        continue
      }
      if (liveCoordinates && duplicateCoordinates.has(liveCoordinates)) {
        actions.push(gate(entry, 'duplicate_live_pane', `live tmux snapshot contains duplicate pane coordinates ${liveCoordinates}`))
        continue
      }
      actions.push({
        kind: 'bind_before_start',
        slotId: entry.slotId,
        paneId: livePane.paneId,
        tmuxSessionName: livePane.sessionName,
        tmuxWindowIndex: livePane.windowIndex ?? 0,
        tmuxPaneIndex: livePane.paneIndex!,
        isLead: entry.isLead
      })
      continue
    }

    const reusedPane = declaredCoordinates ? panesByCoordinates.get(declaredCoordinates) : undefined
    if (reusedPane) {
      actions.push(gate(
        entry,
        'pane_id_changed',
        `declared pane ${entry.tmuxPaneId || 'unknown'} is absent; coordinates ${declaredCoordinates} now belong to ${reusedPane.paneId}`
      ))
      continue
    }

    actions.push({
      kind: 'create_pane',
      slotId: entry.slotId,
      tmuxSessionName: entry.tmuxSessionName,
      tmuxWindowIndex: entry.tmuxWindowIndex,
      tmuxPaneIndex: entry.tmuxPaneIndex,
      isLead: entry.isLead
    })
  }

  const recoveredSlotIds = actions
    .filter((action) => action.kind === 'already_restored')
    .map((action) => action.slotId)
  return {
    manifestValid: true,
    blockingReasons: [],
    actions,
    dispatchGate: buildPlannedRestartDispatchGate(
      input.manifest,
      recoveredSlotIds,
      input.requiredSlotIds,
      [
        ...(input.acceptedNonDispatchableSlotIds || []),
        ...actions.filter((action) => action.kind === 'operator_decision' && action.decision === 'skip').map((action) => action.slotId)
      ]
    )
  }
}

/**
 * Apply a previously computed plan in a strict order. Creation never starts a process: the
 * returned pane is checked, then converted into a bind action, and only that action may launch
 * the CLI. A slot is marked restored after the bind callback succeeds, which makes a retry safe
 * even if a later slot fails.
 */
export async function applyPlannedRestartRecovery(
  input: PlannedRestartRecoveryApplyInput
): Promise<PlannedRestartRecoveryApplyResult> {
  const entryBySlot = new Map(input.manifest.entries.map((entry) => [entry.slotId, entry]))
  const restoredSlotIds = new Set(
    input.plan.actions
      .filter((action) => action.kind === 'already_restored')
      .map((action) => action.slotId)
  )
  const failed: Array<{ slotId: string; reason: string }> = []
  const operatorGates: Array<{ slotId: string; reason: string; detail: string }> = []

  if (!input.plan.manifestValid) {
    return {
      restoredSlotIds: [],
      failed: [{ slotId: '*', reason: input.plan.blockingReasons.join('; ') || 'invalid_manifest' }],
      operatorGates,
      dispatchGate: input.plan.dispatchGate
    }
  }

  for (const action of input.plan.actions) {
    if (action.kind === 'already_restored') continue
    if (action.kind === 'operator_decision') {
      if (action.decision !== 'skip') {
        operatorGates.push({
          slotId: action.slotId,
          reason: action.decision,
          detail: `operator decision ${action.decision} must be resolved before automated recovery`
        })
      }
      continue
    }
    const entry = entryBySlot.get(action.slotId)
    if (!entry) {
      failed.push({ slotId: action.slotId, reason: 'manifest_entry_missing' })
      continue
    }
    if (action.kind === 'operator_gate') {
      operatorGates.push({ slotId: action.slotId, reason: action.reason, detail: action.detail })
      continue
    }

    try {
      let bindAction: Extract<PlannedRestartRecoveryAction, { kind: 'bind_before_start' }>
      if (action.kind === 'bind_before_start') {
        bindAction = action
      } else {
        const pane = await input.executor.createPane(action, entry)
        const expectedSession = action.tmuxSessionName
        const expectedWindow = action.tmuxWindowIndex ?? 0
        const expectedPane = action.tmuxPaneIndex
        if (!pane.paneId || pane.dead || pane.sessionName !== expectedSession ||
          (pane.windowIndex ?? 0) !== expectedWindow ||
          (typeof expectedPane === 'number' && pane.paneIndex !== expectedPane) ||
          typeof pane.paneIndex !== 'number') {
          throw new Error('created_pane_coordinates_mismatch')
        }
        bindAction = {
          kind: 'bind_before_start',
          slotId: action.slotId,
          paneId: pane.paneId,
          tmuxSessionName: pane.sessionName,
          tmuxWindowIndex: pane.windowIndex ?? 0,
          tmuxPaneIndex: pane.paneIndex,
          isLead: action.isLead
        }
      }
      await input.executor.bindBeforeStart(bindAction, entry)
      await input.executor.markRestored(action.slotId, bindAction.paneId)
      restoredSlotIds.add(action.slotId)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      try {
        await input.executor.markFailed?.(action.slotId, entry, reason)
      } catch (cleanupError) {
        failed.push({ slotId: action.slotId, reason: `${reason}; failure cleanup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}` })
        continue
      }
      failed.push({ slotId: action.slotId, reason })
    }
  }

  const requiredSlotIds = input.plan.dispatchGate.requiredSlotIds
  const acceptedNonDispatchableSlotIds = input.plan.dispatchGate.acceptedNonDispatchableSlotIds
  return {
    restoredSlotIds: [...restoredSlotIds],
    failed,
    operatorGates,
    dispatchGate: buildPlannedRestartDispatchGate(
      input.manifest,
      restoredSlotIds,
      requiredSlotIds,
      acceptedNonDispatchableSlotIds
    )
  }
}

export function buildPlannedRestartDispatchGate(
  manifest: RestartManifest,
  recoveredSlotIds: Iterable<string>,
  requiredSlotIdsInput?: Iterable<string>,
  acceptedNonDispatchableSlotIdsInput?: Iterable<string>
): PlannedRestartDispatchGate {
  const declaredSlotIds = new Set(manifest.entries.map((entry) => entry.slotId))
  const requiredSlotIds = [...new Set(requiredSlotIdsInput || declaredSlotIds)]
    .filter((slotId) => declaredSlotIds.has(slotId))
  const recovered = new Set(recoveredSlotIds)
  const accepted = new Set(acceptedNonDispatchableSlotIdsInput || [])
  const acceptedNonDispatchableSlotIds = requiredSlotIds.filter((slotId) => accepted.has(slotId))
  const recoveredRequired = requiredSlotIds.filter((slotId) => recovered.has(slotId))
  const pendingSlotIds = requiredSlotIds.filter(
    (slotId) => !recovered.has(slotId) && !accepted.has(slotId)
  )
  return {
    requiredSlotIds,
    recoveredSlotIds: recoveredRequired,
    pendingSlotIds,
    acceptedNonDispatchableSlotIds,
    canResume: pendingSlotIds.length === 0
  }
}
