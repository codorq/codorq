import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { StorageAdapter } from '../db/adapter.js'
import type { AgentInstanceRecord } from './agents-service.js'
import { defaultGitRunner, isGitCandidateMetadata, record, sameCommit, type GitRunner } from './delivery-receipt.js'
import { readStringValue } from './metadata-utils.js'
import { namespaceFromMetadata } from './task-metadata-merge.js'
import type { TaskRecord } from './task-record-types.js'
import { isOwnedSourceWorktreePath, resolveEvidenceDirectoryState, retainedSourceOwner } from './retained-source.js'
import { resolveWorkspaceWorkRoots } from './workspace-work-roots.js'

export interface SourceWorktreeRecoveryWorkspace {
  id: string
  leadAgentId?: string | null
  leadState?: string | null
  primaryPath?: string | null
  metadata?: Record<string, unknown> | null
}

export interface SourceWorktreeRecoveryQaResult {
  id: string
  taskId: string
  workspaceId: string
  outcome: string
  candidateCommit?: string | null
}

export interface SourceWorktreeRecoveryFs {
  realpathSync(path: string): string
  isDirectoryNoSymlink(path: string): boolean
}

export const defaultSourceWorktreeRecoveryFs: SourceWorktreeRecoveryFs = {
  realpathSync: (path) => realpathSync(path),
  isDirectoryNoSymlink: (path) => {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  }
}

export interface SourceWorktreeRecoveryDeps {
  adapter: StorageAdapter
  namespace: string
  verifiedActorAgentId?: string
  legacyBaseDir?: string
  git?: GitRunner
  fs?: SourceWorktreeRecoveryFs
  now?: () => string
  getTaskByIdAsync(id: string): Promise<TaskRecord | null>
  getAgentInstanceByIdAsync(id: string): Promise<AgentInstanceRecord | null>
  getWorkspaceByIdAsync(id: string): Promise<SourceWorktreeRecoveryWorkspace | null>
  getQaResultByIdAsync(id: string): Promise<SourceWorktreeRecoveryQaResult | null>
  insertTaskEvent(listId: string, taskId: string, eventType: string, actorAgent?: string, payload?: Record<string, unknown>, actorAgentId?: string): void
  insertTaskEventAsync(listId: string, taskId: string, eventType: string, actorAgent?: string, payload?: Record<string, unknown>, actorAgentId?: string, client?: any): Promise<void>
  invalidateCaches(workspaceId?: string): void
  publishTaskUpdated(workspaceId: string, payload: Record<string, unknown>): void
}

export interface SourceWorktreeRecoveryInput {
  taskId: string
  workspaceId: string
  expectedVersion: string
  reason: string
  /** Optional confirmation of the verified transport occupant; never grants authority. */
  actorAgentId?: string
  /** Explicit opt-in by the current lead to rebind a stale legacy worktreePath to a verified standalone clone. */
  allowStandaloneClone?: boolean
}

function validatePresentSourceWorktree(input: {
  taskId: string
  sourcePath: string
  sourceOwner: string
  sourceCommit: string
  sourceBranch: string
  evidenceTree?: string
  allowStandaloneRebind?: boolean
  workspace: SourceWorktreeRecoveryWorkspace
  legacyBaseDir?: string
  git: GitRunner
  fs: SourceWorktreeRecoveryFs
}): { realSourcePath: string; standaloneClone: boolean; observedTree: string } {
  const { workspace, sourcePath, sourceOwner, sourceCommit, sourceBranch, taskId, git, fs } = input
  if (!workspace.primaryPath) {
    throw new Error(`Task ${taskId}: workspace ${workspace.id} has no primaryPath to verify common Git registration.`)
  }
  if (!isAbsolute(sourcePath)) {
    throw new Error(`Task ${taskId}: original evidence.worktreePath must be an absolute path.`)
  }
  let realSourcePath: string
  let realPrimaryPath: string
  try {
    if (!fs.isDirectoryNoSymlink(sourcePath)) {
      throw new Error('not_real_directory')
    }
    realSourcePath = fs.realpathSync(sourcePath)
    realPrimaryPath = fs.realpathSync(workspace.primaryPath)
  } catch {
    throw new Error(`Task ${taskId}: original source worktree ${sourcePath} is missing or not a real directory.`)
  }
  if (realSourcePath === realPrimaryPath) {
    throw new Error(`Task ${taskId}: original source worktree cannot be the shared workspace checkout.`)
  }
  if (!isOwnedSourceWorktreePath(workspace, sourceOwner, realSourcePath, taskId, input.legacyBaseDir, fs.realpathSync)) {
    throw new Error(`Task ${taskId}: source worktree ${realSourcePath} is outside permitted layouts for owner ${sourceOwner}.`)
  }

  const probe = (repo: string, args: string[], label: string): string => {
    const res = git(repo, args)
    if (res.status !== 0 || !res.stdout.trim()) {
      throw new Error(`Task ${taskId}: git ${label} failed for ${repo}.`)
    }
    return res.stdout.trim()
  }

  let topLevelReal: string
  let gitDirReal: string
  let worktreeCommonDir: string
  let workspaceCommonDir: string
  try {
    topLevelReal = fs.realpathSync(probe(realSourcePath, ['rev-parse', '--show-toplevel'], '--show-toplevel'))
    gitDirReal = fs.realpathSync(probe(realSourcePath, ['rev-parse', '--absolute-git-dir'], '--absolute-git-dir'))
    worktreeCommonDir = fs.realpathSync(probe(realSourcePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], '--git-common-dir'))
    workspaceCommonDir = fs.realpathSync(probe(realPrimaryPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], '--git-common-dir'))
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(`Task ${taskId}:`)) throw err
    throw new Error(`Task ${taskId}: cannot resolve Git registration for ${realSourcePath}.`)
  }
  if (topLevelReal !== realSourcePath) {
    throw new Error(`Task ${taskId}: ${realSourcePath} is not the actual Git repository root (${topLevelReal}).`)
  }
  let standaloneClone = false
  if (worktreeCommonDir !== workspaceCommonDir) {
    if (!input.allowStandaloneRebind) {
      throw new Error(`Task ${taskId}: worktree common Git dir ${worktreeCommonDir} does not match workspace common Git dir ${workspaceCommonDir}.`)
    }
    let expectedStandaloneGitDir: string
    try {
      expectedStandaloneGitDir = fs.realpathSync(join(realSourcePath, '.git'))
    } catch {
      throw new Error(`Task ${taskId}: worktree common Git dir ${worktreeCommonDir} does not match workspace common Git dir ${workspaceCommonDir}.`)
    }
    if (gitDirReal !== expectedStandaloneGitDir || worktreeCommonDir !== expectedStandaloneGitDir) {
      throw new Error(`Task ${taskId}: worktree common Git dir ${worktreeCommonDir} does not match workspace common Git dir ${workspaceCommonDir}.`)
    }
    const sourceRoots = probe(realSourcePath, ['rev-list', '--max-parents=0', 'HEAD'], 'rev-list roots').split(/\s+/).filter(Boolean)
    const sharesWorkspaceHistory = sourceRoots.some(rootCommit => {
      const res = git(realPrimaryPath, ['cat-file', '-t', `${rootCommit}^{commit}`])
      return res.status === 0 && res.stdout.trim() === 'commit'
    })
    if (!sharesWorkspaceHistory) {
      throw new Error(`Task ${taskId}: standalone clone ${realSourcePath} does not share repository root identity with workspace ${workspace.id}.`)
    }
    standaloneClone = true
  }

  const headCommit = probe(realSourcePath, ['rev-parse', '--verify', 'HEAD'], 'rev-parse HEAD')
  const headBranchRef = probe(realSourcePath, ['symbolic-ref', '--quiet', 'HEAD'], 'symbolic-ref HEAD')
  const branchTip = probe(realSourcePath, ['rev-parse', '--verify', `refs/heads/${sourceBranch}`], `rev-parse refs/heads/${sourceBranch}`)
  if (!sameCommit(headCommit, sourceCommit) || headBranchRef !== `refs/heads/${sourceBranch}` || !sameCommit(branchTip, sourceCommit)) {
    throw new Error(`Task ${taskId}: worktree HEAD/branch (${headCommit} @ ${headBranchRef}) does not match accepted source (${sourceCommit} @ refs/heads/${sourceBranch}).`)
  }
  const commitTree = probe(realSourcePath, ['rev-parse', '--verify', `${sourceCommit}^{tree}`], 'rev-parse sourceCommit^{tree}')
  const headTree = probe(realSourcePath, ['rev-parse', '--verify', 'HEAD^{tree}'], 'rev-parse HEAD^{tree}')
  if (commitTree !== headTree || (input.evidenceTree && !sameCommit(input.evidenceTree, headTree))) {
    throw new Error(`Task ${taskId}: worktree tree (${headTree}) does not match accepted source tree (${input.evidenceTree ?? commitTree}).`)
  }

  return { realSourcePath, standaloneClone, observedTree: headTree }
}

function resolvedPath(value: string, primaryPath: string | null | undefined, fs: SourceWorktreeRecoveryFs): string {
  const absolute = isAbsolute(value) || !primaryPath ? value : join(primaryPath, value)
  try { return fs.realpathSync(absolute) } catch { return absolute }
}

/** True when the previous binding still checks out the accepted commit on the accepted branch. */
function previousBindingHoldsAcceptedSource(previousPath: string, primaryPath: string | null | undefined,
  sourceCommit: string, sourceBranch: string, git: GitRunner, fs: SourceWorktreeRecoveryFs): boolean {
  const path = resolvedPath(previousPath, primaryPath, fs)
  try {
    if (!fs.isDirectoryNoSymlink(path)) return false
  } catch {
    return false
  }
  const read = (args: string[]) => {
    const res = git(path, args)
    return res.status === 0 ? res.stdout.trim() : ''
  }
  const head = read(['rev-parse', '--verify', 'HEAD'])
  return Boolean(head) && sameCommit(head, sourceCommit) && read(['symbolic-ref', '--quiet', 'HEAD']) === `refs/heads/${sourceBranch}`
}

/**
 * Recovers a genuinely missing top-level `metadata.worktreePath` on a `tested` Git task from
 * server-loaded accepted QA/evidence/owner facts and verified present Git worktree state.
 * When a recorded binding exists but the QA-accepted candidate was committed in another owner's
 * worktree (rework after a finding), the same checks rebind it, keeping the previous path.
 */
export async function recoverMissingSourceWorktreeAsync(
  deps: SourceWorktreeRecoveryDeps,
  input: SourceWorktreeRecoveryInput
) {
  const reason = input.reason.trim()
  if (!reason || reason.length > 1000) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_REASON_REQUIRED')
  }
  const verifiedId = deps.verifiedActorAgentId
  if (!verifiedId) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_UNBOUND_ACTOR')
  }
  if (input.actorAgentId && input.actorAgentId !== verifiedId) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_ACTOR_MISMATCH')
  }

  const [actor, workspace, task] = await Promise.all([
    deps.getAgentInstanceByIdAsync(verifiedId),
    deps.getWorkspaceByIdAsync(input.workspaceId),
    deps.getTaskByIdAsync(input.taskId)
  ])

  if (!workspace || workspace.id !== input.workspaceId) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_WORKSPACE_NOT_FOUND')
  }
  if (!actor || actor.workspaceId !== workspace.id || actor.status !== 'active' ||
      !actor.roles.includes('lead') || workspace.leadAgentId !== actor.id ||
      workspace.leadState === 'stale_locked') {
    throw new Error('SOURCE_WORKTREE_RECOVERY_CURRENT_LEAD_REQUIRED')
  }
  if (!task) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_TASK_NOT_FOUND')
  }
  if (task.updatedAt !== input.expectedVersion) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_VERSION_CONFLICT')
  }
  if (task.status !== 'tested' ||
      task.metadata?.workspaceId !== input.workspaceId ||
      task.listId !== `${deps.namespace}::workspace-${input.workspaceId}` ||
      namespaceFromMetadata(task.metadata, deps.namespace) !== deps.namespace) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_STATE_CONFLICT')
  }
  if (!isGitCandidateMetadata(task.metadata)) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_GIT_TASK_REQUIRED')
  }
  const fs = deps.fs ?? defaultSourceWorktreeRecoveryFs
  const previousWorktreePath = readStringValue(task.metadata?.worktreePath)
  const declaredEvidencePath = readStringValue(record(task.metadata?.evidence)?.worktreePath) ||
    readStringValue(record(task.metadata?.evidence)?.worktree)
  if (previousWorktreePath && (!declaredEvidencePath ||
      resolvedPath(previousWorktreePath, workspace.primaryPath, fs) === resolvedPath(declaredEvidencePath, workspace.primaryPath, fs))) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_ALREADY_BOUND')
  }
  if (record(task.metadata?.sourceWorktreeRecovery)) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_ALREADY_RECORDED')
  }

  const accepted = record(task.metadata?.acceptedCandidate)
  const evidence = record(task.metadata?.evidence)
  const sourceCommit = readStringValue(accepted?.commit)
  const sourceBranch = readStringValue(accepted?.branch)
  const qaResultId = readStringValue(accepted?.qaResultId)
  if (!sourceCommit || !sourceBranch || !qaResultId) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_ACCEPTED_CANDIDATE_REQUIRED')
  }
  const evidenceCommit = readStringValue(evidence?.commit)
  const evidenceBranch = readStringValue(evidence?.branch)
  if (!evidenceCommit || !evidenceBranch || !sameCommit(evidenceCommit, sourceCommit) || evidenceBranch !== sourceBranch) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_EVIDENCE_MISMATCH')
  }

  const qaResult = await deps.getQaResultByIdAsync(qaResultId)
  if (!qaResult || qaResult.taskId !== task.id || qaResult.workspaceId !== workspace.id ||
      qaResult.outcome !== 'pass' || !qaResult.candidateCommit || !sameCommit(qaResult.candidateCommit, sourceCommit)) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_QA_PASS_REQUIRED')
  }

  const evidenceState = resolveEvidenceDirectoryState(evidence, workspace.primaryPath, fs)
  if (evidenceState.status === 'none') {
    throw new Error('SOURCE_WORKTREE_RECOVERY_EVIDENCE_PATH_REQUIRED')
  }
  if (evidenceState.status === 'conflict') {
    throw new Error(`Task ${task.id}: ${evidenceState.reason}.`)
  }
  const rawEvidencePath = evidenceState.rawPath

  const sourceOwner = retainedSourceOwner(task.metadata, {
    taskId: task.id,
    workspace,
    legacyBaseDir: deps.legacyBaseDir,
    fs
  })
  if (!sourceOwner) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_OWNER_REQUIRED')
  }

  const git = deps.git ?? defaultGitRunner
  const assertPreviousBindingMoved = (primaryPath: string | null | undefined) => {
    if (previousWorktreePath && previousBindingHoldsAcceptedSource(previousWorktreePath, primaryPath, sourceCommit, sourceBranch, git, fs)) {
      throw new Error('SOURCE_WORKTREE_RECOVERY_SOURCE_NOT_MOVED')
    }
  }
  assertPreviousBindingMoved(workspace.primaryPath)
  const rebind = Boolean(previousWorktreePath)
  const allowStandaloneRebind = rebind && input.allowStandaloneClone === true
  const evidenceTree = readStringValue(evidence?.tree)
  const { realSourcePath, standaloneClone, observedTree } = validatePresentSourceWorktree({
    taskId: task.id,
    sourcePath: rawEvidencePath,
    sourceOwner,
    sourceCommit,
    sourceBranch,
    evidenceTree,
    allowStandaloneRebind,
    workspace,
    legacyBaseDir: deps.legacyBaseDir,
    git,
    fs
  })

  const now = (deps.now ?? (() => new Date().toISOString()))()
  const eventType = rebind ? 'source_worktree_rebound' : 'source_worktree_recovered'
  const recoveryRecord = {
    state: rebind ? 'rebound' : 'recovered',
    originalWorktreePath: previousWorktreePath ?? null,
    originalWorktreePathAbsent: !rebind,
    recoveredWorktreePath: rawEvidencePath,
    realWorktreePath: realSourcePath,
    recoveredBy: actor.id,
    recoveredAt: now,
    expectedVersion: input.expectedVersion,
    reason,
    sourceCommit,
    sourceBranch,
    observedTree,
    standaloneClone,
    qaResultId,
    sourceOwnerAgentId: sourceOwner
  }
  const nextMetadata: Record<string, unknown> = {
    ...(task.metadata || {}),
    worktreePath: rawEvidencePath,
    sourceWorktreeRecovery: recoveryRecord
  }
  const auditPayload = {
    sourceWorktreeRecovery: {
      state: recoveryRecord.state,
      originalWorktreePath: previousWorktreePath ?? null,
      originalWorktreePathAbsent: !rebind,
      recoveredWorktreePath: rawEvidencePath,
      realWorktreePath: realSourcePath,
      recoveredBy: actor.id,
      recoveredAt: now,
      expectedVersion: input.expectedVersion,
      reason,
      sourceCommit,
      sourceBranch,
      observedTree,
      standaloneClone,
      qaResultId,
      sourceOwnerAgentId: sourceOwner
    }
  }

function parseRolesJson(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function parseWorkspaceMetadataJson(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== 'string') throw new Error('SOURCE_WORKTREE_RECOVERY_WORKSPACE_METADATA_INVALID')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('SOURCE_WORKTREE_RECOVERY_WORKSPACE_METADATA_INVALID')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SOURCE_WORKTREE_RECOVERY_WORKSPACE_METADATA_INVALID')
  }
  return parsed as Record<string, unknown>
}

  const initialRoots = resolveWorkspaceWorkRoots(workspace)

  const revalidateCommitAuthorityAndSource = (
    wsRow: { id: string; primary_path?: string | null; lead_agent_id?: string | null; lead_state?: string | null; metadata_json?: unknown } | undefined,
    actorRow: { id: string; workspace_id?: string | null; role_json?: string | null; status?: string | null } | undefined
  ) => {
    if (!wsRow || wsRow.id !== input.workspaceId) {
      throw new Error('SOURCE_WORKTREE_RECOVERY_WORKSPACE_NOT_FOUND')
    }
    if (!actorRow || actorRow.workspace_id !== wsRow.id || actorRow.status !== 'active' ||
        !parseRolesJson(actorRow.role_json).includes('lead') || wsRow.lead_agent_id !== actor.id ||
        wsRow.lead_state === 'stale_locked') {
      throw new Error('SOURCE_WORKTREE_RECOVERY_CURRENT_LEAD_REQUIRED')
    }
    const lockedWorkspace: SourceWorktreeRecoveryWorkspace = {
      id: wsRow.id,
      primaryPath: wsRow.primary_path ?? null,
      leadAgentId: wsRow.lead_agent_id,
      leadState: wsRow.lead_state,
      metadata: parseWorkspaceMetadataJson(wsRow.metadata_json)
    }
    if (!lockedWorkspace.primaryPath || lockedWorkspace.primaryPath !== workspace.primaryPath) {
      throw new Error('SOURCE_WORKTREE_RECOVERY_WORKSPACE_DRIFT')
    }
    const lockedRoots = resolveWorkspaceWorkRoots(lockedWorkspace)
    if (
      lockedRoots.layout !== initialRoots.layout ||
      lockedRoots.root !== initialRoots.root ||
      lockedRoots.repoPath !== initialRoots.repoPath ||
      lockedRoots.worktreesDir !== initialRoots.worktreesDir ||
      lockedRoots.evidenceDir !== initialRoots.evidenceDir
    ) {
      throw new Error('SOURCE_WORKTREE_RECOVERY_WORKSPACE_DRIFT')
    }
    const commitEvidenceState = resolveEvidenceDirectoryState(evidence, lockedWorkspace.primaryPath, fs)
    if (commitEvidenceState.status === 'conflict') {
      throw new Error(`Task ${task.id}: ${commitEvidenceState.reason}.`)
    }
    const commitSourceOwner = retainedSourceOwner(task.metadata, {
      taskId: task.id,
      workspace: lockedWorkspace,
      legacyBaseDir: deps.legacyBaseDir,
      fs
    })
    if (!commitSourceOwner || commitSourceOwner !== sourceOwner) {
      throw new Error('SOURCE_WORKTREE_RECOVERY_OWNER_REQUIRED')
    }
    const { realSourcePath: commitRealSourcePath, standaloneClone: commitStandaloneClone, observedTree: commitObservedTree } = validatePresentSourceWorktree({
      taskId: task.id,
      sourcePath: rawEvidencePath,
      sourceOwner: commitSourceOwner,
      sourceCommit,
      sourceBranch,
      evidenceTree,
      allowStandaloneRebind,
      workspace: lockedWorkspace,
      legacyBaseDir: deps.legacyBaseDir,
      git,
      fs
    })
    if (commitRealSourcePath !== realSourcePath ||
        commitStandaloneClone !== standaloneClone ||
        commitObservedTree !== observedTree ||
        (commitEvidenceState.status === 'resolved' && commitEvidenceState.realPath !== commitRealSourcePath)) {
      throw new Error(`Task ${task.id}: source worktree realpath drifted before recovery commit.`)
    }
    assertPreviousBindingMoved(lockedWorkspace.primaryPath)
  }

  if (deps.adapter.engine === 'sqlite') {
    const db = deps.adapter.requireSqlite()
    db.transaction(() => {
      const wsRow = db.prepare('SELECT id, primary_path, lead_agent_id, lead_state, metadata_json FROM workspaces WHERE id = ?').get(input.workspaceId) as any
      const actorRow = db.prepare('SELECT id, workspace_id, role_json, status FROM agent_instances WHERE id = ?').get(actor.id) as any
      revalidateCommitAuthorityAndSource(wsRow, actorRow)
      const updated = db.prepare(
        // The whole stored metadata is compared, so a rebind is fenced to the exact previous binding.
        `UPDATE tasks SET metadata_json = ?, updated_at = ? WHERE id = ? AND updated_at = ? AND status = 'tested' ${rebind ? '' : "AND json_extract(metadata_json, '$.worktreePath') IS NULL "}AND json_extract(metadata_json, '$.sourceWorktreeRecovery') IS NULL AND json_extract(metadata_json, '$.workspaceId') = ? AND list_id = ? AND metadata_json = ?`
      ).run(JSON.stringify(nextMetadata), now, task.id, input.expectedVersion, input.workspaceId, task.listId, JSON.stringify(task.metadata))
      if (updated.changes !== 1) throw new Error('SOURCE_WORKTREE_RECOVERY_VERSION_CONFLICT')
      deps.insertTaskEvent(task.listId, task.id, eventType, actor.family, auditPayload, actor.id)
    }).immediate()
  } else {
    const client = await deps.adapter.requirePostgres().connect()
    let discard = false
    try {
      await client.query('BEGIN')
      const wsRes = await client.query(
        'SELECT id, primary_path, lead_agent_id, lead_state, metadata_json FROM workspaces WHERE id = $1 FOR SHARE',
        [input.workspaceId]
      )
      const actorRes = await client.query(
        'SELECT id, workspace_id, role_json, status FROM agent_instances WHERE id = $1 FOR SHARE',
        [actor.id]
      )
      // PostgreSQL compares the full timestamp; decoding it as a JS Date loses microseconds.
      const taskRes = await client.query<{ status: string; version_matches: boolean; list_id: string }>(
        'SELECT status, updated_at = $2::timestamptz AS version_matches, list_id FROM tasks WHERE id = $1 FOR UPDATE',
        [task.id, input.expectedVersion]
      )
      const lockedTask = taskRes.rows[0]
      if (!lockedTask || lockedTask.version_matches !== true ||
          lockedTask.status !== 'tested' || lockedTask.list_id !== task.listId) {
        throw new Error('SOURCE_WORKTREE_RECOVERY_VERSION_CONFLICT')
      }
      revalidateCommitAuthorityAndSource(wsRes.rows[0], actorRes.rows[0])
      const updated = await client.query(
        `UPDATE tasks SET metadata_json = $1, updated_at = $2
         WHERE id = $3 AND updated_at = $4 AND status = 'tested'
         ${rebind ? '' : "AND metadata_json::jsonb ->> 'worktreePath' IS NULL"}
         AND metadata_json::jsonb -> 'sourceWorktreeRecovery' IS NULL
         AND metadata_json::jsonb ->> 'workspaceId' = $5
         AND list_id = $6 AND metadata_json::jsonb = $7::jsonb`,
        [JSON.stringify(nextMetadata), now, task.id, input.expectedVersion, input.workspaceId, task.listId, JSON.stringify(task.metadata)]
      )
      if (updated.rowCount !== 1) throw new Error('SOURCE_WORKTREE_RECOVERY_VERSION_CONFLICT')
      await deps.insertTaskEventAsync(task.listId, task.id, eventType, actor.family, auditPayload, actor.id, client)
      await client.query('COMMIT')
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      client.release(discard)
    }
  }

  deps.invalidateCaches(input.workspaceId)
  deps.publishTaskUpdated(input.workspaceId, {
    taskId: task.id,
    title: task.title,
    status: task.status,
    changes: auditPayload,
    actorAgentId: actor.id
  })

  return {
    taskId: task.id,
    workspaceId: input.workspaceId,
    status: task.status,
    worktreePath: rawEvidencePath,
    sourceWorktreeRecovery: recoveryRecord
  }
}
