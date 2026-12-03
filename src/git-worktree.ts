import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const IMPLEMENTATION_ROLES = new Set(['dev', 'maintenance_dev', 'docs_dev', 'backend_dev', 'frontend_dev', 'reviewer', 'qa'])

export function hasImplementationRole(roles: readonly string[]): boolean {
  return roles.some((r) => IMPLEMENTATION_ROLES.has(r))
}

export function ensureAgentWorktree(params: {
  agentId: string
  workspaceId: string
  projectPath: string
} & ({ baseDir: string } | { worktreePath: string })): { path: string; created: boolean } | { path: null; error: string } {
  const { agentId, workspaceId, projectPath } = params
  const worktreePath = 'worktreePath' in params ? params.worktreePath : join(params.baseDir, workspaceId, agentId)

  if (existsSync(join(worktreePath, '.git'))) {
    return { path: worktreePath, created: false }
  }

  mkdirSync(dirname(worktreePath), { recursive: true })

  const listResult = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: projectPath,
    encoding: 'utf8',
    stdio: 'pipe'
  })

  if (listResult.error || listResult.status !== 0) {
    return { path: null, error: `git worktree list failed: ${listResult.stderr?.trim() || listResult.error?.message}` }
  }

  if (listResult.stdout.includes(`worktree ${worktreePath}`)) {
    return { path: worktreePath, created: false }
  }

  const addResult = spawnSync('git', ['worktree', 'add', '--detach', worktreePath], {
    cwd: projectPath,
    encoding: 'utf8',
    stdio: 'pipe'
  })

  if (addResult.error || addResult.status !== 0) {
    return { path: null, error: `git worktree add failed: ${addResult.stderr?.trim() || addResult.error?.message}` }
  }

  return { path: worktreePath, created: true }
}

function registeredWorktrees(repoPath: string): Array<{ path: string; branch?: string }> | null {
  const list = spawnSync('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', stdio: 'pipe' })
  if (list.error || list.status !== 0) return null
  return list.stdout.split('\n\n').map((block) => {
    const path = /^worktree (.+)$/m.exec(block)?.[1]
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]
    return { path: path && existsSync(path) ? realpathSync(path) : path || '', branch }
  }).filter((entry) => entry.path)
}

export function isWorktreeClean(worktreePath: string): boolean {
  const statusResult = spawnSync('git', ['-C', worktreePath, 'status', '--porcelain', '--ignore-submodules'], {
    encoding: 'utf8',
    stdio: 'pipe'
  })
  return !statusResult.error && statusResult.status === 0 && statusResult.stdout.trim().length === 0
}

function ensureRepoExcludeEntry(repoPath: string, entry: string): void {
  if (spawnSync('git', ['-C', repoPath, 'check-ignore', '-q', entry], { stdio: 'pipe' }).status === 0) return
  const common = spawnSync('git', ['-C', repoPath, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: 'pipe' })
  if (common.status !== 0) return
  const commonDir = common.stdout.trim()
  const excludePath = join(isAbsolute(commonDir) ? commonDir : join(repoPath, commonDir), 'info', 'exclude')
  mkdirSync(dirname(excludePath), { recursive: true })
  const current = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
  const lines = current.split('\n').map((l) => l.trim())
  if (lines.includes(entry)) return
  appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`)
}

function tryReuseCleanWorktree(params: {
  repoPath: string
  candidatePath: string
  expectedParentDir?: string
  branch: string
  base: string
  shareNodeModules?: boolean
  installRunner?: (worktreePath: string, lockfileName: string | null) => { ok: boolean; error?: string }
}): { path: string; created: false; reused: true } | null {
  const { repoPath, candidatePath, expectedParentDir, branch, base, shareNodeModules = true, installRunner } = params
  if (!existsSync(candidatePath)) return null
  const real = realpathSync(candidatePath)
  const repoReal = realpathSync(repoPath)
  // Never reuse the shared primary checkout as a task worktree.
  if (real === repoReal) return null
  if (expectedParentDir) {
    const sameParent = existsSync(expectedParentDir)
      ? dirname(real) === realpathSync(expectedParentDir)
      : dirname(resolve(candidatePath)) === resolve(expectedParentDir)
    if (!sameParent) return null
  }
  const registered = registeredWorktrees(repoPath)
  const entry = registered?.find((item) => item.path === real)
  if (!entry) return null
  if (!isWorktreeClean(candidatePath)) return null
  if (entry.branch !== branch) {
    const branchExists = spawnSync('git', ['-C', repoPath, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
      stdio: 'pipe'
    }).status === 0
    const checkoutArgs = branchExists
      ? ['-C', candidatePath, 'checkout', branch]
      : ['-C', candidatePath, 'checkout', '-b', branch, base]
    const checkout = spawnSync('git', checkoutArgs, { encoding: 'utf8', stdio: 'pipe' })
    if (checkout.error || checkout.status !== 0) return null
  }
  if (shareNodeModules) {
    const wtNodeModules = join(candidatePath, 'node_modules')
    let isSymlink = false
    try { isSymlink = lstatSync(wtNodeModules).isSymbolicLink() } catch { isSymlink = false }
    if (isSymlink) {
      const repoLock = computeLockfileHash(repoPath)
      const wtLock = computeLockfileHash(candidatePath)
      const stillMatches = Boolean(repoLock && wtLock && repoLock.lockfileName === wtLock.lockfileName && repoLock.hash === wtLock.hash)
      if (!stillMatches) {
        rmSync(wtNodeModules, { recursive: true, force: true })
        shareOrInstallNodeModules({ repoPath, worktreePath: candidatePath, installRunner })
      } else {
        // Ensure symlink stays ignored even if .gitignore only has trailing slash `node_modules/`
        ensureRepoExcludeEntry(repoPath, '/node_modules')
      }
    } else {
      shareOrInstallNodeModules({ repoPath, worktreePath: candidatePath, installRunner })
    }
  }
  return { path: candidatePath, created: false, reused: true }
}

const LOCKFILE_CANDIDATES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'npm-shrinkwrap.json'] as const

export function computeLockfileHash(dir: string): { lockfileName: string; hash: string } | null {
  for (const lockfileName of LOCKFILE_CANDIDATES) {
    const full = join(dir, lockfileName)
    if (!existsSync(full)) continue
    const hash = createHash('sha256').update(readFileSync(full)).digest('hex')
    return { lockfileName, hash }
  }
  return null
}

export type NodeModulesShareResult =
  | { mode: 'symlink'; target: string; lockfileHash: string }
  | { mode: 'installed'; reason: 'lockfile_mismatch' | 'no_shared_node_modules' }
  | { mode: 'existing' }
  | { mode: 'skipped'; reason: string }

export function shareOrInstallNodeModules(params: {
  repoPath: string
  worktreePath: string
  installRunner?: (worktreePath: string, lockfileName: string | null) => { ok: boolean; error?: string }
}): NodeModulesShareResult {
  const { repoPath, worktreePath, installRunner } = params
  const wtNodeModules = join(worktreePath, 'node_modules')
  try {
    lstatSync(wtNodeModules)
    return { mode: 'existing' }
  } catch {
    // Not present yet
  }

  const repoNodeModules = join(repoPath, 'node_modules')
  const repoLock = computeLockfileHash(repoPath)
  const wtLock = computeLockfileHash(worktreePath)

  if (
    existsSync(repoNodeModules) &&
    repoLock &&
    wtLock &&
    repoLock.lockfileName === wtLock.lockfileName &&
    repoLock.hash === wtLock.hash
  ) {
    const target = realpathSync(repoNodeModules)
    symlinkSync(target, wtNodeModules, 'dir')
    // Git's trailing-slash `node_modules/` rule ignores directories, not symlinks; exclude `/node_modules`
    // in the repository-local exclude file so shared-dependency checkouts remain Git-clean.
    ensureRepoExcludeEntry(repoPath, '/node_modules')
    return { mode: 'symlink', target, lockfileHash: wtLock.hash }
  }

  if (!existsSync(join(worktreePath, 'package.json'))) {
    return { mode: 'skipped', reason: 'no_package_json' }
  }
  if (!existsSync(repoNodeModules) && !installRunner) {
    return { mode: 'skipped', reason: 'no_shared_node_modules' }
  }

  const reason = existsSync(repoNodeModules) ? 'lockfile_mismatch' : 'no_shared_node_modules'
  if (installRunner) {
    const res = installRunner(worktreePath, wtLock?.lockfileName ?? null)
    if (!res.ok) return { mode: 'skipped', reason: res.error || 'install_failed' }
    return { mode: 'installed', reason }
  }

  const cmd = wtLock?.lockfileName === 'package-lock.json' ? ['ci', '--ignore-scripts'] : ['install', '--ignore-scripts']
  const run = spawnSync('npm', cmd, { cwd: worktreePath, encoding: 'utf8', stdio: 'pipe', timeout: 120_000 })
  if (run.error || run.status !== 0) {
    return { mode: 'skipped', reason: run.stderr?.trim() || run.error?.message || 'npm_install_failed' }
  }
  return { mode: 'installed', reason }
}

// A task worktree on its own branch. An existing path is reused only when it already is this
// repository's worktree for the same branch, or a clean correction-cycle worktree for the same
// author; anything else at that path is a collision.
export function createTaskWorktree(params: {
  repoPath: string
  worktreePath: string
  branch: string
  base: string
  existingWorktreePath?: string
  shareNodeModules?: boolean
  installRunner?: (worktreePath: string, lockfileName: string | null) => { ok: boolean; error?: string }
}): { path: string; created: boolean; reused?: boolean; nodeModules?: NodeModulesShareResult } | { path: null; code: 'path_collision' | 'invalid_branch' | 'git_failed'; error: string } {
  const { repoPath, worktreePath, branch, base, existingWorktreePath, shareNodeModules = true, installRunner } = params
  const branchCheck = spawnSync('git', ['check-ref-format', '--branch', branch], { encoding: 'utf8', stdio: 'pipe' })
  if (branchCheck.status !== 0) return { path: null, code: 'invalid_branch', error: `'${branch}' is not a valid branch name` }

  // AC3: Reuse the author's existing clean task worktree on a correction cycle instead of creating a new -cN copy.
  const baseCycleCandidate = basename(worktreePath).match(/-c\d+$/)
    ? join(dirname(worktreePath), basename(worktreePath).replace(/-c\d+$/, ''))
    : undefined
  for (const candidate of [existingWorktreePath, baseCycleCandidate]) {
    if (!candidate || candidate === worktreePath) continue
    const reused = tryReuseCleanWorktree({
      repoPath,
      candidatePath: candidate,
      expectedParentDir: dirname(resolve(worktreePath)),
      branch,
      base,
      shareNodeModules,
      installRunner
    })
    if (reused) return reused
  }

  let targetPath = worktreePath
  if (existsSync(targetPath)) {
    const real = realpathSync(targetPath)
    const registered = registeredWorktrees(repoPath)
    const entry = registered?.find((item) => item.path === real)
    if (entry?.branch === branch) return { path: targetPath, created: false, reused: true }
    if (entry && isWorktreeClean(targetPath)) {
      const reused = tryReuseCleanWorktree({
        repoPath,
        candidatePath: targetPath,
        expectedParentDir: dirname(resolve(worktreePath)),
        branch,
        base,
        shareNodeModules,
        installRunner
      })
      if (reused) return reused
    }
    // If the existing worktree is dirty (holds uncommitted work), allocate a new -cN path instead of touching it.
    if (entry && !isWorktreeClean(targetPath)) {
      const parent = dirname(worktreePath)
      const stem = basename(worktreePath).replace(/-c\d+$/, '')
      let cycle = 2
      while (existsSync(join(parent, `${stem}-c${cycle}`))) cycle += 1
      targetPath = join(parent, `${stem}-c${cycle}`)
    } else {
      return { path: null, code: 'path_collision', error: `${worktreePath} already exists and is not this repository's worktree for ${branch}` }
    }
  }
  mkdirSync(dirname(targetPath), { recursive: true })
  const add = spawnSync('git', ['-C', repoPath, 'worktree', 'add', '-b', branch, targetPath, base], { encoding: 'utf8', stdio: 'pipe' })
  if (add.error || add.status !== 0) {
    return { path: null, code: 'git_failed', error: `git worktree add failed: ${add.stderr?.trim() || add.error?.message}` }
  }
  const nodeModules = shareNodeModules
    ? shareOrInstallNodeModules({ repoPath, worktreePath: targetPath, installRunner })
    : undefined
  return { path: targetPath, created: true, ...(nodeModules ? { nodeModules } : {}) }
}

// Project-local worktrees and evidence sit inside the checkout, so they must be ignored there.
// The repository-local exclude file is used rather than a tracked .gitignore edit.
export function ensureProjectLocalIgnored(repoPath: string, dirNames: readonly string[]): { added: string[] } | { error: string } {
  const pending = dirNames.filter((name) =>
    spawnSync('git', ['-C', repoPath, 'check-ignore', '-q', `${name}/`], { stdio: 'pipe' }).status !== 0)
  if (pending.length === 0) return { added: [] }
  const common = spawnSync('git', ['-C', repoPath, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: 'pipe' })
  if (common.status !== 0) return { error: `cannot resolve the Git directory of ${repoPath}` }
  const commonDir = common.stdout.trim()
  const excludePath = join(isAbsolute(commonDir) ? commonDir : join(repoPath, commonDir), 'info', 'exclude')
  mkdirSync(dirname(excludePath), { recursive: true })
  const current = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
  appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}${pending.map((name) => `/${name}/`).join('\n')}\n`)
  return { added: pending }
}

export function pruneAgentWorktree(worktreePath: string): { pruned: boolean; reason: string } {
  if (!existsSync(join(worktreePath, '.git'))) {
    return { pruned: false, reason: 'worktree not found on disk' }
  }

  const statusResult = spawnSync('git', ['status', '--porcelain'], {
    cwd: worktreePath,
    encoding: 'utf8',
    stdio: 'pipe'
  })
  if (statusResult.error || statusResult.status !== 0) {
    return { pruned: false, reason: 'git status check failed' }
  }
  if (statusResult.stdout.trim().length > 0) {
    return { pruned: false, reason: 'uncommitted changes present' }
  }

  // Parse worktree list to find main checkout path and its HEAD
  const listResult = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: worktreePath,
    encoding: 'utf8',
    stdio: 'pipe'
  })

  if (listResult.error || listResult.status !== 0) {
    return { pruned: false, reason: 'worktree list probe unavailable' }
  }

  let mainPath: string | null = null
  let mainHead: string | null = null
  const blocks = listResult.stdout.trim().split('\n\n')
  if (blocks.length > 0) {
    const lines = blocks[0].split('\n')
    mainPath = lines.find(l => l.startsWith('worktree '))?.slice('worktree '.length) ?? null
    mainHead = lines.find(l => l.startsWith('HEAD '))?.slice('HEAD '.length) ?? null
  }
  if (!mainPath || !mainHead) {
    return { pruned: false, reason: 'main HEAD unavailable' }
  }

  const logResult = spawnSync('git', ['rev-list', '--count', 'HEAD', `^${mainHead}`], {
    cwd: worktreePath,
    encoding: 'utf8',
    stdio: 'pipe'
  })
  if (logResult.error || logResult.status !== 0) {
    return { pruned: false, reason: 'ancestry probe unavailable' }
  }
  const count = parseInt(logResult.stdout.trim(), 10)
  if (!Number.isFinite(count) || count > 0) {
    return { pruned: false, reason: `${Number.isFinite(count) ? count : 'unknown'} unmerged commit(s) present` }
  }

  // AC6: ensure HEAD is reachable from at least one ref and no live process uses the worktree
  const headRes = spawnSync('git', ['-C', worktreePath, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' })
  const wtHead = headRes.status === 0 ? headRes.stdout.trim() : ''
  if (!wtHead) return { pruned: false, reason: 'worktree HEAD unreadable' }
  const refRes = spawnSync('git', ['-C', mainPath, 'for-each-ref', '--contains', wtHead], { encoding: 'utf8', stdio: 'pipe' })
  if (refRes.error || refRes.status !== 0 || !refRes.stdout.trim()) {
    return { pruned: false, reason: 'HEAD unreachable from any ref' }
  }
  const lsofOpen = spawnSync('lsof', ['-nP', '+D', worktreePath, '-Fn'], { encoding: 'utf8', stdio: 'pipe', timeout: 20_000 })
  if (lsofOpen.error || (lsofOpen.status !== 0 && lsofOpen.status !== 1) || (lsofOpen.stderr && lsofOpen.stderr.trim().length > 0)) {
    return { pruned: false, reason: 'process open-file probe incomplete' }
  }
  if (lsofOpen.stdout.split('\n').some((line) => line.startsWith('n'))) {
    return { pruned: false, reason: 'worktree in use by live process' }
  }

  const removeResult = spawnSync('git', ['worktree', 'remove', worktreePath], {
    cwd: mainPath || worktreePath,
    encoding: 'utf8',
    stdio: 'pipe'
  })

  if (removeResult.error || removeResult.status !== 0) {
    return { pruned: false, reason: `git worktree remove failed: ${removeResult.stderr?.trim() || removeResult.error?.message}` }
  }

  return { pruned: true, reason: 'pruned: clean state' }
}

export function validateImplementationHandoffWorktree(input: {
  actorAgentId?: string | null
  metadata: Record<string, unknown> | null | undefined
  actorWorktreePath?: string | null
  sharedMainPath?: string | null
  tags?: readonly string[] | null
}): { ok: true } | { ok: false; reasons: string[]; message: string } {
  const reasons: string[] = []

  const branch = readEvidenceString(input.metadata, 'branch')
  const commit = readEvidenceString(input.metadata, 'commit')
  if (!branch || !commit) {
    reasons.push('missing evidence.branch/evidence.commit for the task branch')
  }

  if (input.actorWorktreePath && commit) {
    const head = gitOutput(input.actorWorktreePath, ['rev-parse', 'HEAD'])
    if (head === null) {
      reasons.push(`could not read git HEAD in own worktree (${input.actorWorktreePath})`)
    } else if (!commitMatches(head, commit)) {
      reasons.push(`own worktree HEAD (${head.trim().slice(0, 7)}) does not match evidence.commit (${commit.slice(0, 7)})`)
    }
  }

  const sharedMainPath = resolveSharedMainCheckout(input.sharedMainPath, input.metadata, input.tags)
  if (sharedMainPath) {
    const mainStatus = gitOutput(sharedMainPath, ['status', '--porcelain'])
    if (mainStatus === null) {
      reasons.push(`could not read git status in shared main worktree (${sharedMainPath})`)
    } else if (mainStatus.trim().length > 0) {
      reasons.push('shared main working tree has uncommitted changes')
    }
  }

  if (reasons.length === 0) {
    return { ok: true }
  }

  return {
    ok: false,
    reasons,
    message: [
      `Worktree discipline warning for ${input.actorAgentId || 'implementation agent'}: ${reasons.join('; ')}.`,
      'Commit to a task branch in your own worktree first, include evidence.branch and evidence.commit in task metadata, and keep the shared main worktree clean.'
    ].join(' ')
  }
}

// A multi-repo workspace's root is a plain folder holding several repositories, so its own git
// status can never be read. The shared checkout to check is then the task's repo, named by
// evidence.repo or a `repo:<name>` tag; with neither, there is no shared checkout to judge.
function resolveSharedMainCheckout(
  workspacePath: string | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
  tags: readonly string[] | null | undefined
): string | null {
  if (!workspacePath) return null
  if (isGitWorkTree(workspacePath)) return workspacePath
  const repo = readEvidenceString(metadata, 'repo') ||
    tags?.map((tag) => tag.trim()).find((tag) => tag.startsWith('repo:'))?.slice('repo:'.length).trim() ||
    null
  if (!repo) return null
  const candidate = isAbsolute(repo) ? repo : join(workspacePath, repo)
  return isGitWorkTree(candidate) ? candidate : null
}

function isGitWorkTree(path: string): boolean {
  return existsSync(path) && gitOutput(path, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true'
}

function readEvidenceString(metadata: Record<string, unknown> | null | undefined, key: 'branch' | 'commit' | 'repo'): string | null {
  const evidence = metadata?.evidence
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null
  const value = (evidence as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function commitMatches(head: string, commit: string): boolean {
  const len = Math.min(head.trim().length, commit.trim().length, 7)
  return head.trim().slice(0, len) === commit.trim().slice(0, len)
}

function gitOutput(cwd: string, args: string[]): string | null {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
  if (result.error || result.status !== 0) return null
  return result.stdout
}
