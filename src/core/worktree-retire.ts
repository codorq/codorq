import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { isAgentOwnedTaskWorktree, resolveWorkspaceWorkRoots, type WorkspaceWorkRoots } from './workspace-work-roots.js'

// Safe retirement of a task worktree before the lead closes tested work (task f83b1e7b). Every
// precondition is checked first and a refusal changes nothing; the removal itself is a non-force
// `git worktree remove`, and branches are always retained.

export interface WorktreeRetireRunners {
  git(cwd: string, args: string[]): { status: number; stdout: string }
  processCwds(): string[]
}

export const defaultWorktreeRetireRunners: WorktreeRetireRunners = {
  git(cwd, args) {
    try {
      return { status: 0, stdout: execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 }) }
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : -1
      return { status, stdout: '' }
    }
  },
  processCwds() {
    // Any lsof failure fails closed: exit 1 with partial output means some processes could not be
    // inspected, and one of them may be running inside the worktree (finding 7665fe49).
    try {
      const output = execFileSync('lsof', ['-nP', '-a', '-d', 'cwd', '-Fn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 })
      return output.split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1))
    } catch {
      throw new Error('cannot inspect every process working directory (lsof failed or was incomplete)')
    }
  }
}

export interface WorktreeRetireInput {
  worktreePath: string
  // Legacy per-agent layout `<baseDir>/<workspaceId>/<agentId>[-suffix]`; omitted when only the
  // workspace's own worktree root may hold the tree.
  baseDir?: string
  // `<worktreesDir>/<agentId>/<taskId>` inside the workspace container or project.
  workRoots?: WorkspaceWorkRoots
  // Trusted workspace primary repository and durable task path, never caller-selected evidence.repo.
  workspaceRepositoryPath: string
  // The workspace's explicitly registered repository paths. One of them is used instead of the
  // primary only when it shares the worktree's actual common Git directory; relative paths and
  // work roots stay based on the primary.
  registeredRepositoryPaths?: string[]
  recordedWorktreePath: string
  // The tree the task's implementation evidence recorded with its candidate (evidence.worktree),
  // relative to the workspace repository or absolute. Admits a historical nested layout whose
  // directory does not name the task, only when it is exactly this tree (task 84904fcf).
  evidenceWorktreePath?: string
  workspaceId: string
  agentId: string
  // Admits the nested `<agentId>/<taskId>/source` layout for this task only.
  taskId?: string
  taskStatus: string
  // The task's QA-accepted candidate: the tree must sit on exactly this commit and branch.
  candidateCommit: string
  candidateBranch: string
}

export interface WorktreeRetirePlan {
  worktreePath: string
  repoDir: string
  head: string
  commonGitDir: string
  worktreeGitDir: string
  retainedRefs: string[]
}

/** Returns the refusal reasons, or a plan when the worktree is safe to remove. */
export function planWorktreeRetire(
  input: WorktreeRetireInput,
  runners: WorktreeRetireRunners = defaultWorktreeRetireRunners
): { ok: true; plan: WorktreeRetirePlan } | { ok: false; problems: string[] } {
  const problems: string[] = []
  if (input.taskStatus !== 'tested') problems.push(`task is ${input.taskStatus}, not tested: cleanup only follows a QA-passed candidate with no open review or QA`)

  let stat
  try {
    stat = lstatSync(input.worktreePath)
  } catch {
    return { ok: false, problems: [...problems, `worktree path does not exist: ${input.worktreePath}`] }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) problems.push('worktree path must be a real directory, not a symlink')
  const real = realpathSync(input.worktreePath)
  const legacyParent = input.baseDir && existsSync(join(input.baseDir, input.workspaceId))
    ? realpathSync(join(input.baseDir, input.workspaceId))
    : undefined
  const name = basename(real)
  const realOrUndefined = (path: string | undefined) => {
    if (!path) return undefined
    try { return realpathSync(isAbsolute(path) ? path : join(input.workspaceRepositoryPath, path)) } catch { return undefined }
  }
  const recordedByTask = realOrUndefined(input.evidenceWorktreePath) === real && realOrUndefined(input.recordedWorktreePath) === real
  const ownedLegacy = legacyParent !== undefined && dirname(real) === legacyParent &&
    (name === input.agentId || name.startsWith(`${input.agentId}-`))
  const ownedInWorkspace = input.workRoots !== undefined && isAgentOwnedTaskWorktree(input.workRoots, input.agentId, real, input.taskId, recordedByTask)
  if (!ownedLegacy && !ownedInWorkspace) {
    const owners = [legacyParent, input.workRoots && join(input.workRoots.worktreesDir, input.agentId)].filter(Boolean).join(' or ')
    problems.push(`worktree is not owned by ${input.agentId} under ${owners || 'any permitted worktree root'}`)
  }

  const gitDir = runners.git(real, ['rev-parse', '--absolute-git-dir'])
  const commonDir = runners.git(real, ['rev-parse', '--git-common-dir'])
  if (gitDir.status !== 0 || commonDir.status !== 0) {
    problems.push('path is not a git worktree')
    return { ok: false, problems }
  }
  const common = commonDir.stdout.trim()
  const commonAbs = common.startsWith(sep) ? common : join(real, common)
  if (realpathSync(gitDir.stdout.trim()) === realpathSync(commonAbs)) {
    problems.push('path is the main checkout, not a linked task worktree')
  }

  const resolveRepository = (path: string): { repo: string; commonGitDir: string } => {
    const repo = realpathSync(path)
    const repoCommon = runners.git(repo, ['rev-parse', '--git-common-dir'])
    if (repoCommon.status !== 0 || !repoCommon.stdout.trim()) throw new Error('workspace repository cannot be resolved')
    const repoCommonPath = repoCommon.stdout.trim()
    return { repo, commonGitDir: realpathSync(repoCommonPath.startsWith(sep) ? repoCommonPath : join(repo, repoCommonPath)) }
  }
  let trustedRepo: string
  let commonGitDir: string
  try {
    const primary = resolveRepository(input.workspaceRepositoryPath)
    const worktreeCommon = realpathSync(commonAbs)
    // A registered secondary repository is trusted only when its own common Git directory is the
    // worktree's; an unresolvable or non-matching registration is skipped, never trusted.
    const secondary = primary.commonGitDir === worktreeCommon ? undefined : (input.registeredRepositoryPaths || []).map((path) => {
      if (!isAbsolute(path)) return undefined
      try { return resolveRepository(path) } catch { return undefined }
    }).find((candidate) => candidate?.commonGitDir === worktreeCommon)
    const selected = secondary || primary
    trustedRepo = selected.repo
    commonGitDir = selected.commonGitDir
    if (real === primary.repo || real === trustedRepo) problems.push('path is the shared workspace checkout, not a task worktree')
    if (realOrUndefined(input.recordedWorktreePath) !== real) problems.push('path does not match the durable task worktree path')
    if (worktreeCommon !== commonGitDir) problems.push('worktree belongs to a foreign repository, not the trusted workspace common Git directory')
    const top = runners.git(real, ['rev-parse', '--show-toplevel'])
    if (top.status !== 0 || realpathSync(top.stdout.trim()) !== real) problems.push('path is not the actual worktree root')
    const registered = runners.git(trustedRepo, ['worktree', 'list', '--porcelain'])
    if (registered.status !== 0 || !registered.stdout.split('\n').some((line) => line === `worktree ${real}`)) {
      problems.push('worktree path is not registered in the trusted workspace repository')
    }
  } catch {
    return { ok: false, problems: [...problems, 'cannot verify trusted workspace repository and durable task worktree identity'] }
  }

  const status = runners.git(real, ['status', '--porcelain'])
  if (status.status !== 0) problems.push('cannot read worktree status')
  else if (status.stdout.trim()) problems.push('worktree has uncommitted or untracked changes')

  const head = runners.git(real, ['rev-parse', 'HEAD']).stdout.trim()
  const refs = runners.git(real, ['for-each-ref', '--contains', head || 'HEAD', '--format=%(refname)', 'refs/heads'])
  const retainedRefs = refs.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  if (!head) problems.push('cannot resolve worktree HEAD')
  else if (retainedRefs.length === 0) problems.push(`HEAD ${head} is not contained in any retained branch`)
  const candidate = runners.git(real, ['rev-parse', '--verify', '--quiet', `${input.candidateCommit}^{commit}`]).stdout.trim()
  if (!head || !candidate || head !== candidate) problems.push(`worktree HEAD ${head || 'unknown'} is not the task's accepted candidate ${input.candidateCommit}`)
  // Branch identity is meaningful only after checking the trusted repository and recorded task path.
  // Another task's tree at the same commit must still be refused (finding 7665fe49).
  const checkedOut = runners.git(real, ['symbolic-ref', '--quiet', 'HEAD']).stdout.trim()
  if (checkedOut !== `refs/heads/${input.candidateBranch}`) {
    problems.push(`worktree has ${checkedOut || 'a detached HEAD'} checked out, not the task's branch refs/heads/${input.candidateBranch}`)
  }
  const branchTip = runners.git(real, ['rev-parse', '--verify', '--quiet', `refs/heads/${input.candidateBranch}`]).stdout.trim()
  if (!branchTip || branchTip !== head) problems.push(`branch ${input.candidateBranch} does not point at the worktree HEAD, so it would not retain the candidate`)

  let cwds: string[]
  try {
    cwds = runners.processCwds()
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error))
    cwds = []
  }
  const busy = cwds.filter((cwd) => cwd === real || cwd.startsWith(`${real}${sep}`))
  if (busy.length > 0) problems.push(`a process is still running inside the worktree (${busy.length})`)

  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, plan: { worktreePath: real, repoDir: trustedRepo, head, commonGitDir, worktreeGitDir: realpathSync(gitDir.stdout.trim()), retainedRefs } }
}

/** Non-force removal; git itself refuses again if anything changed since the plan. */
export function removeRetiredWorktree(
  plan: WorktreeRetirePlan,
  runners: WorktreeRetireRunners = defaultWorktreeRetireRunners
): void {
  const result = runners.git(plan.repoDir, ['worktree', 'remove', plan.worktreePath])
  if (result.status !== 0) throw new Error(`git worktree remove refused ${plan.worktreePath}`)
}

type TaskLike = { id: string; status: string; metadata?: Record<string, unknown> }

export interface RetireTaskWorktreeDeps {
  getWorkspaceByIdAsync(id: string): Promise<{ primaryPath?: string | null; paths?: string[] | null; metadata?: Record<string, unknown> | null } | null>
  getTaskByIdAsync(id: string): Promise<TaskLike | null>
  getAgentInstanceByIdAsync(id: string): Promise<{ id: string; workspaceId: string; status: string } | null>
  getTaskGraphAsync(listId: string): Promise<{ tasks: TaskLike[] }>
  updateTaskAsync(input: unknown): Promise<unknown>
}

function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Retires the worktree of a tested task for its integration owner (finding 7665fe49). Every
 * authorization and safety check runs before anything is removed: the actor must own the task that
 * holds the integration lane, the tree must have the task's accepted branch checked out at the
 * accepted candidate, and no other open task may still use that branch. A 'retiring' receipt is
 * persisted through the runtime's own authorization first; the task, lane, ownership and the tree
 * are re-read immediately before removal, and the outcome is recorded either way.
 */
export async function retireTaskWorktree(
  deps: RetireTaskWorktreeDeps,
  input: { workspaceId: string; taskId: string; agentId: string; worktreePath: string; baseDir?: string; legacyBaseDir?: string; namespace: string; dryRun?: boolean },
  runners: WorktreeRetireRunners = defaultWorktreeRetireRunners
): Promise<{ ok: true; dryRun?: boolean; plan: WorktreeRetirePlan; cleanup?: Record<string, unknown> } | { ok: false; problems: string[] }> {
  const authorize = async (): Promise<{ problems: string[]; plan?: ReturnType<typeof planWorktreeRetire> }> => {
    const task = await deps.getTaskByIdAsync(input.taskId)
    if (!task || task.metadata?.workspaceId !== input.workspaceId) return { problems: [`task ${input.taskId} not found in workspace ${input.workspaceId}`] }
    const metadata = task.metadata || {}
    const problems: string[] = []
    if (!readString(readRecord(metadata.integrationLane).claimedAt) || readString(metadata.assignedAgentId) !== input.agentId) {
      problems.push(`${input.agentId} is not the integration owner of a task holding the integration lane; only that owner retires its worktree`)
    }
    const agent = await deps.getAgentInstanceByIdAsync(input.agentId)
    if (!agent || agent.workspaceId !== input.workspaceId || agent.status !== 'active') problems.push(`${input.agentId} is not an active agent of workspace ${input.workspaceId}`)
    const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
    const workspaceRepositoryPath = readString(workspace?.primaryPath)
    const recordedWorktreePath = readString(metadata.worktreePath)
    const evidence = readRecord(metadata.evidence)
    const evidenceWorktreePath = readString(evidence.worktree) || readString(evidence.worktreePath)
    if (!workspaceRepositoryPath) problems.push('workspace has no trusted primary repository path')
    if (!recordedWorktreePath) problems.push('task has no durable worktree path; record its exact path before retirement')
    const accepted = readRecord(metadata.acceptedCandidate)
    const candidateCommit = readString(accepted.commit)
    const candidateBranch = readString(accepted.branch)
    if (!candidateCommit || !candidateBranch) problems.push('the task has no QA-accepted candidate commit and branch')
    const graph = await deps.getTaskGraphAsync(`${input.namespace}::workspace-${input.workspaceId}`)
    const sharing = graph.tasks.filter((other) => other.id !== task.id &&
      other.status !== 'done' && other.status !== 'cancelled' &&
      candidateBranch !== undefined && readString(readRecord(other.metadata?.evidence).branch) === candidateBranch)
    if (sharing.length > 0) problems.push(`open task(s) still use branch ${candidateBranch}: ${sharing.map((other) => other.id).join(', ')}`)
    if (problems.length > 0 || !candidateCommit || !candidateBranch || !workspaceRepositoryPath || !recordedWorktreePath) return { problems }
    // An explicit base directory is the whole answer; otherwise the workspace's own root and the
    // legacy default both stay valid so existing external worktrees can still be retired.
    let workRoots: WorkspaceWorkRoots | undefined
    if (!input.baseDir && workspace) {
      try { workRoots = resolveWorkspaceWorkRoots({ ...workspace, id: input.workspaceId }) } catch { workRoots = undefined }
    }
    const plan = planWorktreeRetire({
      worktreePath: input.worktreePath, baseDir: input.baseDir || input.legacyBaseDir, workRoots, workspaceId: input.workspaceId, agentId: input.agentId, taskId: input.taskId,
      taskStatus: task.status, candidateCommit, candidateBranch, workspaceRepositoryPath, recordedWorktreePath, evidenceWorktreePath,
      registeredRepositoryPaths: (workspace?.paths || []).filter((path): path is string => typeof path === 'string' && path.trim() !== '')
    }, runners)
    return { problems: plan.ok ? [] : plan.problems, plan }
  }

  const first = await authorize()
  if (!first.plan?.ok) return { ok: false, problems: first.problems }
  const planned = first.plan.plan
  if (input.dryRun) return { ok: true, dryRun: true, plan: planned }

  // Nested metadata is replaced wholesale, so the existing receipt is carried over explicitly.
  const writeCleanup = async (cleanup: Record<string, unknown>) => {
    const current = await deps.getTaskByIdAsync(input.taskId)
    const receipt = readRecord(current?.metadata?.deliveryReceipt)
    await deps.updateTaskAsync({ id: input.taskId, actorAgentId: input.agentId, metadata: { deliveryReceipt: { ...receipt, cleanup } } })
  }
  const base = { worktreePath: planned.worktreePath, commonGitDir: planned.commonGitDir, worktreeGitDir: planned.worktreeGitDir, retainedRef: planned.retainedRefs[0], head: planned.head }
  await writeCleanup({ ...base, state: 'retiring', observedAt: new Date().toISOString() })
  const recheck = await authorize()
  if (recheck.plan?.ok && (recheck.plan.plan.worktreePath !== planned.worktreePath ||
      recheck.plan.plan.commonGitDir !== planned.commonGitDir || recheck.plan.plan.worktreeGitDir !== planned.worktreeGitDir || recheck.plan.plan.head !== planned.head)) {
    recheck.problems.push('task worktree identity changed after the retiring receipt')
    recheck.plan = undefined
  }
  if (!recheck.plan?.ok) {
    await writeCleanup({ ...base, state: 'retire_refused', problems: recheck.problems, observedAt: new Date().toISOString() })
    return { ok: false, problems: recheck.problems }
  }
  try {
    removeRetiredWorktree(recheck.plan.plan, runners)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await writeCleanup({ ...base, state: 'retire_failed', error: message, observedAt: new Date().toISOString() })
    return { ok: false, problems: [message] }
  }
  const cleanup = { ...base, state: 'retired', observedAt: new Date().toISOString() }
  await writeCleanup(cleanup)
  return { ok: true, plan: recheck.plan.plan, cleanup }
}
