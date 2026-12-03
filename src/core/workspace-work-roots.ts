import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Where agent worktrees and validation evidence live for one workspace (task f1e3755e). Paths are
// derived from the registered workspace, never from the caller's cwd, so they stay inside the root
// the operator granted the client: a configured workspace container (`repo/`, `worktrees/`,
// `evidence/`), or, for existing layouts, ignored `.worktrees/` and `.evidence/` in the project.

export type WorkspaceWorkLayout = 'container' | 'project-local' | 'override'

export interface WorkspaceWorkRoots {
  layout: WorkspaceWorkLayout
  root: string
  repoPath: string
  worktreesDir: string
  evidenceDir: string
}

export const PROJECT_LOCAL_WORKTREES_DIR = '.worktrees'
export const PROJECT_LOCAL_EVIDENCE_DIR = '.evidence'
// The per-agent worktree a runtime provisions at registration, beside that agent's task worktrees.
export const AGENT_DEFAULT_WORKTREE_NAME = 'default'

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export class WorkspaceWorkPathError extends Error {
  constructor(readonly code: 'unsafe_path_segment' | 'path_outside_root' | 'container_does_not_contain_repo' | 'workspace_has_no_primary_path', message: string) {
    super(message)
  }
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function resolveWorkspaceWorkRoots(
  workspace: { id: string; primaryPath?: string | null; metadata?: Record<string, unknown> | null },
  overrides: { worktreesDir?: string; evidenceDir?: string } = {}
): WorkspaceWorkRoots {
  const repoPath = workspace.primaryPath ? resolve(workspace.primaryPath) : ''
  if (!repoPath) {
    throw new WorkspaceWorkPathError('workspace_has_no_primary_path', `workspace ${workspace.id} has no registered primary path`)
  }
  const container = typeof workspace.metadata?.workspaceContainer === 'string' ? workspace.metadata.workspaceContainer.trim() : ''
  let roots: WorkspaceWorkRoots
  if (container) {
    const containerRoot = resolve(container)
    if (!isWithin(physicalPath(containerRoot), physicalPath(repoPath))) {
      throw new WorkspaceWorkPathError('container_does_not_contain_repo', `workspace container ${containerRoot} does not contain the repository ${repoPath}`)
    }
    roots = { layout: 'container', root: containerRoot, repoPath, worktreesDir: join(containerRoot, 'worktrees'), evidenceDir: join(containerRoot, 'evidence') }
  } else {
    roots = {
      layout: 'project-local',
      root: repoPath,
      repoPath,
      worktreesDir: join(repoPath, PROJECT_LOCAL_WORKTREES_DIR),
      evidenceDir: join(repoPath, PROJECT_LOCAL_EVIDENCE_DIR)
    }
  }
  if (overrides.worktreesDir || overrides.evidenceDir) {
    roots = {
      ...roots,
      layout: 'override',
      worktreesDir: overrides.worktreesDir ? resolve(overrides.worktreesDir) : roots.worktreesDir,
      evidenceDir: overrides.evidenceDir ? resolve(overrides.evidenceDir) : roots.evidenceDir
    }
  }
  return roots
}

function assertSegment(label: string, value: string): void {
  if (!SAFE_SEGMENT.test(value) || value === '.' || value === '..') {
    throw new WorkspaceWorkPathError('unsafe_path_segment', `${label} '${value}' is not a safe path segment`)
  }
}

// Where a path lands on disk: the real path of its deepest existing ancestor plus the components
// that do not exist yet. Symlinks anywhere in the existing part are therefore followed.
function physicalPath(path: string): string {
  let existing = resolve(path)
  while (!existsSync(existing)) existing = dirname(existing)
  return join(realpathSync(existing), relative(existing, resolve(path)))
}

// Containment is checked on physical paths, not on the joined string: a symlinked worktree or
// evidence directory (or any component below the root) that points elsewhere, including at an
// ancestor of the root, is refused. An explicit override directory is its own permitted root.
function assertContained(roots: WorkspaceWorkRoots, base: string, path: string): string {
  const resolved = resolve(path)
  if (!isWithin(resolve(base), resolved)) {
    throw new WorkspaceWorkPathError('path_outside_root', `${resolved} is outside ${base}`)
  }
  const permitted = physicalPath(roots.layout === 'override' ? base : roots.root)
  const destination = physicalPath(resolved)
  if (!isWithin(permitted, destination)) {
    throw new WorkspaceWorkPathError('path_outside_root', `${resolved} resolves to ${destination}, outside ${permitted}`)
  }
  return resolved
}

export function taskWorktreePath(roots: WorkspaceWorkRoots, agentId: string, taskId: string): string {
  assertSegment('agentId', agentId)
  assertSegment('taskId', taskId)
  return assertContained(roots, roots.worktreesDir, join(roots.worktreesDir, agentId, taskId))
}

export function taskEvidencePath(roots: WorkspaceWorkRoots, agentId: string, taskId: string, runId: string): string {
  assertSegment('agentId', agentId)
  assertSegment('taskId', taskId)
  assertSegment('runId', runId)
  return assertContained(roots, roots.evidenceDir, join(roots.evidenceDir, agentId, taskId, runId))
}

/**
 * `<worktrees>/<agentId>/<taskDir>`, or one level inside a task directory that names this task
 * (`<agentId>/<taskId or its 8+ character prefix>/source`, task a5487ef5). No deeper descendant
 * and no other task's directory qualifies. A historical nested tree whose directory names its
 * input composition instead of the task (task 84904fcf) qualifies only when `recordedByTask` says
 * the task's own implementation evidence recorded exactly this tree; it is still the actor's own
 * directory and exactly one level deep.
 */
export function isAgentOwnedTaskWorktree(roots: WorkspaceWorkRoots, agentId: string, worktreeRealPath: string, taskId?: string, recordedByTask = false): boolean {
  const worktreesDir = physicalPath(roots.worktreesDir)
  if (roots.layout !== 'override' && !isWithin(physicalPath(roots.root), worktreesDir)) return false
  const agentDir = join(worktreesDir, agentId)
  if (!worktreeRealPath.startsWith(`${agentDir}${sep}`)) return false
  const segments = worktreeRealPath.slice(agentDir.length + 1).split(sep)
  if (segments.length === 1) return Boolean(segments[0])
  const [taskDir, leaf] = segments
  return segments.length === 2 && Boolean(taskId && taskDir && leaf) &&
    (taskDir === taskId || (taskDir.length >= 8 && taskId!.startsWith(taskDir)) || recordedByTask)
}

// Reserves a fresh evidence run directory. Parents are created first; the run directory itself is
// created with a single non-recursive mkdir, which fails atomically when it already exists, so two
// concurrent callers can never both own the same run. Containment is re-checked once the parents
// exist, because a parent may have been replaced by a symlink in between.
export function reserveTaskEvidenceRun(
  roots: WorkspaceWorkRoots,
  agentId: string,
  taskId: string,
  runId: string
): { ok: true; path: string } | { ok: false; code: 'evidence_run_exists'; path: string } {
  const path = taskEvidencePath(roots, agentId, taskId, runId)
  mkdirSync(dirname(path), { recursive: true })
  taskEvidencePath(roots, agentId, taskId, runId)
  try {
    mkdirSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, code: 'evidence_run_exists', path }
    throw error
  }
  return { ok: true, path }
}
