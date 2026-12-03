import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  checkWorktreeInUse,
  defaultWorktreeDiskReportRunners,
  extractRetentionRecord,
  type WorktreeDiskReportRunners,
  type WorktreeRetentionRecord
} from './worktree-disk-report.js'
import { resolveWorkspaceWorkRoots } from './workspace-work-roots.js'

const DEFAULT_RETENTION_DAYS = 7

export interface WorktreeCloseRetireTaskLike {
  id: string
  status: string
  metadata?: Record<string, unknown>
}

export interface WorktreeCloseRetireDeps {
  getWorkspaceByIdAsync(workspaceId: string): Promise<{ id: string; primaryPath?: string | null; metadata?: Record<string, unknown> | null } | null>
  getTaskByIdAsync?(taskId: string): Promise<WorktreeCloseRetireTaskLike | null>
  getTaskGraphAsync(listId: string): Promise<{ tasks: WorktreeCloseRetireTaskLike[] }>
  // With `applies`, the writer reads the current metadata and writes the patch in one atomic step,
  // only when `applies(current)` holds, and returns whether it wrote.
  patchTaskMetadataAsync(
    taskId: string,
    metadataPatch: Record<string, unknown>,
    applies?: (current: Record<string, unknown>) => boolean
  ): Promise<boolean | void>
}

export interface WorktreeCloseRetireResult {
  action: 'none' | 'retired' | 'retained'
  retiredPaths: string[]
  retainedPaths: Array<{ path: string; reasons: string[]; retention: WorktreeRetentionRecord }>
}

export function safeRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(safeRealpath(root), safeRealpath(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function collectTaskBranches(metadata: Record<string, unknown> | undefined): string[] {
  if (!metadata || typeof metadata !== 'object') return []
  const out: string[] = []
  const evidence = metadata.evidence && typeof metadata.evidence === 'object' ? metadata.evidence as Record<string, unknown> : undefined
  if (typeof evidence?.branch === 'string' && evidence.branch.trim()) out.push(evidence.branch.trim())
  const accepted = metadata.acceptedCandidate && typeof metadata.acceptedCandidate === 'object' ? metadata.acceptedCandidate as Record<string, unknown> : undefined
  if (typeof accepted?.branch === 'string' && accepted.branch.trim()) out.push(accepted.branch.trim())
  return out
}

function isRegisteredLinkedWorktree(runners: WorktreeDiskReportRunners, repoPath: string, wtReal: string, repoReal: string): boolean {
  if (wtReal === repoReal) return false
  const listRes = runners.git(repoPath, ['worktree', 'list', '--porcelain'])
  if (listRes.status !== 0) return false
  for (const line of listRes.stdout.split('\n')) {
    if (!line.startsWith('worktree ')) continue
    const p = line.slice('worktree '.length).trim()
    if (p && safeRealpath(p) === wtReal) return true
  }
  return false
}

export function collectTaskWorktreePaths(metadata: Record<string, unknown> | undefined, repoPath: string): string[] {
  if (!metadata || typeof metadata !== 'object') return []
  const rawPaths: string[] = []
  if (typeof metadata.worktreePath === 'string' && metadata.worktreePath.trim()) {
    rawPaths.push(metadata.worktreePath.trim())
  }
  const evidence = metadata.evidence && typeof metadata.evidence === 'object' ? metadata.evidence as Record<string, unknown> : undefined
  for (const key of ['worktree', 'worktreePath']) {
    const val = evidence?.[key]
    if (typeof val === 'string' && val.trim()) rawPaths.push(val.trim())
  }
  const seen = new Set<string>()
  const resolved: string[] = []
  for (const raw of rawPaths) {
    const abs = isAbsolute(raw) ? raw : join(repoPath, raw)
    const real = safeRealpath(abs)
    if (seen.has(real)) continue
    seen.add(real)
    resolved.push(abs)
  }
  return resolved
}

// Another task keeps custody of a checkout while it is open, or while it is closed but still holds
// unexpired retention: closing the last open task must not remove what an earlier closed owner was
// promised to keep (finding 09851d44). Retention covers the closed task's own paths, not its branch.
export function holdsCustody(task: WorktreeCloseRetireTaskLike, closingTaskId: string | null, nowMs: number): boolean {
  if (task.id === closingTaskId) return false
  if (task.status !== 'done' && task.status !== 'cancelled') return true
  const retention = extractRetentionRecord(task.metadata, nowMs)
  return Boolean(retention && !retention.expired)
}

function custodyHolderLabel(task: WorktreeCloseRetireTaskLike): 'open_task' | 'retained_task' {
  return task.status === 'done' || task.status === 'cancelled' ? 'retained_task' : 'open_task'
}

export async function retireWorktreesOnTaskClose(
  deps: WorktreeCloseRetireDeps,
  input: {
    task: WorktreeCloseRetireTaskLike
    nextStatus: 'done' | 'cancelled'
    workspaceId: string
    actorAgentId?: string
    namespace: string
    legacyBaseDir?: string
    nowMs?: number
  },
  runners: WorktreeDiskReportRunners = defaultWorktreeDiskReportRunners
): Promise<WorktreeCloseRetireResult> {
  const nowMs = input.nowMs ?? Date.now()
  const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
  if (!workspace?.primaryPath) {
    return { action: 'none', retiredPaths: [], retainedPaths: [] }
  }
  const repoPath = workspace.primaryPath
  const candidates = collectTaskWorktreePaths(input.task.metadata, repoPath)
  if (candidates.length === 0) {
    return { action: 'none', retiredPaths: [], retainedPaths: [] }
  }

  const existingRetention = extractRetentionRecord(input.task.metadata, nowMs)
  if (existingRetention && !existingRetention.expired) {
    return {
      action: 'retained',
      retiredPaths: [],
      retainedPaths: candidates.map((path) => ({
        path,
        reasons: [`explicit_retention_until:${existingRetention.expiresAt}`],
        retention: existingRetention
      }))
    }
  }

  let worktreesDir: string | undefined
  try {
    worktreesDir = resolveWorkspaceWorkRoots(workspace).worktreesDir
  } catch {
    worktreesDir = undefined
  }
  const legacyWorkspaceRoot = input.legacyBaseDir ? join(input.legacyBaseDir, input.workspaceId) : undefined

  const graph = await deps.getTaskGraphAsync(`${input.namespace}::workspace-${input.workspaceId}`)
  const custodians = graph.tasks.filter((t) => holdsCustody(t, input.task.id, nowMs))

  let cwds: string[] | null = null
  let commands: string[] | null = null
  try { cwds = runners.processCwds() } catch { cwds = null }
  try { commands = runners.processCommands() } catch { commands = null }

  const repoReal = safeRealpath(repoPath)
  const retiredPaths: string[] = []
  const retainedPaths: Array<{ path: string; reasons: string[]; retention: WorktreeRetentionRecord }> = []
  // Retention written on the closing task after the first read is the operator's or owner's own
  // hold: it is reported and kept exactly, never replaced by the default record (finding 062f256b).
  let explicitHold: WorktreeRetentionRecord | null = null

  for (const wtPath of candidates) {
    const wtReal = safeRealpath(wtPath)
    if (wtReal === repoReal) continue
    if (!existsSync(wtPath)) continue

    const reasons: string[] = []
    let stat
    try {
      stat = lstatSync(wtPath)
      if (stat.isSymbolicLink() || !stat.isDirectory()) reasons.push('worktree_not_real_directory')
    } catch {
      reasons.push('worktree_stat_failed')
    }

    const inAllowedRoot =
      (worktreesDir !== undefined && isWithin(worktreesDir, wtPath)) ||
      (legacyWorkspaceRoot !== undefined && isWithin(legacyWorkspaceRoot, wtPath))
    if (!inAllowedRoot) reasons.push('worktree_outside_workspace_worktrees_root')

    if (!isRegisteredLinkedWorktree(runners, repoPath, wtReal, repoReal)) {
      reasons.push('not_registered_linked_worktree')
    }

    const branchRes = runners.git(wtPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const wtBranch = branchRes.status === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null

    // Check shared by another task that still holds custody (by path or branch)
    for (const other of custodians) {
      const holder = custodyHolderLabel(other)
      const otherPaths = collectTaskWorktreePaths(other.metadata, repoPath)
      if (otherPaths.some((p) => safeRealpath(p) === wtReal)) {
        reasons.push(`shared_with_${holder}:${other.id}`)
      }
      if (holder === 'open_task' && wtBranch && collectTaskBranches(other.metadata).includes(wtBranch)) {
        reasons.push(`branch_shared_with_${holder}:${other.id}`)
      }
    }

    // AC6: dirty check
    const statusRes = runners.git(wtPath, ['status', '--porcelain', '--ignore-submodules'])
    if (statusRes.status !== 0) reasons.push('git_status_unreadable')
    else if (statusRes.stdout.trim().length > 0) reasons.push('dirty_uncommitted_changes')

    // AC6: live process + open file check
    const usage = checkWorktreeInUse(wtPath, cwds, commands, runners.processOpenFiles)
    if (usage.inUse) reasons.push(usage.probeError ? 'process_probe_failed' : 'in_use_by_live_process')

    // AC6: HEAD reachability check
    const headRes = runners.git(wtPath, ['rev-parse', '--verify', 'HEAD'])
    const head = headRes.status === 0 ? headRes.stdout.trim() : ''
    if (!head) {
      reasons.push('head_unreadable')
    } else {
      const refRes = runners.git(repoPath, ['for-each-ref', '--contains', head])
      if (refRes.status !== 0 || !refRes.stdout.trim()) {
        reasons.push('head_unreachable_from_any_ref')
      }
    }

    if (reasons.length === 0 && head) {
      // Re-verify task custody, registered worktree identity, containing ref reachability,
      // clean status, and live process/open-file usage immediately before removal (AC6).
      if (deps.getTaskByIdAsync) {
        const latestClosing = await deps.getTaskByIdAsync(input.task.id)
        if (!latestClosing || (latestClosing.status !== 'done' && latestClosing.status !== 'cancelled')) {
          reasons.push(`closing_task_reopened:${latestClosing?.status ?? 'missing'}`)
        } else {
          const latestRetention = extractRetentionRecord(latestClosing.metadata, nowMs)
          if (latestRetention && !latestRetention.expired) {
            explicitHold = latestRetention
            reasons.push(`explicit_retention_until_on_recheck:${latestRetention.expiresAt}`)
          }
        }
      }
      const freshGraph = await deps.getTaskGraphAsync(`${input.namespace}::workspace-${input.workspaceId}`)
      const freshCustodians = freshGraph.tasks.filter((t) => holdsCustody(t, input.task.id, nowMs))
      for (const other of freshCustodians) {
        const holder = custodyHolderLabel(other)
        if (collectTaskWorktreePaths(other.metadata, repoPath).some((p) => safeRealpath(p) === wtReal)) {
          reasons.push(`shared_with_${holder}_on_recheck:${other.id}`)
        }
        if (holder === 'open_task' && wtBranch && collectTaskBranches(other.metadata).includes(wtBranch)) {
          reasons.push(`branch_shared_with_${holder}_on_recheck:${other.id}`)
        }
      }
      if (!isRegisteredLinkedWorktree(runners, repoPath, wtReal, repoReal)) {
        reasons.push('worktree_registration_changed_on_recheck')
      }
      let freshCwds: string[] | null = null
      let freshCommands: string[] | null = null
      try { freshCwds = runners.processCwds() } catch { freshCwds = null }
      try { freshCommands = runners.processCommands() } catch { freshCommands = null }
      const freshUsage = checkWorktreeInUse(wtPath, freshCwds, freshCommands, runners.processOpenFiles)
      const freshHead = runners.git(wtPath, ['rev-parse', '--verify', 'HEAD'])
      const freshStatus = runners.git(wtPath, ['status', '--porcelain', '--ignore-submodules'])
      const freshRef = runners.git(repoPath, ['for-each-ref', '--contains', head])
      if (freshUsage.inUse) reasons.push(freshUsage.probeError ? 'process_probe_failed_on_recheck' : 'in_use_by_live_process_on_recheck')
      else if (freshHead.status !== 0 || freshHead.stdout.trim() !== head) reasons.push('head_changed_on_recheck')
      else if (freshRef.status !== 0 || !freshRef.stdout.trim()) reasons.push('head_unreachable_on_recheck')
      else if (freshStatus.status !== 0 || freshStatus.stdout.trim().length > 0) reasons.push('dirty_on_recheck')
    }

    if (reasons.length === 0) {
      // Non-force git worktree remove only
      const removeRes = runners.git(repoPath, ['worktree', 'remove', wtPath])
      if (removeRes.status === 0) {
        retiredPaths.push(wtPath)
        continue
      }
      reasons.push('git_worktree_remove_failed')
    }

    if (explicitHold) {
      retainedPaths.push({ path: wtPath, reasons, retention: explicitHold })
      continue
    }
    const owner = input.actorAgentId || (typeof input.task.metadata?.assignedAgentId === 'string' ? input.task.metadata.assignedAgentId : 'system')
    const expiresAt = new Date(nowMs + DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString()
    const retention: WorktreeRetentionRecord = {
      owner,
      reason: reasons.join('; '),
      expiresAt,
      recordedAt: new Date(nowMs).toISOString(),
      expired: false
    }
    retainedPaths.push({ path: wtPath, reasons, retention })
  }

  if (retiredPaths.length > 0 && retainedPaths.length === 0) {
    await deps.patchTaskMetadataAsync(input.task.id, {
      worktreeRetirement: {
        state: 'retired',
        retiredPaths,
        retiredAt: new Date(nowMs).toISOString(),
        reason: `task_closed_${input.nextStatus}`
      }
    })
    return { action: 'retired', retiredPaths, retainedPaths: [] }
  }

  if (retainedPaths.length > 0 && explicitHold) {
    return { action: 'retained', retiredPaths, retainedPaths }
  }

  if (retainedPaths.length > 0) {
    const first = retainedPaths[0].retention
    // A hold recorded on the closing task since any earlier read wins over the default record; the
    // check and the write are one atomic step in the writer (finding 062f256b).
    const written = await deps.patchTaskMetadataAsync(input.task.id, {
      worktreeRetention: {
        owner: first.owner,
        reason: first.reason,
        expiresAt: first.expiresAt,
        recordedAt: first.recordedAt,
        autoRecorded: true
      }
    }, (current) => {
      const held = extractRetentionRecord(current, nowMs)
      return !held || held.expired
    })
    if (written === false && deps.getTaskByIdAsync) {
      const held = extractRetentionRecord((await deps.getTaskByIdAsync(input.task.id))?.metadata, nowMs)
      if (held && !held.expired) {
        return {
          action: 'retained',
          retiredPaths,
          retainedPaths: retainedPaths.map(({ path, reasons }) => ({
            path,
            reasons: [...reasons, `explicit_retention_until_at_writeback:${held.expiresAt}`],
            retention: held
          }))
        }
      }
    }
    return { action: 'retained', retiredPaths, retainedPaths }
  }

  return { action: 'none', retiredPaths: [], retainedPaths: [] }
}
