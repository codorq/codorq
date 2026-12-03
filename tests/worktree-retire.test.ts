import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import {
  defaultWorktreeRetireRunners,
  planWorktreeRetire,
  removeRetiredWorktree,
  retireTaskWorktree,
  type RetireTaskWorktreeDeps,
  type WorktreeRetireRunners
} from '../src/core/worktree-retire.js'
import { resolveWorkspaceWorkRoots } from '../src/core/workspace-work-roots.js'

// Two linked worktrees of the same agent, one per task, each on its own retained branch.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codorq-retire-'))
  const repo = join(root, 'repo')
  const baseDir = join(root, 'worktrees')
  mkdirSync(repo)
  mkdirSync(join(baseDir, 'ws-1'), { recursive: true })
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'test@example.invalid')
  git(repo, 'config', 'user.name', 'Test')
  writeFileSync(join(repo, 'a.txt'), 'a')
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'base')
  const tree = (name: string, branch: string) => {
    const path = join(baseDir, 'ws-1', name)
    git(repo, 'worktree', 'add', '-q', '-b', branch, path)
    writeFileSync(join(path, `${name}.txt`), name)
    git(path, 'add', '.'); git(path, 'commit', '-q', '-m', `${name} work`)
    return { path, head: git(path, 'rev-parse', 'HEAD'), branch }
  }
  const task = tree('agent-1-task', 'feat/task')
  const other = tree('agent-1-other', 'feat/other')
  return { root, repo, baseDir, task, other, git, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

type Fixture = ReturnType<typeof fixture>

const idle: WorktreeRetireRunners = { ...defaultWorktreeRetireRunners, processCwds: () => [] }
const planInput = (f: Fixture, overrides: Record<string, string> = {}) => ({
  worktreePath: f.task.path, baseDir: f.baseDir, workspaceId: 'ws-1', agentId: 'agent-1', taskStatus: 'tested',
  candidateCommit: f.task.head, candidateBranch: f.task.branch, workspaceRepositoryPath: f.repo, recordedWorktreePath: f.task.path, ...overrides
})

function withFixture(fn: (f: Fixture) => void | Promise<void>) {
  return async () => {
    const f = fixture()
    try {
      await fn(f)
    } finally {
      f.cleanup()
    }
  }
}

test('a clean owned tested worktree on the accepted candidate is retired with a non-force remove and its branch kept', withFixture((f) => {
  const planned = planWorktreeRetire(planInput(f), idle)
  assert.equal(planned.ok, true, JSON.stringify(planned))
  if (!planned.ok) return
  assert.deepEqual(planned.plan.retainedRefs, ['refs/heads/feat/task'])
  removeRetiredWorktree(planned.plan, idle)
  assert.equal(existsSync(f.task.path), false)
  assert.ok(f.git(f.repo, 'rev-parse', '--verify', 'feat/task'), 'the branch is retained')
}))

test('unsafe worktrees are refused without changing anything', withFixture((f) => {
  const problems = (overrides: Record<string, string>, runners = idle) => {
    const planned = planWorktreeRetire(planInput(f, overrides), runners)
    return planned.ok ? [] : planned.problems
  }
  assert.ok(problems({ taskStatus: 'qa_in_progress' }).some((p) => p.includes('not tested')))
  assert.ok(problems({ agentId: 'agent-2' }).some((p) => p.includes('is not owned by agent-2')))
  assert.ok(problems({ worktreePath: f.repo }).some((p) => p.includes('is not owned') || p.includes('main checkout')))
  // Finding 7665fe49: the same agent's tree of another task is not this task's candidate.
  assert.ok(problems({ worktreePath: f.other.path }).some((p) => p.includes("is not the task's accepted candidate")))
  assert.ok(problems({ candidateBranch: 'feat/other' }).some((p) => p.includes('does not point at the worktree HEAD')))
  const link = join(f.baseDir, 'ws-1', 'agent-1-link')
  symlinkSync(f.task.path, link)
  assert.ok(problems({ worktreePath: link }).some((p) => p.includes('not a symlink')))
  const busy: WorktreeRetireRunners = { ...defaultWorktreeRetireRunners, processCwds: () => [join(realpathSync(f.task.path), 'src')] }
  assert.ok(problems({}, busy).some((p) => p.includes('process is still running')))
  const blind: WorktreeRetireRunners = { ...defaultWorktreeRetireRunners, processCwds: () => { throw new Error('cannot inspect every process working directory (lsof failed or was incomplete)') } }
  assert.ok(problems({}, blind).some((p) => p.includes('cannot inspect')))
  writeFileSync(join(f.task.path, 'dirty.txt'), 'x')
  assert.ok(problems({}).some((p) => p.includes('uncommitted or untracked')))
  rmSync(join(f.task.path, 'dirty.txt'))
  assert.equal(existsSync(f.task.path), true, 'refusals never remove the worktree')
}))

function taskDeps(f: Fixture, overrides: Partial<{ noLane: boolean; assigned: string; status: string; agentStatus: string; failWrite: boolean; sharingBranch: boolean; reassignAfterRetiring: boolean }> = {}) {
  const writes: Array<Record<string, unknown>> = []
  const task = {
    id: 'task-1',
    status: overrides.status ?? 'tested',
    metadata: {
      workspaceId: 'ws-1',
      worktreePath: f.task.path,
      assignedAgentId: overrides.assigned ?? 'agent-1',
      integrationLane: overrides.noLane ? undefined : { holderAgentId: 'agent-1', claimedAt: '2026-10-05T00:00:00.000Z' } as Record<string, unknown> | undefined,
      acceptedCandidate: { commit: f.task.head, branch: f.task.branch, qaResultId: 'qa-1' },
      evidence: { commit: f.task.head, branch: f.task.branch },
      deliveryReceipt: { candidate: { commit: f.task.head } } as Record<string, unknown>
    }
  }
  const workspace = { primaryPath: f.repo }
  const deps: RetireTaskWorktreeDeps = {
    getWorkspaceByIdAsync: async () => workspace,
    getTaskByIdAsync: async () => task,
    getAgentInstanceByIdAsync: async (id) => ({ id, workspaceId: 'ws-1', status: overrides.agentStatus ?? 'active' }),
    getTaskGraphAsync: async () => ({
      tasks: [task, ...(overrides.sharingBranch ? [{ id: 'task-2', status: 'ready_for_qa', metadata: { evidence: { branch: f.task.branch } } }] : [])]
    }),
    updateTaskAsync: async (input) => {
      if (overrides.failWrite) throw new Error('requires integration owner')
      const metadata = (input as { metadata: Record<string, unknown> }).metadata
      writes.push(metadata.deliveryReceipt as Record<string, unknown>)
      task.metadata.deliveryReceipt = metadata.deliveryReceipt as Record<string, unknown>
      if (overrides.reassignAfterRetiring) task.metadata.assignedAgentId = 'agent-2'
      return task
    }
  }
  return { deps, writes, task, workspace }
}

const retireInput = (f: Fixture, agentId = 'agent-1') => ({
  workspaceId: 'ws-1', taskId: 'task-1', agentId, worktreePath: f.task.path, baseDir: f.baseDir, namespace: 'work'
})

test('only the integration lane holder retires the tree, and every refusal happens before removal', withFixture(async (f) => {
  for (const [label, overrides, agentId] of [
    ['forged agent', {}, 'agent-2'],
    ['task holds no integration lane', { noLane: true }, 'agent-1'],
    ['owner reassigned', { assigned: 'agent-2' }, 'agent-1'],
    ['inactive agent', { agentStatus: 'expired' }, 'agent-1'],
    ['branch still under review', { sharingBranch: true }, 'agent-1']
  ] as const) {
    const { deps, writes } = taskDeps(f, overrides)
    const result = await retireTaskWorktree(deps, retireInput(f, agentId), idle)
    assert.equal(result.ok, false, label)
    assert.equal(writes.length, 0, `${label}: no receipt written`)
    assert.equal(existsSync(f.task.path), true, `${label}: the tree is kept`)
  }
  const refusedReceipt = taskDeps(f, { failWrite: true })
  await assert.rejects(retireTaskWorktree(refusedReceipt.deps, retireInput(f), idle), /requires integration owner/)
  assert.equal(existsSync(f.task.path), true, 'a refused receipt write happens before any removal')
}))

test("another task's tree is refused even when it sits on the accepted commit", withFixture(async (f) => {
  // Finding 7665fe49 (reviewer probe): task B's tree on feat/other reset to task A's accepted commit.
  f.git(f.other.path, 'reset', '-q', '--hard', f.task.head)
  const planned = planWorktreeRetire(planInput(f, { worktreePath: f.other.path }), idle)
  assert.equal(planned.ok, false)
  assert.ok(!planned.ok && planned.problems.some((p) => p.includes("not the task's branch refs/heads/feat/task")))
  const { deps } = taskDeps(f)
  const dryRun = await retireTaskWorktree(deps, { ...retireInput(f), worktreePath: f.other.path, dryRun: true }, idle)
  assert.equal(dryRun.ok, false, JSON.stringify(dryRun))
  f.git(f.task.path, 'checkout', '-q', '--detach')
  assert.ok(planWorktreeRetire(planInput(f), idle).ok === false, 'a detached tree is not the task branch either')
  assert.equal(existsSync(f.other.path), true)
}))

test('a reassignment after the retiring receipt stops the removal', withFixture(async (f) => {
  const { deps, writes } = taskDeps(f, { reassignAfterRetiring: true })
  const result = await retireTaskWorktree(deps, retireInput(f), idle)
  assert.equal(result.ok, false)
  assert.deepEqual(writes.map((receipt) => (receipt.cleanup as Record<string, unknown>).state), ['retiring', 'retire_refused'])
  assert.equal(existsSync(f.task.path), true, 'ownership is re-read before removal')
}))

test('the plan is revalidated after the retiring receipt and the outcome is recorded', withFixture(async (f) => {
  let calls = 0
  const changing: WorktreeRetireRunners = { ...defaultWorktreeRetireRunners, processCwds: () => (++calls > 1 ? [realpathSync(f.task.path)] : []) }
  const late = taskDeps(f)
  const refused = await retireTaskWorktree(late.deps, retireInput(f), changing)
  assert.equal(refused.ok, false)
  assert.deepEqual(late.writes.map((receipt) => (receipt.cleanup as Record<string, unknown>).state), ['retiring', 'retire_refused'])
  assert.equal(existsSync(f.task.path), true, 'a process that appeared after the plan stops the removal')

  const ok = taskDeps(f)
  const retired = await retireTaskWorktree(ok.deps, retireInput(f), idle)
  assert.equal(retired.ok, true, JSON.stringify(retired))
  assert.deepEqual(ok.writes.map((receipt) => (receipt.cleanup as Record<string, unknown>).state), ['retiring', 'retired'])
  assert.deepEqual((ok.writes[1].candidate as Record<string, unknown>), { commit: f.task.head }, 'the rest of the receipt is carried over')
  assert.equal(existsSync(f.task.path), false)
  assert.ok(f.git(f.repo, 'rev-parse', '--verify', f.task.branch), 'the branch is retained')
}))

function foreignTree(f: Fixture) {
  const repo = join(f.root, 'foreign-repo')
  const path = join(f.baseDir, 'ws-1', 'agent-1-foreign-task')
  execFileSync('git', ['clone', '--no-hardlinks', '-q', f.repo, repo])
  f.git(repo, 'worktree', 'add', '-q', '-b', f.task.branch, path, `origin/${f.task.branch}`)
  assert.equal(f.git(path, 'rev-parse', 'HEAD'), f.task.head)
  assert.equal(f.git(path, 'symbolic-ref', '--short', 'HEAD'), f.task.branch)
  return { repo, path }
}

test('same-branch same-OID foreign clone is refused even when the task records its path', withFixture(async (f) => {
  const foreign = foreignTree(f)
  const owned = taskDeps(f)
  owned.task.metadata.worktreePath = foreign.path
  const result = await retireTaskWorktree(owned.deps, { ...retireInput(f), worktreePath: foreign.path }, idle)
  assert.equal(result.ok, false)
  assert.ok(!result.ok && result.problems.some((p) => p.includes('foreign repository')))
  assert.equal(owned.writes.length, 0)
  assert.ok(existsSync(foreign.path))
  assert.ok(existsSync(f.task.path))
}))

test('missing durable path or workspace repository fails closed before a receipt', withFixture(async (f) => {
  for (const missing of ['path', 'repository']) {
    const owned = taskDeps(f)
    if (missing === 'path') owned.task.metadata.worktreePath = ''
    else owned.workspace.primaryPath = ''
    const result = await retireTaskWorktree(owned.deps, retireInput(f), idle)
    assert.equal(result.ok, false)
    assert.equal(owned.writes.length, 0)
    assert.ok(existsSync(f.task.path))
  }
  const owned = taskDeps(f)
  owned.task.metadata.worktreePath = f.other.path
  const result = await retireTaskWorktree(owned.deps, retireInput(f), idle)
  assert.ok(!result.ok && result.problems.some((p) => p.includes('durable task worktree path')))
}))

test('repository replacement after the retiring receipt cannot substitute a foreign clone', withFixture(async (f) => {
  const foreign = foreignTree(f)
  const owned = taskDeps(f)
  const update = owned.deps.updateTaskAsync
  owned.deps.updateTaskAsync = async (input) => {
    const result = await update(input)
    owned.workspace.primaryPath = foreign.repo
    return result
  }
  const result = await retireTaskWorktree(owned.deps, retireInput(f), idle)
  assert.equal(result.ok, false)
  assert.deepEqual(owned.writes.map((receipt) => (receipt.cleanup as Record<string, unknown>).state), ['retiring', 'retire_refused'])
  assert.ok(existsSync(f.task.path))
  assert.ok(existsSync(foreign.path))
}))

// Task f539afd5: a second, independent repository the workspace explicitly registers. Its task
// worktree lives in the same primary-based worktree root but in the secondary common Git store.
function secondaryTree(f: Fixture, path = join(f.baseDir, 'ws-1', 'agent-1-secondary')) {
  const repo = join(f.root, 'nested', 'secondary-repo')
  mkdirSync(repo, { recursive: true })
  f.git(repo, 'init', '-q', '-b', 'main')
  f.git(repo, 'config', 'user.email', 'test@example.invalid')
  f.git(repo, 'config', 'user.name', 'Test')
  writeFileSync(join(repo, 'b.txt'), 'b')
  f.git(repo, 'add', '.'); f.git(repo, 'commit', '-q', '-m', 'secondary base')
  f.git(repo, 'worktree', 'add', '-q', '-b', 'feat/secondary', path)
  writeFileSync(join(path, 'secondary.txt'), 'secondary')
  f.git(path, 'add', '.'); f.git(path, 'commit', '-q', '-m', 'secondary work')
  return { repo, path, head: f.git(path, 'rev-parse', 'HEAD'), branch: 'feat/secondary' }
}

function secondaryTaskDeps(f: Fixture, secondary: ReturnType<typeof secondaryTree>, registered: boolean) {
  const owned = taskDeps(f)
  owned.task.metadata.worktreePath = secondary.path
  owned.task.metadata.acceptedCandidate = { commit: secondary.head, branch: secondary.branch, qaResultId: 'qa-1' }
  owned.task.metadata.evidence = { commit: secondary.head, branch: secondary.branch, repo: secondary.repo } as typeof owned.task.metadata.evidence
  const workspace = owned.workspace as { primaryPath: string; paths?: string[] }
  workspace.paths = registered ? [f.repo, secondary.repo] : [f.repo]
  return { ...owned, workspace }
}

test('a worktree of an explicitly registered secondary repository is retired in that repository', withFixture(async (f) => {
  const secondary = secondaryTree(f)
  const planned = planWorktreeRetire(planInput(f, {
    worktreePath: secondary.path, recordedWorktreePath: secondary.path, candidateCommit: secondary.head, candidateBranch: secondary.branch
  }), idle)
  assert.ok(!planned.ok && planned.problems.some((p) => p.includes('foreign repository')), 'without registrations only the primary is trusted')

  const owned = secondaryTaskDeps(f, secondary, true)
  const dryRun = await retireTaskWorktree(owned.deps, { ...retireInput(f), worktreePath: secondary.path, dryRun: true }, idle)
  assert.equal(dryRun.ok, true, JSON.stringify(dryRun))
  assert.ok(dryRun.ok && dryRun.plan.repoDir === realpathSync(secondary.repo))
  assert.ok(dryRun.ok && dryRun.plan.commonGitDir === realpathSync(join(secondary.repo, '.git')))
  assert.equal(owned.writes.length, 0)

  const retired = await retireTaskWorktree(owned.deps, { ...retireInput(f), worktreePath: secondary.path }, idle)
  assert.equal(retired.ok, true, JSON.stringify(retired))
  assert.deepEqual(owned.writes.map((receipt) => (receipt.cleanup as Record<string, unknown>).state), ['retiring', 'retired'])
  assert.equal(existsSync(secondary.path), false)
  assert.equal(f.git(secondary.repo, 'rev-parse', '--verify', secondary.branch), secondary.head, 'the branch is retained in the secondary repository')
  assert.equal(f.git(secondary.repo, 'worktree', 'list', '--porcelain').includes('agent-1-secondary'), false, 'the registration is gone')
  assert.ok(existsSync(f.task.path), 'the primary repository trees are untouched')
}))

test('an unregistered repository is refused even with matching branch, commit and evidence.repo', withFixture(async (f) => {
  const secondary = secondaryTree(f)
  const owned = secondaryTaskDeps(f, secondary, false)
  const result = await retireTaskWorktree(owned.deps, { ...retireInput(f), worktreePath: secondary.path }, idle)
  assert.equal(result.ok, false)
  assert.ok(!result.ok && result.problems.some((p) => p.includes('foreign repository')), JSON.stringify(result))
  assert.equal(owned.writes.length, 0)
  assert.ok(existsSync(secondary.path))

  // A registered enclosing prefix, a missing path or a relative path creates no trust.
  for (const paths of [[f.repo, join(f.root, 'nested')], [f.repo, join(secondary.repo, 'missing')], [f.repo, join('nested', 'secondary-repo')], [f.repo, f.root]]) {
    owned.workspace.paths = paths
    const refused = await retireTaskWorktree(owned.deps, { ...retireInput(f), worktreePath: secondary.path, dryRun: true }, idle)
    assert.equal(refused.ok, false, JSON.stringify(paths))
  }
  assert.ok(existsSync(secondary.path))
}))

test('primary worktrees keep primary selection when secondary repositories are registered', withFixture(async (f) => {
  const secondary = secondaryTree(f)
  const foreign = foreignTree(f)
  const owned = taskDeps(f)
  ;(owned.workspace as { paths?: string[] }).paths = [secondary.repo, foreign.repo, f.repo]
  const dryRun = await retireTaskWorktree(owned.deps, { ...retireInput(f), dryRun: true }, idle)
  assert.equal(dryRun.ok, true, JSON.stringify(dryRun))
  assert.ok(dryRun.ok && dryRun.plan.repoDir === realpathSync(f.repo))
  assert.ok(dryRun.ok && dryRun.plan.commonGitDir === realpathSync(join(f.repo, '.git')))

  // A registered repository's own checkout is still not a linked task worktree.
  owned.task.metadata.worktreePath = foreign.repo
  const shared = await retireTaskWorktree(owned.deps, { ...retireInput(f), worktreePath: foreign.repo, dryRun: true }, idle)
  assert.ok(!shared.ok && shared.problems.some((p) => p.includes('main checkout')), JSON.stringify(shared))
  assert.ok(existsSync(foreign.repo))
}))

test('relative evidence paths of a secondary worktree resolve against the primary repository', withFixture(async (f) => {
  const roots = resolveWorkspaceWorkRoots({ id: 'ws-1', primaryPath: f.repo })
  const nested = join(roots.worktreesDir, 'agent-1', 'compose-older', 'source')
  mkdirSync(join(roots.worktreesDir, 'agent-1', 'compose-older'), { recursive: true })
  const secondary = secondaryTree(f, nested)
  const input = {
    worktreePath: nested, workRoots: roots, workspaceId: 'ws-1', agentId: 'agent-1', taskId: 'task-1', taskStatus: 'tested',
    candidateCommit: secondary.head, candidateBranch: secondary.branch, workspaceRepositoryPath: f.repo, recordedWorktreePath: nested,
    registeredRepositoryPaths: [f.repo, secondary.repo]
  }
  const relative = join('.worktrees', 'agent-1', 'compose-older', 'source')
  const admitted = planWorktreeRetire({ ...input, evidenceWorktreePath: relative }, idle)
  assert.equal(admitted.ok, true, JSON.stringify(admitted))
  assert.ok(admitted.ok && admitted.plan.repoDir === realpathSync(secondary.repo))
  // The same tree named relative to the secondary repository does not resolve from the primary.
  const secondaryRelative = join('..', '..', 'repo', relative)
  assert.equal(realpathSync(join(secondary.repo, secondaryRelative)), realpathSync(nested))
  const viaSecondary = planWorktreeRetire({ ...input, evidenceWorktreePath: secondaryRelative }, idle)
  assert.equal(viaSecondary.ok, false)
  assert.ok(!viaSecondary.ok && viaSecondary.problems.some((p) => p.includes('is not owned by agent-1')))
  assert.equal(planWorktreeRetire({ ...input, evidenceWorktreePath: undefined }, idle).ok, false, 'the nested older layout still needs task evidence')
  assert.ok(existsSync(nested))
}))

test('removing the secondary registration after the retiring receipt stops the removal', withFixture(async (f) => {
  const secondary = secondaryTree(f)
  const owned = secondaryTaskDeps(f, secondary, true)
  const update = owned.deps.updateTaskAsync
  owned.deps.updateTaskAsync = async (input) => {
    const result = await update(input)
    owned.workspace.paths = [f.repo]
    return result
  }
  const result = await retireTaskWorktree(owned.deps, { ...retireInput(f), worktreePath: secondary.path }, idle)
  assert.equal(result.ok, false)
  assert.ok(!result.ok && result.problems.some((p) => p.includes('foreign repository')), JSON.stringify(result))
  assert.deepEqual(owned.writes.map((receipt) => (receipt.cleanup as Record<string, unknown>).state), ['retiring', 'retire_refused'])
  assert.ok(existsSync(secondary.path))
}))

test('relative recordedWorktreePath resolves against workspaceRepositoryPath when cwd is outside repository', withFixture(async (f) => {
  const relativeRecorded = relative(f.repo, f.task.path)
  const input = planInput(f, { recordedWorktreePath: relativeRecorded })
  const originalCwd = process.cwd()
  const outsideDir = mkdtempSync(join(tmpdir(), 'codorq-outside-cwd-'))
  try {
    process.chdir(f.repo)
    const planFromRepo = planWorktreeRetire(input, idle)
    assert.equal(planFromRepo.ok, true, JSON.stringify(planFromRepo))

    process.chdir(outsideDir)
    const planFromOutside = planWorktreeRetire(input, idle)
    assert.equal(planFromOutside.ok, true, JSON.stringify(planFromOutside))
    assert.deepEqual(planFromOutside, planFromRepo)

    const owned = taskDeps(f)
    owned.task.metadata.worktreePath = relativeRecorded
    const dryRunOutside = await retireTaskWorktree(owned.deps, { ...retireInput(f), dryRun: true }, idle)
    assert.equal(dryRunOutside.ok, true, JSON.stringify(dryRunOutside))
    assert.deepEqual(dryRunOutside.plan, planFromRepo.plan)
  } finally {
    process.chdir(originalCwd)
    rmSync(outsideDir, { recursive: true, force: true })
  }
}))
