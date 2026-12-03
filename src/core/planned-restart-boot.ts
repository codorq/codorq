import type { MemoryService } from './service.js'
import type {
  PlannedRestartRecoveryApplyResult,
  PlannedRestartRecoveryExecutor
} from './planned-restart-recovery.js'
import { listPendingRestartManifestWorkspaceIds } from './restart-manifest.js'

type PlannedRestartBootService = Pick<MemoryService, 'readPlannedRestartManifest' | 'applyPlannedRestartRecoveryAsync'>

export function assertCompleteRuntimeForPendingRestart(
  entrypoint: 'mcp-http' | 'web',
  dataDir?: string
): void {
  const workspaceIds = listPendingRestartManifestWorkspaceIds(dataDir)
  if (workspaceIds.length === 0) return

  throw new Error(
    `Refusing to start standalone ${entrypoint} while planned restart recovery is pending for ` +
    `${workspaceIds.join(', ')}. Start the complete runtime with "npm run up" so MCP, Web, and ` +
    'Channel transport are live before recovery can resume dispatch.'
  )
}

/**
 * Post-boot planned-restart recovery (task 8c0ead77).
 *
 * Everything this calls already existed and is exercised by the operator routes: the drain writes a
 * manifest, `applyPlannedRestartRecoveryAsync` reconciles slots and owns the dispatch gate, and the
 * tmux executor performs the pane work. The only thing missing was a caller on the production boot
 * path, so a machine restart still required an operator to press the button that the runtime could
 * have pressed itself.
 *
 * Two properties matter more than completeness here:
 *
 * - A normal boot must be untouched. Almost every boot has no manifest, so the check is a single
 *   directory listing that reads no file and mutates nothing.
 * - A failed recovery must not fail the boot. The runtime coming up is what makes the failure
 *   visible and fixable: `applyPlannedRestartRecoveryAsync` leaves the workspace draining with
 *   operator decisions attached, and the Cockpit recovery surface reads that state. Throwing here
 *   would take down the one process able to report the problem, so every error is captured per
 *   workspace and returned instead.
 */

export interface PlannedRestartBootRecoveryOutcome {
  workspaceId: string
  /** Absent when the manifest could not be read or recovery threw; `error` says why. */
  result?: PlannedRestartRecoveryApplyResult
  error?: string
}

export interface PlannedRestartBootRecoveryDeps {
  service: PlannedRestartBootService
  dataDir?: string
  /**
   * Builds the executor for one workspace's manifest. Injected rather than imported so this module
   * stays free of the tmux/web layer, and so a test can prove the boot path reaches the executor
   * without driving real panes.
   */
  buildExecutor: (input: {
    workspaceId: string
    fleetRevision: string
    restartGeneration: number
  }) => PlannedRestartRecoveryExecutor
  onEvent?: (event: {
    kind: 'skipped' | 'recovered' | 'failed'
    workspaceId?: string
    detail?: string
  }) => void
}

export async function runPlannedRestartRecoveryOnBoot(
  deps: PlannedRestartBootRecoveryDeps
): Promise<PlannedRestartBootRecoveryOutcome[]> {
  let workspaceIds: string[]
  try {
    workspaceIds = listPendingRestartManifestWorkspaceIds(deps.dataDir)
  } catch (error) {
    // An unreadable manifest directory is not a reason to refuse to boot.
    deps.onEvent?.({ kind: 'failed', detail: describe(error) })
    return []
  }

  if (workspaceIds.length === 0) {
    deps.onEvent?.({ kind: 'skipped', detail: 'no pending planned-restart manifest' })
    return []
  }

  const outcomes: PlannedRestartBootRecoveryOutcome[] = []
  for (const workspaceId of workspaceIds) {
    // A skipped workspace is reported through onEvent and deliberately produces no outcome row, so
    // an empty return always means "this boot recovered nothing", whether or not a spent manifest
    // file happened to still be on disk.
    const outcome = await recoverOneWorkspace(deps, workspaceId)
    if (outcome) outcomes.push(outcome)
  }
  return outcomes
}

async function recoverOneWorkspace(
  deps: PlannedRestartBootRecoveryDeps,
  workspaceId: string
): Promise<PlannedRestartBootRecoveryOutcome | null> {
  try {
    // A corrupt manifest throws here by design: the drain recorded that a planned restart happened,
    // so treating it as "nothing to do" would silently downgrade it to an unplanned restart and send
    // every pane through operator approval with no explanation. Recorded and surfaced instead.
    const manifest = deps.service.readPlannedRestartManifest(workspaceId, deps.dataDir)
    if (!manifest) {
      // The file disappeared between listing and reading, most plausibly because an operator ran
      // recovery through the routes while the runtime was coming up. Nothing left to do.
      deps.onEvent?.({ kind: 'skipped', workspaceId, detail: 'manifest no longer present' })
      return null
    }

    // A fully recovered restart spends every slot lease individually and leaves the file behind
    // holding an empty entry list. That file is not pending work, and running recovery against it
    // would report a successful no-op on every subsequent boot for the life of the machine, which
    // reads in the log exactly like a restart that keeps happening.
    if (manifest.entries.length === 0) {
      deps.onEvent?.({ kind: 'skipped', workspaceId, detail: 'manifest has no unspent slot leases' })
      return null
    }

    const result = await deps.service.applyPlannedRestartRecoveryAsync({
      workspaceId,
      dataDir: deps.dataDir,
      // Every slot the manifest recorded is required: the drain wrote exactly the fleet it took
      // down, so dispatch should not reopen until each one is back or explicitly accepted. Passing
      // nothing here would let the gate open on a partial fleet.
      requiredSlotIds: manifest.entries.map((entry) => entry.slotId),
      executor: deps.buildExecutor({
        workspaceId,
        fleetRevision: manifest.fleetRevision,
        restartGeneration: manifest.restartGeneration
      })
    })

    if (!result) {
      deps.onEvent?.({ kind: 'skipped', workspaceId, detail: 'no recovery plan for the manifest' })
      return null
    }

    deps.onEvent?.({
      kind: result.failed.length > 0 ? 'failed' : 'recovered',
      workspaceId,
      detail: `restored ${result.restoredSlotIds.length}, failed ${result.failed.length}, dispatch ${result.dispatchGate.canResume ? 'resumed' : 'held'}`
    })
    return { workspaceId, result }
  } catch (error) {
    deps.onEvent?.({ kind: 'failed', workspaceId, detail: describe(error) })
    return { workspaceId, error: describe(error) }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
