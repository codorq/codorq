import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { deliveryGateShapeProblems } from './delivery-policy.js'
import { defaultGitRunner, record, sameCommit, verifiedRevisionImplementer, type GitRunner } from './delivery-receipt.js'
import { normalizeStringArray, parseJsonObject, readStringValue } from './metadata-utils.js'
import { isAgentOwnedTaskWorktree, resolveWorkspaceWorkRoots } from './workspace-work-roots.js'
import {
  CROSS_OWNER_CUSTODY_MODE, historicalRetentionComposition, readCrossOwnerRetention,
  readSharedRetentionObservation, SHARED_SOURCE_CUSTODY_MODE, type RetentionAttestationPayload
} from './retention-attestation.js'
import { readSourceSodActors } from './task-stage-routing.js'

export interface RetainedSourceContext {
  taskId: string
  // Stored facts from before the write, never the incoming path/owner/evidence.
  sourceMetadata: Record<string, unknown> | undefined
  workspace: { id: string; leadAgentId?: string | null; primaryPath?: string | null; metadata?: Record<string, unknown> | null } | null
  legacyBaseDir?: string
  // Stored QA-accepted sources of other tested/done tasks in the same list (server-loaded).
  coResidentSources?: CoResidentAcceptedSource[]
}

export interface CoResidentAcceptedSource {
  taskId: string
  commit: string
  branch: string
  evidence: Record<string, unknown>
}

interface CoResidentRow { id: string; metadataJson: unknown }
const CO_RESIDENT_SOURCES_SQL = `SELECT id, metadata_json AS "metadataJson" FROM tasks
  WHERE id <> $1 AND status IN ('tested', 'done') AND list_id = (SELECT list_id FROM tasks WHERE id = $1)`

function coResidentSources(rows: CoResidentRow[]): CoResidentAcceptedSource[] {
  return rows.flatMap(row => {
    const metadata = typeof row.metadataJson === 'string' ? parseJsonObject(row.metadataJson) : record(row.metadataJson) ?? undefined
    const accepted = record(metadata?.acceptedCandidate)
    const evidence = record(metadata?.evidence)
    const commit = readStringValue(accepted?.commit)
    const branch = readStringValue(accepted?.branch)
    return commit && branch && evidence && readStringValue(evidence.commit) === commit && readStringValue(evidence.branch) === branch
      ? [{ taskId: row.id, commit, branch, evidence }] : []
  })
}

/** Only a retained cleanup reads other tasks' accepted sources; every other write skips the query. */
export function involvesRetainedCleanup(...metadata: Array<Record<string, unknown> | undefined>): boolean {
  return metadata.some(value => record(record(value?.deliveryReceipt)?.cleanup)?.state === 'retained')
}

export function loadCoResidentSourcesSqlite(db: { prepare(sql: string): { all(...params: unknown[]): unknown[] } }, taskId: string): CoResidentAcceptedSource[] {
  return coResidentSources(db.prepare(CO_RESIDENT_SOURCES_SQL.replace(/\$1/g, '?')).all(taskId, taskId) as CoResidentRow[])
}

export async function loadCoResidentSourcesPostgres(pool: { query(sql: string, params: unknown[]): Promise<{ rows: unknown[] }> }, taskId: string): Promise<CoResidentAcceptedSource[]> {
  return coResidentSources((await pool.query(CO_RESIDENT_SOURCES_SQL, [taskId])).rows as CoResidentRow[])
}

type RetentionGitResult = ReturnType<GitRunner> & { lazyFetchGuardUnavailable?: true }
type SpawnRetentionGit = (file: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) =>
  Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'>

export function sharedRetentionGit(repoPath: string, args: string[], spawn: SpawnRetentionGit = spawnSync): RetentionGitResult {
  const command = [
    '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch', '-C', repoPath,
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args
  ]
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const options: SpawnSyncOptionsWithStringEncoding = {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    env: { ...env, GIT_GRAFT_FILE: '/dev/null', LC_ALL: 'C' }
  }
  const rejectsGuard = (result: ReturnType<SpawnRetentionGit>) =>
    !result.error && result.status === 129 && /^unknown option: --no-lazy-fetch(?:\r?\n|$)/.test(result.stderr)
  let result = spawn('git', command, options)
  // Git parses the global option before the repository argument. Only that usage error
  // permits another executable, and every repository read keeps the full guard.
  if (rejectsGuard(result)) {
    result = spawn('/usr/bin/git', command, options)
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code
    if (rejectsGuard(result) || code === 'ENOENT' || code === 'EACCES') {
      return { status: result.status ?? -1, stdout: '', lazyFetchGuardUnavailable: true }
    }
  }
  const status = result.error ? -1 : result.status ?? -1
  return { status, stdout: status === 0 ? result.stdout : '' }
}

export interface RetainedSourceOwnerContext {
  taskId?: string
  workspace?: RetainedSourceContext['workspace']
  legacyBaseDir?: string
  fs?: {
    isDirectoryNoSymlink?: (targetPath: string) => boolean
    realpathSync?: (targetPath: string) => string
  }
}

/** Verifies whether realWorktreePath lies inside an agent-owned layout (container/worktrees root or optional legacy root). */
export function isOwnedSourceWorktreePath(
  workspace: NonNullable<RetainedSourceContext['workspace']>,
  ownerAgentId: string,
  realWorktreePath: string,
  taskId: string,
  legacyBaseDir?: string,
  resolveRealPath: (targetPath: string) => string = realpathSync
): boolean {
  const roots = resolveWorkspaceWorkRoots(workspace)
  const legacyRoot = join(legacyBaseDir || join(process.env.CODORQ_DIR || join(homedir(), '.codorq'), 'worktrees'), workspace.id)
  let legacyOwned = false
  try {
    legacyOwned = dirname(realWorktreePath) === resolveRealPath(legacyRoot) &&
      (basename(realWorktreePath) === ownerAgentId || basename(realWorktreePath).startsWith(`${ownerAgentId}-`))
  } catch { /* No legacy root: only the workspace work root can qualify. */ }
  return legacyOwned || isAgentOwnedTaskWorktree(roots, ownerAgentId, realWorktreePath, taskId, true)
}

export type EvidenceDirectoryState =
  | { status: 'none' }
  | { status: 'conflict'; reason: string }
  | { status: 'single_unverified'; rawPath: string; allPaths: string[] }
  | { status: 'resolved'; rawPath: string; realPath: string; allPaths: string[] }

/** Resolves all declared evidence paths (worktreePath and worktree), failing explicitly if declared paths diverge or contradict. */
export function resolveEvidenceDirectoryState(
  evidence: Record<string, unknown> | null | undefined,
  primaryPath?: string | null,
  fs?: RetainedSourceOwnerContext['fs']
): EvidenceDirectoryState {
  const paths = [readStringValue(evidence?.worktreePath), readStringValue(evidence?.worktree)]
    .filter((value): value is string => Boolean(value))
  if (!paths.length) return { status: 'none' }
  const firstRaw = paths[0]
  if (!primaryPath) {
    if (paths.length > 1 && paths.some(path => path !== firstRaw)) {
      return { status: 'conflict', reason: 'source evidence paths conflict without a workspace primary path to verify identity' }
    }
    return { status: 'single_unverified', rawPath: firstRaw, allPaths: paths }
  }
  const realPathFn = fs?.realpathSync ?? realpathSync
  const isRealDir = fs?.isDirectoryNoSymlink ?? ((targetPath: string) => lstatSync(targetPath).isDirectory() && !lstatSync(targetPath).isSymbolicLink())
  let agreedReal: string | undefined
  for (const candidatePath of paths) {
    const abs = isAbsolute(candidatePath) ? candidatePath : join(primaryPath, candidatePath)
    let currentReal: string
    try {
      if (!isRealDir(abs)) {
        if (paths.length === 1) return { status: 'single_unverified', rawPath: firstRaw, allPaths: paths }
        return { status: 'conflict', reason: 'source evidence paths conflict and must resolve to one real non-symlink directory' }
      }
      currentReal = realPathFn(abs)
    } catch {
      if (paths.length === 1) return { status: 'single_unverified', rawPath: firstRaw, allPaths: paths }
      return { status: 'conflict', reason: 'source evidence paths conflict and must resolve to one real non-symlink directory' }
    }
    if (agreedReal && agreedReal !== currentReal) {
      return { status: 'conflict', reason: 'source evidence paths conflict and resolve to different directories' }
    }
    agreedReal = currentReal
  }
  if (!agreedReal) return { status: 'single_unverified', rawPath: firstRaw, allPaths: paths }
  return { status: 'resolved', rawPath: firstRaw, realPath: agreedReal, allPaths: paths }
}

const realDirectory = (path: string) => { const stat = lstatSync(path); return stat.isDirectory() && !stat.isSymbolicLink() }

/**
 * A linked worktree whose Git registration lives in a real owner-laid-out standalone clone (not
 * the workspace checkout): its .git file and the clone's worktrees/<name>/gitdir name each other.
 */
function isOwnerCloneLinkedWorktree(input: {
  real: string
  gitDir: string
  probe: (repo: string, args: string[]) => string
  workspace: NonNullable<RetainedSourceContext['workspace']>
  sourceOwner: string
  taskId: string
  legacyBaseDir?: string
}): boolean {
  try {
    return ownerCloneRegistrationHolds(input)
  } catch {
    return false
  }
}

function ownerCloneRegistrationHolds(input: Parameters<typeof isOwnerCloneLinkedWorktree>[0]): boolean {
  const { real, gitDir, probe, workspace } = input
  const commonDir = realpathSync(probe(real, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  const clone = dirname(commonDir)
  if (basename(commonDir) !== '.git' || dirname(gitDir) !== join(commonDir, 'worktrees')) return false
  if (!realDirectory(clone) || !realDirectory(join(clone, '.git')) || realpathSync(join(clone, '.git')) !== commonDir) return false
  if (clone === realpathSync(workspace.primaryPath!) || clone === real) return false
  const dotGit = join(real, '.git')
  if (!lstatSync(dotGit).isFile()) return false
  const pointer = /^gitdir: (.+)$/.exec(readFileSync(dotGit, 'utf8').trim())?.[1]
  if (!pointer || !realDirectory(resolve(real, pointer)) || realpathSync(resolve(real, pointer)) !== gitDir) return false
  const backlink = join(gitDir, 'gitdir')
  const backlinkStat = lstatSync(backlink)
  if (!backlinkStat.isFile() || backlinkStat.isSymbolicLink()) return false
  if (realpathSync(readFileSync(backlink, 'utf8').trim()) !== realpathSync(dotGit)) return false
  if (realpathSync(probe(clone, ['rev-parse', '--show-toplevel'])) !== clone ||
      realpathSync(probe(clone, ['rev-parse', '--absolute-git-dir'])) !== commonDir) return false
  return isOwnedSourceWorktreePath(workspace, input.sourceOwner, clone, input.taskId, input.legacyBaseDir)
}

/**
 * A clean standalone clone may hold another task's source at HEAD: HEAD must be exactly that other
 * tested/done task's QA-accepted branch and commit, recorded at this same path.
 */
function headServesCoResidentSource(input: {
  real: string
  head: string
  headRef: string
  sourceBranch: string
  taskId: string
  primaryPath: string
  sources: CoResidentAcceptedSource[] | undefined
  clean: boolean
}): boolean {
  const { real, head, headRef, sourceBranch, primaryPath } = input
  if (!input.clean || !headRef.startsWith('refs/heads/') || headRef === `refs/heads/${sourceBranch}`) return false
  const branch = headRef.slice('refs/heads/'.length)
  return (input.sources ?? []).some(source => {
    if (source.taskId === input.taskId || source.branch !== branch || source.commit !== head) return false
    const state = resolveEvidenceDirectoryState(source.evidence, primaryPath)
    return state.status === 'resolved' && state.realPath === real
  })
}

/** Rework contributors hold custody when proven by commit-bound verification or accepted source layout; conflicting/contested evidence or inconsistent proofs refuse. */
export function retainedSourceOwner(
  stored: Record<string, unknown> | undefined,
  context: RetainedSourceOwnerContext = {}
): string | undefined {
  const evidence = record(stored?.evidence)
  const evidenceState = resolveEvidenceDirectoryState(evidence, context.workspace?.primaryPath, context.fs)
  if (evidenceState.status === 'conflict') return undefined

  const routing = record(stored?.routing)
  const explicit = readStringValue(stored?.implementerAgentId)
  const lastImpl = readStringValue(stored?.lastImplementerAgentId)
  const routingImpl = readStringValue(routing?.implementationAssignedAgentId)
  if (!lastImpl) return explicit || routingImpl
  if (!explicit || explicit === lastImpl) return lastImpl

  const verifiedActor = verifiedRevisionImplementer(stored)
  if (verifiedActor && verifiedActor !== explicit && verifiedActor !== lastImpl) return undefined

  let layoutOwner: string | undefined
  if (evidenceState.status === 'resolved' && context.workspace?.primaryPath && context.taskId) {
    const accepted = record(stored?.acceptedCandidate)
    const acceptedCommit = readStringValue(accepted?.commit)
    const acceptedBranch = readStringValue(accepted?.branch)
    const evidenceCommit = readStringValue(evidence?.commit)
    const matchesAccepted = (!acceptedCommit || (Boolean(evidenceCommit) && sameCommit(evidenceCommit!, acceptedCommit))) &&
      (!acceptedBranch || readStringValue(evidence?.branch) === acceptedBranch)
    if (matchesAccepted) {
      const resolveRealPath = context.fs?.realpathSync ?? realpathSync
      const aOwns = isOwnedSourceWorktreePath(context.workspace, explicit, evidenceState.realPath, context.taskId, context.legacyBaseDir, resolveRealPath)
      const bOwns = isOwnedSourceWorktreePath(context.workspace, lastImpl, evidenceState.realPath, context.taskId, context.legacyBaseDir, resolveRealPath)
      if (aOwns && bOwns) return undefined
      layoutOwner = bOwns ? lastImpl : aOwns ? explicit : undefined
    }
  }

  if (verifiedActor && layoutOwner && verifiedActor !== layoutOwner) return undefined
  if (verifiedActor) return verifiedActor
  if (layoutOwner) return layoutOwner
  return explicit
}

export function isRetainedSourceAuthor(
  stored: Record<string, unknown>, payload: RetentionAttestationPayload, candidate: RetentionAttestationPayload['target']
): boolean {
  const routing = record(stored.routing)
  const contributors = [
    stored.implementerAgentId, stored.lastImplementerAgentId, stored.implementationAssignedAgentId,
    routing?.implementerAgentId, routing?.lastImplementerAgentId, routing?.implementationAssignedAgentId,
    ...readSourceSodActors(stored).implementers,
    ...normalizeStringArray(record(stored.sodActors)?.implementers),
    ...(historicalRetentionComposition(payload.workspaceId, candidate)?.additionalContributors ?? [])
  ]
  return contributors.some(id => readStringValue(id) === payload.reviewerAgentId)
}

/** The attested path is already physical. Only the registered root may provide an alias. */
export function sharedRetentionPathMatches(physicalPath: string, recorded: string, primaryPath: string): boolean {
  const path = resolve(primaryPath, recorded)
  const suffix = relative(primaryPath, path)
  const inWorkspace = suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix)
  const expected = inWorkspace ? resolve(realpathSync(primaryPath), suffix) : path
  return (path === physicalPath || expected === physicalPath) && realpathSync(path) === physicalPath
}

export function hasSharedRetainedCleanup(metadata: Record<string, unknown> | undefined): boolean {
  return record(record(metadata?.deliveryReceipt)?.cleanup)?.custodyMode === SHARED_SOURCE_CUSTODY_MODE
}

/**
 * A retained cleanup for a task with no top-level worktreePath: the standalone clone is known only
 * from its source evidence. Like shared custody, approving or closing it needs the transport-bound
 * lead, not just a named actorAgentId (review finding 855ef672).
 */
export function hasEvidenceOnlyRetainedCleanup(
  metadata: Record<string, unknown> | undefined, sourceMetadata: Record<string, unknown> | undefined
): boolean {
  const cleanup = record(record(metadata?.deliveryReceipt)?.cleanup)
  return cleanup?.state === 'retained' && cleanup.custodyMode === undefined && !readStringValue(sourceMetadata?.worktreePath)
}

function crossOwnerArtifactMatches(
  artifact: { path: string; sha256: string },
  primaryPath: string,
  legacyBaseDir?: string
): boolean {
  const allowedRoots = [realpathSync(primaryPath)]
  if (legacyBaseDir) {
    try { allowedRoots.push(realpathSync(legacyBaseDir)) } catch { /* Optional legacy root */ }
  }
  const abs = isAbsolute(artifact.path) ? artifact.path : join(primaryPath, artifact.path)
  try {
    const stat = lstatSync(abs)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    const real = realpathSync(abs)
    const insideAllowed = allowedRoots.some(root => real !== root && real.startsWith(root + sep))
    if (!insideAllowed) return false
    const digest = createHash('sha256').update(readFileSync(real)).digest('hex')
    return digest === artifact.sha256
  } catch {
    return false
  }
}

/** Read-only identity check. Keeping a copy needs no clean-tree, consumer scan or removal plan. */
export function retainedSourceProblems(
  cleanup: Record<string, unknown>, context: RetainedSourceContext,
  git: (...args: Parameters<GitRunner>) => RetentionGitResult =
    cleanup.custodyMode === SHARED_SOURCE_CUSTODY_MODE ? sharedRetentionGit : defaultGitRunner
): string[] {
  const { sourceMetadata: stored, workspace, taskId } = context
  const evidence = record(stored?.evidence)
  const accepted = record(stored?.acceptedCandidate)
  const sourceOwner = retainedSourceOwner(stored, { taskId, workspace, legacyBaseDir: context.legacyBaseDir })
  const problems: string[] = []
  if (cleanup.custodyMode !== undefined &&
      cleanup.custodyMode !== SHARED_SOURCE_CUSTODY_MODE &&
      cleanup.custodyMode !== CROSS_OWNER_CUSTODY_MODE) {
    return ['unknown retained source custody mode']
  }
  const observation = cleanup.custodyMode === SHARED_SOURCE_CUSTODY_MODE ? readSharedRetentionObservation(cleanup) : null
  if (cleanup.custodyMode === SHARED_SOURCE_CUSTODY_MODE && !observation) return ['shared retention needs a complete attestation and observed Git identity']
  const crossOwner = cleanup.custodyMode === CROSS_OWNER_CUSTODY_MODE ? readCrossOwnerRetention(cleanup) : null
  if (cleanup.custodyMode === CROSS_OWNER_CUSTODY_MODE && !crossOwner) return ['cross-owner retention needs a complete custodian attestation and evidence artifacts']
  if (!workspace?.primaryPath || workspace.id !== stored?.workspaceId || !workspace.leadAgentId) return ['retained source needs a trusted task workspace and current lead']
  if (cleanup.approvedBy !== workspace.leadAgentId) problems.push('retained source must be approved by the current workspace lead')
  if (crossOwner) {
    if (!sourceOwner || crossOwner.originalOwnerAgentId !== sourceOwner) problems.push('cross-owner originalOwnerAgentId must match the recorded source owner')
    if (sourceOwner && crossOwner.ownerAgentId === sourceOwner) problems.push('cross-owner retention requires a differing physical custodian ownerAgentId')
  } else if (!sourceOwner || cleanup.ownerAgentId !== sourceOwner) {
    problems.push('retained source ownerAgentId must be the recorded source owner')
  }
  const effectiveOwner = crossOwner ? crossOwner.ownerAgentId : sourceOwner
  const sourceCommit = readStringValue(accepted?.commit)
  const sourceBranch = readStringValue(accepted?.branch)
  if (!sourceCommit || !sourceBranch || evidence?.commit !== sourceCommit || evidence?.branch !== sourceBranch ||
      cleanup.sourceCommit !== sourceCommit || cleanup.sourceBranch !== sourceBranch) problems.push('retained source identity must match the QA-accepted source commit and branch')
  const path = readStringValue(cleanup.worktreePath)
  const recorded = readStringValue(stored?.worktreePath)
  const evidencePaths = [readStringValue(evidence?.worktreePath), readStringValue(evidence?.worktree)].filter((value): value is string => Boolean(value))
  if (path && !isAbsolute(path)) problems.push('retained cleanup.worktreePath must be absolute')
  if (!path || !evidencePaths.length) return [...problems, 'retained source needs the original durable task and source-evidence paths']
  // A standalone clone recorded only in its source evidence has no redundant top-level task path. It
  // may still be retained, but only as that exact original clone; linked worktrees and shared custody
  // keep requiring both records (task 6d2ac582).
  const evidenceOnly = !recorded
  if (evidenceOnly && observation) return [...problems, 'shared retained source needs the original durable task path']
  let lazyFetchGuardUnavailable = false
  try {
    const absolute = (value: string) => isAbsolute(value) ? value : join(workspace.primaryPath!, value)
    const real = realpathSync(absolute(path))
    if (!lstatSync(absolute(path)).isDirectory() || lstatSync(absolute(path)).isSymbolicLink()) problems.push('retained source must be a present real directory')
    if (observation) {
      if (path !== real) problems.push('shared retained source must name the original physical repository path')
      if ([recorded!, ...evidencePaths].some(value => !sharedRetentionPathMatches(real, value, workspace.primaryPath!))) {
        problems.push('shared retained source does not match the original durable or evidence path')
      }
    } else if ((recorded && real !== realpathSync(absolute(recorded))) || evidencePaths.some(value => realpathSync(absolute(value)) !== real)) {
      problems.push('retained source does not match the original durable task and source-evidence paths')
    }
    if (!effectiveOwner || !isOwnedSourceWorktreePath(workspace, effectiveOwner, real, taskId, context.legacyBaseDir)) {
      problems.push('retained source is outside the recorded source owner worktree layouts')
    }
    if (crossOwner && crossOwner.custodianEvidence.artifacts.some(artifact => !crossOwnerArtifactMatches(artifact, workspace.primaryPath!, context.legacyBaseDir))) {
      problems.push('cross-owner custodian evidence artifact is missing, symlinked, out-of-scope, or has mismatched sha256')
    }
    if (real === realpathSync(workspace.primaryPath)) problems.push('retained source cannot be the shared workspace checkout')
    if (observation && problems.length) return problems
    const probeAt = (repo: string, args: string[]) => {
      const result = git(repo, args)
      lazyFetchGuardUnavailable = observation !== null && result.lazyFetchGuardUnavailable === true
      if (result.status !== 0 || !result.stdout.trim()) throw new Error('source probe failed')
      return result.stdout.trim()
    }
    const probe = (args: string[]) => probeAt(real, args)
    const isCleanTree = (repo: string) => {
      const result = git(repo, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'])
      return result.status === 0 && result.stdout.trim() === ''
    }
    if (realpathSync(probe(['rev-parse', '--show-toplevel'])) !== real) problems.push('retained source is not the actual repository root')
    // Both standalone clones and linked worktrees qualify; neither is moved or registered here.
    const gitDir = realpathSync(probe(['rev-parse', '--absolute-git-dir']))
    const standalone = gitDir === join(real, '.git')
    if (evidenceOnly && !standalone && !(effectiveOwner && isOwnerCloneLinkedWorktree({
      real, gitDir, probe: probeAt,
      workspace, sourceOwner: effectiveOwner, taskId, legacyBaseDir: context.legacyBaseDir
    }))) {
      problems.push('without the durable task path, only the original standalone clone with its own .git, or a linked worktree registered in an owner standalone clone, qualifies')
    }
    const head = observation?.observedHead ?? sourceCommit
    const currentHead = probe(['rev-parse', '--verify', 'HEAD'])
    const headRef = probe(['symbolic-ref', '--quiet', 'HEAD'])
    const branchTip = probe(['rev-parse', '--verify', `refs/heads/${sourceBranch}^{commit}`])
    const headIsSource = currentHead === head && headRef === `refs/heads/${sourceBranch}`
    if (branchTip !== head || (!headIsSource && (observation || !standalone || !headServesCoResidentSource({
      real, head: currentHead, headRef, sourceBranch: sourceBranch ?? '', taskId, primaryPath: workspace.primaryPath,
      sources: context.coResidentSources, clean: isCleanTree(real)
    })))) {
      problems.push(observation ? 'shared retained source HEAD or branch drifted' : 'retained source HEAD and branch must still be the accepted source identity')
    }
    if (observation && (probe(['rev-parse', '--verify', 'HEAD^{tree}']) !== observation.observedTree ||
        probe(['cat-file', '-t', observation.observedTree]) !== 'tree')) problems.push('shared retained source tree drifted')
  } catch {
    problems.push(lazyFetchGuardUnavailable
      ? 'shared retention requires a Git executable that supports --no-lazy-fetch (Git on PATH and /usr/bin/git were checked)'
      : 'cannot verify the present retained source and original recorded paths')
  }
  return problems
}

/** Only the current lead approves/changes retention; a later receipt write cannot erase it. */
export function assertRetainedCleanupWrite(input: RetainedSourceContext & {
  currentStatus: string
  nextStatus: string
  nextMetadata: Record<string, unknown> | undefined
  actor: { id: string; workspaceId: string; status: string; roles: string[] } | null | undefined
  verifiedActorAgentId?: string
}): Record<string, unknown> | undefined {
  const before = record(record(input.sourceMetadata?.deliveryReceipt)?.cleanup)
  const after = record(record(input.nextMetadata?.deliveryReceipt)?.cleanup)
  const changed = JSON.stringify(before) !== JSON.stringify(after)
  if (before?.state !== 'retained' && after?.state !== 'retained') return
  if (!changed && !(input.currentStatus === 'tested' && input.nextStatus === 'done')) return
  const fail = (reason: string): never => { throw new Error(`Task ${input.taskId}: retained cleanup ${reason}.`) }
  const { actor, workspace } = input
  if (!actor || actor.status !== 'active' || actor.workspaceId !== workspace?.id || !actor.roles.includes('lead') || actor.id !== workspace?.leadAgentId) fail('is approved or changed only by the current verified workspace lead')
  const shared = after?.custodyMode === SHARED_SOURCE_CUSTODY_MODE
  const crossOwner = after?.custodyMode === CROSS_OWNER_CUSTODY_MODE
  if ((hasEvidenceOnlyRetainedCleanup(input.nextMetadata, input.sourceMetadata) ||
       hasEvidenceOnlyRetainedCleanup(input.sourceMetadata, input.sourceMetadata)) &&
      input.verifiedActorAgentId !== actor?.id) {
    fail('for a standalone clone recorded only in its source evidence requires the transport-bound lead')
  }
  if (shared || before?.custodyMode === SHARED_SOURCE_CUSTODY_MODE) {
    if (input.verifiedActorAgentId !== actor?.id) fail('shared custody requires the transport-bound lead')
    if (after?.state === 'retained' && !shared) fail('cannot downgrade an attested shared retained source')
    if (input.nextStatus === 'done' && changed) fail('shared custody must be recorded while tested before closure')
  }
  if (crossOwner || before?.custodyMode === CROSS_OWNER_CUSTODY_MODE) {
    if (input.verifiedActorAgentId !== actor?.id) fail('cross-owner custody requires the transport-bound lead')
    if (after?.state === 'retained' && !crossOwner) fail('cannot downgrade an attested cross-owner retained source')
    if (input.nextStatus === 'done' && changed) fail('cross-owner custody must be recorded while tested before closure')
  }
  if (after?.state !== 'retained') {
    // Discharging the follow-up requires an honest actual-retirement receipt, not an erased note.
    if (after?.state !== 'retired' || after.worktreePath !== before?.worktreePath ||
        !readStringValue(after.worktreePath) || existsSync(readStringValue(after.worktreePath)!)) fail('follow-up remains until the same source is actually retired')
    return
  }
  if (input.currentStatus !== 'tested' || !['tested', 'done'].includes(input.nextStatus)) fail('is approved only after QA on a tested task')
  if (input.nextMetadata?.worktreePath !== input.sourceMetadata?.worktreePath ||
      JSON.stringify(record(input.nextMetadata?.evidence)) !== JSON.stringify(record(input.sourceMetadata?.evidence))) fail('cannot replace the original task source evidence in its approval write')
  const problems = [...deliveryGateShapeProblems('cleanup', after, '', undefined, actor!.id), ...retainedSourceProblems(after, input)]
  if (problems.length) fail(problems.join('; '))
  return shared ? after : undefined
}
