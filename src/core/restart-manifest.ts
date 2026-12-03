/**
 * The bounded manifest a planned restart writes before the runtime stops, and the post-boot
 * coordinator reads to put each pane back where it was (task 4b15c039, AC2).
 *
 * Deliberately NOT a fleet/slot data model. The approved brief (summary d972f619, Decision 1)
 * makes fleet slots first-class durable records, and the parent's AC6 assigns that data model to
 * its own child. So a manifest entry references its slot by opaque id and says nothing about what
 * a slot record contains: whatever shape that child lands, this stays valid. Defining a second
 * slot shape here is how two siblings end up disagreeing and one gets rewritten.
 */

/** Everything needed to put one pane back, and nothing that belongs to another record. */
export interface RestartManifestEntry {
  /** Opaque reference to the declared fleet slot. Its shape is owned elsewhere, on purpose. */
  slotId: string
  callsign: string
  family: string
  model?: string
  roles: string[]
  cwd: string
  /** Legacy transport field; recovery derives its launch command from stored agent configuration. */
  launchRecipe?: string
  /** The identity this pane held before the restart, so recovery can prove an exact match. */
  priorAgentId: string
  priorSessionId: string
  tmuxSessionName?: string
  tmuxWindowIndex?: number
  tmuxPaneIndex?: number
  /** Stable tmux pane identity; coordinates alone can be reused by a different pane after boot. */
  tmuxPaneId?: string
  /** The task the pane was working, so the operator can see what a failed slot would strand. */
  activeTaskId?: string
  /** True for exactly one entry at most; the lead returns only to its declared slot (AC5). */
  isLead: boolean
}

export interface RestartManifest {
  workspaceId: string
  /** Which approved fleet revision this manifest was captured against. */
  fleetRevision: string
  /**
   * Increments once per planned restart. Part of what binds a recovery lease to one restart, so a
   * manifest from an earlier restart cannot authorize a rebind after a later one.
   */
  restartGeneration: number
  capturedAt: string
  entries: RestartManifestEntry[]
  /** Operator decisions for exception slots; retained across recovery retries. */
  recoveryDecisions?: Record<string, RestartRecoveryDecisionRecord>
}

export type RestartRecoveryDecision = 'retry' | 'replace' | 'skip' | 'abort'

export interface RestartRecoveryDecisionRecord {
  decision: RestartRecoveryDecision
  decidedAt: string
  decidedBy?: string
  note?: string
}

export const MANIFEST_LEAD_CONFLICT = 'restart_manifest_multiple_lead_slots'
export const MANIFEST_DUPLICATE_SLOT = 'restart_manifest_duplicate_slot'
export const MANIFEST_DUPLICATE_PANE = 'restart_manifest_duplicate_pane'
export const MANIFEST_MISSING_PANE_ID = 'restart_manifest_missing_pane_id'
export const MANIFEST_UNKNOWN_DECISION_SLOT = 'restart_manifest_unknown_decision_slot'
export const MANIFEST_INVALID_DECISION = 'restart_manifest_invalid_decision'

/**
 * Invariants that must hold before the runtime stops, because after it stops there is nobody left
 * to reject a bad manifest and the coordinator would act on it blind. Returns every violation
 * rather than the first, so one drain reports all of them instead of one per restart attempt.
 */
export function validateRestartManifest(manifest: RestartManifest): string[] {
  const problems: string[] = []

  const leadCount = manifest.entries.filter((entry) => entry.isLead).length
  if (leadCount > 1) problems.push(`${MANIFEST_LEAD_CONFLICT}: ${leadCount} entries claim the lead slot`)

  const seenSlots = new Set<string>()
  for (const entry of manifest.entries) {
    if (seenSlots.has(entry.slotId)) problems.push(`${MANIFEST_DUPLICATE_SLOT}: ${entry.slotId}`)
    seenSlots.add(entry.slotId)
  }

  // Two entries pointing at one pane would have the coordinator launch two CLIs into it, which is
  // the duplicate-pane outcome AC6 forbids and the reconciler could not undo.
  const seenPanes = new Set<string>()
  for (const entry of manifest.entries) {
    if (!entry.tmuxSessionName || typeof entry.tmuxPaneIndex !== 'number') continue
    if (!entry.tmuxPaneId) {
      problems.push(`${MANIFEST_MISSING_PANE_ID}: ${entry.slotId}`)
      continue
    }
    const pane = `${entry.tmuxSessionName}:${entry.tmuxWindowIndex ?? 0}.${entry.tmuxPaneIndex}`
    if (seenPanes.has(pane)) problems.push(`${MANIFEST_DUPLICATE_PANE}: ${pane}`)
    seenPanes.add(pane)
  }

  const declaredSlots = new Set(manifest.entries.map((entry) => entry.slotId))
  for (const [slotId, record] of Object.entries(manifest.recoveryDecisions || {})) {
    if (!declaredSlots.has(slotId)) problems.push(`${MANIFEST_UNKNOWN_DECISION_SLOT}: ${slotId}`)
    if (!record || !['retry', 'replace', 'skip', 'abort'].includes(record.decision)) {
      problems.push(`${MANIFEST_INVALID_DECISION}: ${slotId}`)
    }
  }

  return problems
}

/**
 * Whether a manifest entry may be rebound without an ordinary takeover approval. The brief allows
 * that only for an exact match, so every field the lease is bound to is compared and anything
 * unequal falls back to the operator-gated path (AC4).
 */
export function matchesPlannedRestartSlot(
  entry: RestartManifestEntry,
  observed: { slotId: string; priorAgentId: string; priorSessionId: string }
): boolean {
  return entry.slotId === observed.slotId &&
    entry.priorAgentId === observed.priorAgentId &&
    entry.priorSessionId === observed.priorSessionId
}

// --- persistence -------------------------------------------------------------------------
//
// The manifest is a file, not a database row, and that is a decision rather than a shortcut.
// Its purpose is to survive the runtime being stopped, and the post-boot coordinator has to read
// it BEFORE the runtime is necessarily back up. A row in the database the runtime owns would need
// the runtime running to learn how to restore the runtime's own panes.
//
// It also does not collide with the fleet/slot records a sibling child owns: those describe
// declared desired state and outlive any restart, while this is a transient artifact scoped to
// one restart generation. If the lead rules that it belongs in the database, only the three
// functions below change - the shape above and every caller stay as they are.

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function restartManifestPath(workspaceId: string, dataDir?: string): string {
  const root = dataDir || process.env.CODORQ_DIR || join(homedir(), '.codorq')
  return join(root, 'restart-manifests', `${workspaceId}.json`)
}

export function restartManifestDir(dataDir?: string): string {
  return dirname(restartManifestPath('any', dataDir))
}

/**
 * Workspace ids with a manifest file on disk right now.
 *
 * The boot coordinator cannot ask the database which workspace restarted: a restart is exactly the
 * event that took the runtime down, and the manifest is deliberately a file so it can be read
 * before the runtime is back. So boot discovers pending work by listing the directory.
 *
 * Returns names only and reads no file, because a caller must be able to answer "is there anything
 * to recover" on every normal boot without paying to parse, and without a corrupt manifest turning
 * an ordinary boot into a failed one. Reading and validating stays with readRestartManifest, where
 * corruption is still an operator-gated error rather than a silent skip.
 */
export function listPendingRestartManifestWorkspaceIds(dataDir?: string): string[] {
  let names: string[]
  try {
    names = readdirSync(restartManifestDir(dataDir))
  } catch (error) {
    // No directory means no planned restart has ever been prepared here, which is the normal case.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return names
    // `.writing` is the staging name writeRestartManifest renames from; a crash mid-write can
    // leave one behind, and it is not a manifest.
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((workspaceId) => workspaceId.length > 0)
    .sort()
}

/**
 * Written via a temporary file and a rename. The alternative failure is silent and expensive: a
 * drain interrupted mid-write would leave a truncated manifest that the coordinator reads at boot
 * as authoritative. rename is atomic within a filesystem, so a reader sees either the previous
 * manifest or the complete new one, never half of either.
 */
export function writeRestartManifest(manifest: RestartManifest, dataDir?: string): string {
  const problems = validateRestartManifest(manifest)
  if (problems.length > 0) {
    throw new Error(`Refusing to write an invalid restart manifest: ${problems.join('; ')}`)
  }
  const path = restartManifestPath(manifest.workspaceId, dataDir)
  mkdirSync(dirname(path), { recursive: true })
  const staging = `${path}.writing`
  writeFileSync(staging, JSON.stringify(manifest, null, 2), 'utf-8')
  renameSync(staging, path)
  return path
}

/** Null is the ordinary "no planned restart happened" answer; corruption is not. */
export function readRestartManifest(workspaceId: string, dataDir?: string): RestartManifest | null {
  let raw: string
  try {
    raw = readFileSync(restartManifestPath(workspaceId, dataDir), 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Restart manifest for ${workspaceId} could not be read; recovery must be operator-gated: ${detail}`,
      { cause: error }
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Treating a corrupt manifest as "no manifest" would silently downgrade a planned restart to
    // an unplanned one, sending every pane through operator approval with no explanation of why.
    throw new Error(`Restart manifest for ${workspaceId} is present but unreadable; recovery must be operator-gated.`)
  }
  const manifest = parsed as RestartManifest
  const problems = validateRestartManifest(manifest)
  if (problems.length > 0) {
    throw new Error(`Restart manifest for ${workspaceId} is invalid: ${problems.join('; ')}`)
  }
  return manifest
}

/**
 * Single-use, per the brief's bounded recovery lease. Reading does not spend it; completing
 * recovery does. Without the delete, a second boot or a retry after partial recovery would rebind
 * panes again with no operator approval.
 */
export function consumeRestartManifest(workspaceId: string, dataDir?: string): void {
  rmSync(restartManifestPath(workspaceId, dataDir), { force: true })
}

/** Spend one slot lease while leaving the remaining fleet slots recoverable. */
export function consumeRestartManifestSlot(workspaceId: string, slotId: string, dataDir?: string): boolean {
  const manifest = readRestartManifest(workspaceId, dataDir)
  if (!manifest) return false
  const entries = manifest.entries.filter((entry) => entry.slotId !== slotId)
  if (entries.length === manifest.entries.length) return false
  const recoveryDecisions = { ...(manifest.recoveryDecisions || {}) }
  delete recoveryDecisions[slotId]
  writeRestartManifest({
    ...manifest,
    entries,
    recoveryDecisions: Object.keys(recoveryDecisions).length > 0 ? recoveryDecisions : undefined
  }, dataDir)
  return true
}

/** Restore a failed slot lease and leave it operator-gated for an explicit retry/replace decision. */
export function restoreRestartManifestSlot(
  workspaceId: string,
  entry: RestartManifestEntry,
  reason: string,
  dataDir?: string
): RestartManifest {
  const manifest = readRestartManifest(workspaceId, dataDir)
  if (!manifest) throw new Error(`No planned restart manifest exists for ${workspaceId}`)
  const entries = manifest.entries.some((candidate) => candidate.slotId === entry.slotId)
    ? manifest.entries
    : [...manifest.entries, entry]
  const recoveryDecisions = {
    ...(manifest.recoveryDecisions || {}),
    [entry.slotId]: {
      decision: 'abort' as const,
      decidedAt: new Date().toISOString(),
      decidedBy: 'recovery-executor',
      note: reason
    }
  }
  const next = { ...manifest, entries, recoveryDecisions }
  writeRestartManifest(next, dataDir)
  return next
}

/** Persist one operator recovery decision without spending any slot lease. */
export function recordRestartRecoveryDecision(
  workspaceId: string,
  slotId: string,
  decision: RestartRecoveryDecision,
  decidedBy?: string,
  note?: string,
  dataDir?: string
): RestartManifest {
  const manifest = readRestartManifest(workspaceId, dataDir)
  if (!manifest) throw new Error(`No planned restart manifest exists for ${workspaceId}`)
  if (!manifest.entries.some((entry) => entry.slotId === slotId)) {
    throw new Error(`Restart recovery decision references unknown slot ${slotId}`)
  }
  const recoveryDecisions = { ...(manifest.recoveryDecisions || {}) }
  // Retry is the operator's request to clear the exception and re-run normal reconciliation; it
  // is not itself a blocking state that should keep producing an operator_decision action.
  if (decision === 'retry') {
    delete recoveryDecisions[slotId]
  } else {
    recoveryDecisions[slotId] = {
      decision,
      decidedAt: new Date().toISOString(),
      ...(decidedBy ? { decidedBy } : {}),
      ...(note ? { note } : {})
    }
  }
  const next: RestartManifest = {
    ...manifest,
    recoveryDecisions: Object.keys(recoveryDecisions).length > 0 ? recoveryDecisions : undefined
  }
  writeRestartManifest(next, dataDir)
  return next
}
