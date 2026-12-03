process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  isAgentOwnedTaskWorktree,
  reserveTaskEvidenceRun,
  resolveWorkspaceWorkRoots,
  taskEvidencePath,
  taskWorktreePath,
  WorkspaceWorkPathError
} from '../src/core/workspace-work-roots.js'
import { createTaskWorktree, ensureProjectLocalIgnored } from '../src/git-worktree.js'
import { planWorktreeRetire, retireTaskWorktree, type RetireTaskWorktreeDeps } from '../src/core/worktree-retire.js'

// Task f1e3755e: worktrees and evidence resolve inside the workspace's permitted root — a configured
// container or ignored project-local directories — never from cwd or a fixed home directory.

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

function initRepo(path: string): string {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-q', '-b', 'main')
  git(path, 'config', 'user.email', 'fixture@example.com')
  git(path, 'config', 'user.name', 'Fixture')
  writeFileSync(join(path, 'README.md'), 'fixture\n')
  git(path, 'add', 'README.md')
  git(path, 'commit', '-q', '-m', 'init')
  return realpathSync(path)
}

function withTemp(run: (root: string) => void | Promise<void>) {
  return async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-work-roots-')))
    try {
      await run(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

const codeOf = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof WorkspaceWorkPathError, String(error))
    return error.code
  }
  assert.fail('expected a WorkspaceWorkPathError')
}

test('a configured container keeps repo, worktrees and evidence side by side', withTemp((root) => {
  const container = join(root, 'acme')
  const repo = initRepo(join(container, 'repo'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo, metadata: { workspaceContainer: container } })
  assert.equal(roots.layout, 'container')
  assert.equal(roots.worktreesDir, join(container, 'worktrees'))
  assert.equal(roots.evidenceDir, join(container, 'evidence'))
  assert.equal(taskWorktreePath(roots, 'agent-1', 'task-a'), join(container, 'worktrees', 'agent-1', 'task-a'))
  assert.equal(taskEvidencePath(roots, 'agent-1', 'task-a', 'run-1'), join(container, 'evidence', 'agent-1', 'task-a', 'run-1'))
}))

test('a container that does not contain the repository is refused', withTemp((root) => {
  const repo = initRepo(join(root, 'repo'))
  mkdirSync(join(root, 'elsewhere'))
  assert.equal(
    codeOf(() => resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo, metadata: { workspaceContainer: join(root, 'elsewhere') } })),
    'container_does_not_contain_repo'
  )
}))

test('without a container the project-local fallback is used, independent of cwd', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const unrelated = join(root, 'unrelated')
  mkdirSync(unrelated)
  const before = process.cwd()
  process.chdir(unrelated)
  try {
    const roots = resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo, metadata: {} })
    assert.equal(roots.layout, 'project-local')
    assert.equal(roots.worktreesDir, join(repo, '.worktrees'))
    assert.equal(roots.evidenceDir, join(repo, '.evidence'))
    assert.ok(!taskWorktreePath(roots, 'agent-1', 'task-a').startsWith(resolve(unrelated)))
  } finally {
    process.chdir(before)
  }
  assert.equal(codeOf(() => resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: '' })), 'workspace_has_no_primary_path')
}))

test('explicit overrides win and remain their own permitted root', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const override = join(root, 'custom-wt')
  const roots = resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo }, { worktreesDir: override })
  assert.equal(roots.layout, 'override')
  assert.equal(taskWorktreePath(roots, 'agent-1', 'task-a'), join(override, 'agent-1', 'task-a'))
  assert.equal(roots.evidenceDir, join(repo, '.evidence'), 'only the overridden root changes')
}))

test('agent, task and run paths are distinct for every combination', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo })
  const paths = new Set<string>()
  for (const agent of ['agent-1', 'agent-2']) {
    for (const task of ['task-a', 'task-b']) {
      paths.add(taskWorktreePath(roots, agent, task))
      for (const run of ['run-1', 'run-2']) paths.add(taskEvidencePath(roots, agent, task, run))
    }
  }
  assert.equal(paths.size, 4 + 8)
}))

test('traversal, separators and symlink escapes are refused', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo })
  for (const bad of ['..', '.', '../escape', 'a/b', '/abs', '', '.hidden', 'x'.repeat(200)]) {
    assert.equal(codeOf(() => taskWorktreePath(roots, 'agent-1', bad)), 'unsafe_path_segment', `task '${bad}'`)
    assert.equal(codeOf(() => taskWorktreePath(roots, bad, 'task-a')), 'unsafe_path_segment', `agent '${bad}'`)
    assert.equal(codeOf(() => taskEvidencePath(roots, 'agent-1', 'task-a', bad)), 'unsafe_path_segment', `run '${bad}'`)
  }
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(repo, '.worktrees'))
  assert.equal(codeOf(() => taskWorktreePath(roots, 'agent-1', 'task-a')), 'path_outside_root', 'symlinked worktree root escapes')
  mkdirSync(join(repo, '.evidence', 'agent-1'), { recursive: true })
  symlinkSync(outside, join(repo, '.evidence', 'agent-1', 'task-a'))
  assert.equal(codeOf(() => taskEvidencePath(roots, 'agent-1', 'task-a', 'run-1')), 'path_outside_root', 'symlinked task directory escapes')
}))

test('symlinks pointing at an ancestor of the permitted root are refused at every position, in both layouts', withTemp((root) => {
  const layouts = [
    (() => {
      const repo = initRepo(join(root, 'local', 'project'))
      return { name: 'project-local', base: repo, roots: resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo }) }
    })(),
    (() => {
      const container = join(root, 'boxed', 'acme')
      const repo = initRepo(join(container, 'repo'))
      return { name: 'container', base: container, roots: resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo, metadata: { workspaceContainer: container } }) }
    })()
  ]
  for (const layout of layouts) {
    const parent = resolve(layout.base, '..')
    const before = new Set(execFileSync('find', [parent, '-maxdepth', '1'], { encoding: 'utf8' }).split('\n'))
    const cases: Array<{ link: string; target: () => string }> = [
      { link: layout.roots.worktreesDir, target: () => taskWorktreePath(layout.roots, 'agent-1', 'task-a') },
      { link: layout.roots.evidenceDir, target: () => taskEvidencePath(layout.roots, 'agent-1', 'task-a', 'run-1') },
      { link: join(layout.roots.worktreesDir, 'agent-2'), target: () => taskWorktreePath(layout.roots, 'agent-2', 'task-a') },
      { link: join(layout.roots.evidenceDir, 'agent-2', 'task-b'), target: () => taskEvidencePath(layout.roots, 'agent-2', 'task-b', 'run-1') },
      { link: join(layout.roots.evidenceDir, 'agent-3', 'task-c', 'run-9'), target: () => taskEvidencePath(layout.roots, 'agent-3', 'task-c', 'run-9') }
    ]
    for (const { link, target } of cases) {
      rmSync(link, { recursive: true, force: true })
      mkdirSync(resolve(link, '..'), { recursive: true })
      symlinkSync(parent, link)
      assert.equal(codeOf(target), 'path_outside_root', `${layout.name}: ${link} -> ancestor ${parent}`)
      rmSync(link)
    }
    rmSync(layout.roots.worktreesDir, { recursive: true, force: true })
    symlinkSync(parent, layout.roots.worktreesDir)
    const escaped = join(parent, 'agent-1', 'task-a')
    assert.equal(codeOf(() => taskWorktreePath(layout.roots, 'agent-1', 'task-a')), 'path_outside_root')
    mkdirSync(escaped, { recursive: true })
    assert.equal(isAgentOwnedTaskWorktree(layout.roots, 'agent-1', realpathSync(escaped)), false, `${layout.name}: ownership through an escaping worktree root is refused`)
    rmSync(join(parent, 'agent-1'), { recursive: true, force: true })
    rmSync(layout.roots.worktreesDir)
    const after = new Set(execFileSync('find', [parent, '-maxdepth', '1'], { encoding: 'utf8' }).split('\n'))
    assert.deepEqual([...after].filter((entry) => !before.has(entry)), [], `${layout.name}: nothing was created outside the permitted root`)
  }
}))

test('CLI refuses an ancestor symlink before creating anything outside the workspace root', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const dataDir = join(root, 'data')
  assert.equal(cli(dataDir, root, 'workspace-upsert', '--id', 'ws-esc', '--title', 'Esc', '--path', repo, '--primary-path', repo).status, 0)
  symlinkSync(root, join(repo, '.worktrees'))
  symlinkSync(root, join(repo, '.evidence'))
  const worktree = cli(dataDir, root, 'task-worktree-create', '--workspace', 'ws-esc', '--task', 'task-a', '--agent-id', 'agent-1', '--branch', 'fix/task-a', '--base', 'main')
  const evidence = cli(dataDir, root, 'task-evidence-dir', '--workspace', 'ws-esc', '--task', 'task-a', '--agent-id', 'agent-1', '--run', 'run-1')
  assert.notEqual(worktree.status, 0)
  assert.notEqual(evidence.status, 0)
  assert.match(worktree.stderr + evidence.stderr, /outside/)
  assert.equal(existsSync(join(root, 'agent-1')), false, 'no worktree or evidence directory escaped the project')
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1)
}))

test('project-local worktrees are real nested Git worktrees that leave the checkout clean', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo })
  const ignored = ensureProjectLocalIgnored(repo, ['.worktrees', '.evidence'])
  assert.deepEqual(ignored, { added: ['.worktrees', '.evidence'] })
  assert.deepEqual(ensureProjectLocalIgnored(repo, ['.worktrees', '.evidence']), { added: [] }, 'idempotent')
  assert.match(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\/\.worktrees\/\n\/\.evidence\/$/m)
  assert.equal(git(repo, 'diff', '--name-only'), '', 'no tracked file such as .gitignore is edited')

  const base = git(repo, 'rev-parse', 'HEAD')
  const pathA = taskWorktreePath(roots, 'agent-1', 'task-a')
  const pathB = taskWorktreePath(roots, 'agent-2', 'task-a')
  const a = createTaskWorktree({ repoPath: repo, worktreePath: pathA, branch: 'fix/task-a-agent-1', base })
  const b = createTaskWorktree({ repoPath: repo, worktreePath: pathB, branch: 'fix/task-a-agent-2', base })
  // These fixture repositories have no package.json: dependency sharing is on by default and
  // reports that it had nothing to share.
  const noPackageJson = { mode: 'skipped', reason: 'no_package_json' }
  assert.deepEqual(a, { path: pathA, created: true, nodeModules: noPackageJson })
  assert.deepEqual(b, { path: pathB, created: true, nodeModules: noPackageJson })
  mkdirSync(taskEvidencePath(roots, 'agent-1', 'task-a', 'run-1'), { recursive: true })
  writeFileSync(join(taskEvidencePath(roots, 'agent-1', 'task-a', 'run-1'), 'log.txt'), 'evidence\n')

  assert.equal(git(repo, 'status', '--porcelain'), '', 'main checkout stays clean with nested worktrees and evidence')
  const listed = git(repo, 'worktree', 'list', '--porcelain')
  assert.ok(listed.includes(`worktree ${pathA}`) && listed.includes(`worktree ${pathB}`))
  assert.equal(realpathSync(git(pathA, 'rev-parse', '--git-common-dir')), realpathSync(join(repo, '.git')), 'shares the project Git metadata')
  assert.equal(git(pathA, 'rev-parse', '--show-toplevel'), pathA, 'the nested worktree is its own root')
  assert.equal(git(pathA, 'branch', '--show-current'), 'fix/task-a-agent-1')
  writeFileSync(join(pathA, 'change.txt'), 'only in task a\n')
  assert.equal(existsSync(join(pathB, 'change.txt')), false, 'worktrees are isolated')
  assert.equal(git(repo, 'status', '--porcelain'), '', 'edits in a nested worktree do not dirty the main checkout')

  assert.deepEqual(createTaskWorktree({ repoPath: repo, worktreePath: pathA, branch: 'fix/task-a-agent-1', base }), { path: pathA, created: false, reused: true }, 'same worktree and branch is reused')
  // pathA holds uncommitted work, so another branch at that path gets a fresh -c2 copy and the
  // dirty checkout is left exactly as it was (correction-cycle rule).
  const wrongBranch = createTaskWorktree({ repoPath: repo, worktreePath: pathA, branch: 'fix/other', base })
  assert.deepEqual(wrongBranch, { path: `${pathA}-c2`, created: true, nodeModules: noPackageJson })
  assert.equal(git(pathA, 'branch', '--show-current'), 'fix/task-a-agent-1', 'the dirty worktree keeps its branch')
  assert.equal(readFileSync(join(pathA, 'change.txt'), 'utf8'), 'only in task a\n', 'and its uncommitted work')
  const squatter = taskWorktreePath(roots, 'agent-1', 'task-c')
  mkdirSync(squatter, { recursive: true })
  const collided = createTaskWorktree({ repoPath: repo, worktreePath: squatter, branch: 'fix/task-c', base })
  assert.equal('code' in collided && collided.code, 'path_collision', 'a plain directory is never adopted')
  const invalid = createTaskWorktree({ repoPath: repo, worktreePath: taskWorktreePath(roots, 'agent-1', 'task-d'), branch: 'bad..name', base })
  assert.equal('code' in invalid && invalid.code, 'invalid_branch')
}))

test('a container worktree uses the container root and the repository Git metadata', withTemp((root) => {
  const container = join(root, 'acme')
  const repo = initRepo(join(container, 'repo'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo, metadata: { workspaceContainer: container } })
  const path = taskWorktreePath(roots, 'agent-1', 'task-a')
  const created = createTaskWorktree({ repoPath: repo, worktreePath: path, branch: 'fix/task-a', base: 'main' })
  assert.deepEqual(created, { path, created: true, nodeModules: { mode: 'skipped', reason: 'no_package_json' } })
  assert.equal(realpathSync(git(path, 'rev-parse', '--git-common-dir')), realpathSync(join(repo, '.git')))
  assert.equal(git(repo, 'status', '--porcelain'), '', 'container worktrees sit outside the checkout')
  assert.ok(isAgentOwnedTaskWorktree(roots, 'agent-1', realpathSync(path)))
  assert.ok(!isAgentOwnedTaskWorktree(roots, 'agent-2', realpathSync(path)), 'another agent does not own it')
}))

test('retire accepts the workspace worktree layout and still honours an explicit legacy base directory', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws-1', primaryPath: repo })
  ensureProjectLocalIgnored(repo, ['.worktrees', '.evidence'])
  const path = taskWorktreePath(roots, 'agent-1', 'task-1')
  createTaskWorktree({ repoPath: repo, worktreePath: path, branch: 'fix/task-1', base: 'main' })
  const commit = git(path, 'rev-parse', 'HEAD')
  const input = {
    worktreePath: path, workspaceId: 'ws-1', agentId: 'agent-1', taskStatus: 'tested',
    candidateCommit: commit, candidateBranch: 'fix/task-1', workspaceRepositoryPath: repo, recordedWorktreePath: path
  }
  const idle = { git: (cwd: string, args: string[]) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
    return { status: r.status ?? -1, stdout: r.stdout || '' }
  }, processCwds: () => [] }

  const planned = planWorktreeRetire({ ...input, workRoots: roots }, idle)
  assert.equal(planned.ok, true, planned.ok ? '' : planned.problems.join('; '))

  const otherAgent = planWorktreeRetire({ ...input, agentId: 'agent-2', workRoots: roots }, idle)
  assert.equal(otherAgent.ok, false)
  assert.ok(!otherAgent.ok && otherAgent.problems.some((p) => p.includes('is not owned by agent-2')))

  const legacyBase = join(root, 'legacy')
  mkdirSync(join(legacyBase, 'ws-1'), { recursive: true })
  const legacyOnly = planWorktreeRetire({ ...input, baseDir: legacyBase }, idle)
  assert.equal(legacyOnly.ok, false, 'an explicit base directory alone does not admit the workspace layout')

  const legacyPath = join(legacyBase, 'ws-1', 'agent-1-task-2')
  createTaskWorktree({ repoPath: repo, worktreePath: legacyPath, branch: 'fix/task-2', base: 'main' })
  const legacy = planWorktreeRetire({
    ...input, worktreePath: legacyPath, recordedWorktreePath: legacyPath, candidateBranch: 'fix/task-2',
    candidateCommit: git(legacyPath, 'rev-parse', 'HEAD'), baseDir: legacyBase, workRoots: roots
  }, idle)
  assert.equal(legacy.ok, true, legacy.ok ? '' : legacy.problems.join('; '))
}))

// Task a5487ef5: agents create task trees as `.worktrees/<agentId>/<task prefix>/source`, and the
// supported retire dry run refused them as unowned (erratum to delivery audit 1f037fed). One level
// inside this task's own directory is owned; every other shape and every other guard still refuses.
test('retire owns the nested task/source layout for this task only', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws-1', primaryPath: repo })
  ensureProjectLocalIgnored(repo, ['.worktrees', '.evidence'])
  const taskId = '3148f8cb-d88d-4a2f-be27-d53a2b8942a8'
  const path = join(roots.worktreesDir, 'agent-1', taskId.slice(0, 8), 'source')
  createTaskWorktree({ repoPath: repo, worktreePath: path, branch: 'fix/nested', base: 'main' })
  const commit = git(path, 'rev-parse', 'HEAD')
  const input = {
    worktreePath: path, workspaceId: 'ws-1', agentId: 'agent-1', taskId, taskStatus: 'tested', workRoots: roots,
    candidateCommit: commit, candidateBranch: 'fix/nested', workspaceRepositoryPath: repo, recordedWorktreePath: path
  }
  const idle = { git: (cwd: string, args: string[]) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
    return { status: r.status ?? -1, stdout: r.stdout || '' }
  }, processCwds: () => [] }
  const refusedAsUnowned = (result: ReturnType<typeof planWorktreeRetire>, label: string) => {
    assert.equal(result.ok, false, label)
    assert.ok(!result.ok && result.problems.some((p) => p.includes('is not owned by')), `${label}: ${!result.ok && result.problems.join('; ')}`)
  }

  const planned = planWorktreeRetire(input, idle)
  assert.equal(planned.ok, true, planned.ok ? '' : planned.problems.join('; '))
  assert.equal(planWorktreeRetire({ ...input, taskId: taskId.slice(0, 8) }, idle).ok, true, 'the full id or its prefix names the task')

  refusedAsUnowned(planWorktreeRetire({ ...input, taskId: undefined }, idle), 'without the task id no nested tree is owned')
  refusedAsUnowned(planWorktreeRetire({ ...input, taskId: 'c5c85f4a-0000-4000-8000-000000000000' }, idle), "another task's directory")
  refusedAsUnowned(planWorktreeRetire({ ...input, agentId: 'agent-2' }, idle), 'another agent')
  assert.equal(isAgentOwnedTaskWorktree(roots, 'agent-1', realpathSync(path), '3148f8c'), false, 'a prefix shorter than 8 characters names no task')

  const deeper = join(roots.worktreesDir, 'agent-1', taskId.slice(0, 8), 'nested', 'source')
  createTaskWorktree({ repoPath: repo, worktreePath: deeper, branch: 'fix/deeper', base: 'main' })
  refusedAsUnowned(planWorktreeRetire({ ...input, worktreePath: deeper, recordedWorktreePath: deeper, candidateBranch: 'fix/deeper',
    candidateCommit: git(deeper, 'rev-parse', 'HEAD') }, idle), 'a deeper descendant')

  // A task directory that is a symlink resolves outside the agent directory and owns nothing.
  const outside = join(root, 'outside-task')
  const outsideTree = join(outside, 'source')
  createTaskWorktree({ repoPath: repo, worktreePath: outsideTree, branch: 'fix/outside', base: 'main' })
  const linkedTask = join(roots.worktreesDir, 'agent-1', 'deadbeef')
  symlinkSync(outside, linkedTask)
  refusedAsUnowned(planWorktreeRetire({ ...input, taskId: 'deadbeef-0000-4000-8000-000000000000', worktreePath: join(linkedTask, 'source'),
    recordedWorktreePath: join(linkedTask, 'source'), candidateBranch: 'fix/outside', candidateCommit: git(outsideTree, 'rev-parse', 'HEAD') }, idle),
  'a symlinked task directory')
}))

// Task 84904fcf: an older composition tree is named after its inputs, not its task
// (`.worktrees/<agentId>/integ-c621-a207/source` for task 8ca6ef20). It is owned only when the
// task's own implementation evidence recorded exactly this tree; every other guard still applies.
test('retire owns a historical nested tree only when the task evidence recorded exactly that tree', withTemp(async (root) => {
  const repo = initRepo(join(root, 'project'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws-1', primaryPath: repo })
  ensureProjectLocalIgnored(repo, ['.worktrees', '.evidence'])
  const taskId = '8ca6ef20-a826-46ec-add3-4f6e4f52219e'
  const relative = join('.worktrees', 'agent-1', 'integ-c621-a207', 'source')
  const path = join(repo, relative)
  createTaskWorktree({ repoPath: repo, worktreePath: path, branch: 'integ/c621-a207', base: 'main' })
  const commit = git(path, 'rev-parse', 'HEAD')
  const input = {
    worktreePath: path, workspaceId: 'ws-1', agentId: 'agent-1', taskId, taskStatus: 'tested', workRoots: roots,
    candidateCommit: commit, candidateBranch: 'integ/c621-a207', workspaceRepositoryPath: repo, recordedWorktreePath: path,
    evidenceWorktreePath: relative
  }
  const idle = { git: (cwd: string, args: string[]) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
    return { status: r.status ?? -1, stdout: r.stdout || '' }
  }, processCwds: () => [] }
  const problemsOf = (result: ReturnType<typeof planWorktreeRetire>) => result.ok ? [] : result.problems
  const refusedAsUnowned = (result: ReturnType<typeof planWorktreeRetire>, label: string) => {
    assert.equal(result.ok, false, label)
    assert.ok(problemsOf(result).some((p) => p.includes('is not owned by')), `${label}: ${problemsOf(result).join('; ')}`)
  }

  const planned = planWorktreeRetire(input, idle)
  assert.equal(planned.ok, true, problemsOf(planned).join('; '))
  assert.equal(planWorktreeRetire({ ...input, evidenceWorktreePath: path }, idle).ok, true, 'an absolute evidence path names the same tree')

  refusedAsUnowned(planWorktreeRetire({ ...input, evidenceWorktreePath: undefined }, idle), 'without task evidence the directory names no task')
  const sibling = join(roots.worktreesDir, 'agent-1', 'integ-other', 'source')
  createTaskWorktree({ repoPath: repo, worktreePath: sibling, branch: 'integ/other', base: 'main' })
  refusedAsUnowned(planWorktreeRetire({ ...input, evidenceWorktreePath: sibling }, idle), 'evidence that records another tree')
  refusedAsUnowned(planWorktreeRetire({ ...input, recordedWorktreePath: sibling }, idle), 'a durable path that disagrees with the evidence')
  refusedAsUnowned(planWorktreeRetire({ ...input, agentId: 'agent-2' }, idle), "another agent's directory")
  // The evidence admits the layout, not a different candidate: the sibling's own branch still refuses here.
  assert.ok(problemsOf(planWorktreeRetire({ ...input, worktreePath: sibling, recordedWorktreePath: sibling, evidenceWorktreePath: sibling }, idle))
    .some((p) => p.includes("not the task's branch refs/heads/integ/c621-a207")), 'a recorded tree on another branch')

  const deeper = join(roots.worktreesDir, 'agent-1', 'integ-c621-a207', 'nested', 'source')
  createTaskWorktree({ repoPath: repo, worktreePath: deeper, branch: 'integ/deeper', base: 'main' })
  refusedAsUnowned(planWorktreeRetire({ ...input, worktreePath: deeper, recordedWorktreePath: deeper, evidenceWorktreePath: deeper,
    candidateBranch: 'integ/deeper', candidateCommit: git(deeper, 'rev-parse', 'HEAD') }, idle), 'a deeper descendant')

  const outside = join(root, 'outside-composition')
  const outsideTree = join(outside, 'source')
  createTaskWorktree({ repoPath: repo, worktreePath: outsideTree, branch: 'integ/outside', base: 'main' })
  const linked = join(roots.worktreesDir, 'agent-1', 'integ-linked')
  symlinkSync(outside, linked)
  refusedAsUnowned(planWorktreeRetire({ ...input, worktreePath: join(linked, 'source'), recordedWorktreePath: join(linked, 'source'),
    evidenceWorktreePath: join(linked, 'source'), candidateBranch: 'integ/outside', candidateCommit: git(outsideTree, 'rev-parse', 'HEAD') }, idle),
  'a symlinked composition directory')

  writeFileSync(join(path, 'dirty.txt'), 'x')
  assert.ok(problemsOf(planWorktreeRetire(input, idle)).some((p) => p.includes('uncommitted or untracked')), 'a dirty recorded tree')
  rmSync(join(path, 'dirty.txt'))

  // The supported entry point reads the evidence from the task record, never from the caller.
  const task = {
    id: taskId, status: 'tested',
    metadata: {
      workspaceId: 'ws-1', worktreePath: path, assignedAgentId: 'agent-1',
      integrationLane: { holderAgentId: 'agent-1', claimedAt: '2026-11-07T00:00:00.000Z' },
      acceptedCandidate: { commit, branch: 'integ/c621-a207', qaResultId: 'qa-1' },
      evidence: { commit, branch: 'integ/c621-a207', worktree: relative } as Record<string, unknown>
    }
  }
  const deps = {
    getWorkspaceByIdAsync: async () => ({ primaryPath: repo }),
    getTaskByIdAsync: async () => task,
    getAgentInstanceByIdAsync: async (id: string) => ({ id, workspaceId: 'ws-1', status: 'active' }),
    getTaskGraphAsync: async () => ({ tasks: [task] }),
    updateTaskAsync: async () => { throw new Error('a dry run writes nothing') }
  } as unknown as RetireTaskWorktreeDeps
  const retireInput = { workspaceId: 'ws-1', taskId, agentId: 'agent-1', worktreePath: path, namespace: 'work', dryRun: true }
  const dry = await retireTaskWorktree(deps, retireInput, idle)
  assert.equal(dry.ok, true, dry.ok ? '' : dry.problems.join('; '))
  delete task.metadata.evidence.worktree
  const unrecorded = await retireTaskWorktree(deps, retireInput, idle)
  assert.ok(!unrecorded.ok && unrecorded.problems.some((p) => p.includes('is not owned by')), 'without recorded evidence the supported route refuses')
  assert.equal(existsSync(path), true, 'nothing was removed')
}))

function cli(dataDir: string, cwd: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, CODORQ_DIR: dataDir, CODORQ_DB_ENGINE: 'sqlite', NODE_ENV: 'test' }
  delete env.CODORQ_WORKSPACE_ID
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(process.cwd(), 'src/index.ts'), ...args], { cwd, encoding: 'utf8', env })
  const start = result.stdout.indexOf('{')
  return { status: result.status, json: start >= 0 ? JSON.parse(result.stdout.slice(start)) : null, stderr: result.stderr }
}

test('CLI creates task worktrees and fresh evidence runs inside the registered workspace root', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const dataDir = join(root, 'data')
  const unrelated = join(root, 'unrelated')
  mkdirSync(unrelated)
  const upsert = cli(dataDir, unrelated, 'workspace-upsert', '--id', 'ws-cli', '--title', 'CLI', '--path', repo, '--primary-path', repo)
  assert.equal(upsert.status, 0, upsert.stderr)

  const created = cli(dataDir, unrelated, 'task-worktree-create', '--workspace', 'ws-cli', '--task', 'task-a', '--agent-id', 'agent-1', '--branch', 'fix/task-a', '--base', 'main')
  assert.equal(created.status, 0, created.stderr)
  assert.equal(created.json.layout, 'project-local')
  assert.equal(created.json.path, join(repo, '.worktrees', 'agent-1', 'task-a'), 'resolved from the workspace, not the cwd')
  assert.deepEqual(created.json.ignoredAdded, ['.worktrees', '.evidence'])
  assert.equal(git(repo, 'status', '--porcelain'), '')

  const evidence = cli(dataDir, unrelated, 'task-evidence-dir', '--workspace', 'ws-cli', '--task', 'task-a', '--agent-id', 'agent-1', '--run', 'run-1')
  assert.equal(evidence.status, 0, evidence.stderr)
  assert.equal(evidence.json.path, join(repo, '.evidence', 'agent-1', 'task-a', 'run-1'))
  assert.ok(existsSync(evidence.json.path))
  const reused = cli(dataDir, unrelated, 'task-evidence-dir', '--workspace', 'ws-cli', '--task', 'task-a', '--agent-id', 'agent-1', '--run', 'run-1')
  assert.equal(reused.status, 1)
  assert.equal(reused.json.code, 'evidence_run_exists', 'an existing run is never reused')

  const traversal = cli(dataDir, unrelated, 'task-evidence-dir', '--workspace', 'ws-cli', '--task', '../../etc', '--agent-id', 'agent-1', '--run', 'run-2')
  assert.notEqual(traversal.status, 0)
  assert.equal(existsSync(join(root, 'etc')), false)

  const container = join(root, 'acme')
  const containedRepo = initRepo(join(container, 'repo'))
  assert.equal(cli(dataDir, unrelated, 'workspace-upsert', '--id', 'ws-box', '--title', 'Box', '--path', containedRepo, '--primary-path', containedRepo,
    '--metadata', JSON.stringify({ workspaceContainer: container })).status, 0)
  const boxed = cli(dataDir, unrelated, 'task-worktree-create', '--workspace', 'ws-box', '--task', 'task-a', '--agent-id', 'agent-1', '--branch', 'fix/task-a', '--base', 'main')
  assert.equal(boxed.status, 0, boxed.stderr)
  assert.equal(boxed.json.layout, 'container')
  assert.equal(boxed.json.path, join(container, 'worktrees', 'agent-1', 'task-a'))
  assert.equal(existsSync(join(containedRepo, '.git', 'info', 'exclude')) &&
    readFileSync(join(containedRepo, '.git', 'info', 'exclude'), 'utf8').includes('/.worktrees/'), false, 'container layout needs no project ignore entries')
}))

test('an evidence run is reserved exactly once and an occupied run is never adopted', withTemp((root) => {
  const repo = initRepo(join(root, 'project'))
  const roots = resolveWorkspaceWorkRoots({ id: 'ws', primaryPath: repo })
  const first = reserveTaskEvidenceRun(roots, 'agent-1', 'task-a', 'run-1')
  assert.deepEqual(first, { ok: true, path: join(repo, '.evidence', 'agent-1', 'task-a', 'run-1') })
  writeFileSync(join(first.path, 'sentinel.txt'), 'owned by the first run\n')
  assert.deepEqual(reserveTaskEvidenceRun(roots, 'agent-1', 'task-a', 'run-1'), { ok: false, code: 'evidence_run_exists', path: first.path })
  assert.equal(readFileSync(join(first.path, 'sentinel.txt'), 'utf8'), 'owned by the first run\n')
  assert.equal(reserveTaskEvidenceRun(roots, 'agent-1', 'task-a', 'run-2').ok, true, 'another run id is a fresh reservation')
}))

function cliAsync(dataDir: string, cwd: string, ...args: string[]): Promise<{ status: number | null; json: any }> {
  const env: NodeJS.ProcessEnv = { ...process.env, CODORQ_DIR: dataDir, CODORQ_DB_ENGINE: 'sqlite', NODE_ENV: 'test' }
  delete env.CODORQ_WORKSPACE_ID
  return new Promise((resolveResult) => {
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), join(process.cwd(), 'src/index.ts'), ...args], { cwd, env })
    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.on('close', (status) => {
      const start = stdout.indexOf('{')
      resolveResult({ status, json: start >= 0 ? JSON.parse(stdout.slice(start)) : null })
    })
  })
}

test('concurrent CLI processes reserving the same evidence run produce one owner in both layouts', withTemp(async (root) => {
  const dataDir = join(root, 'data')
  const repo = initRepo(join(root, 'project'))
  const container = join(root, 'acme')
  const boxedRepo = initRepo(join(container, 'repo'))
  assert.equal(cli(dataDir, root, 'workspace-upsert', '--id', 'ws-local', '--title', 'Local', '--path', repo, '--primary-path', repo).status, 0)
  assert.equal(cli(dataDir, root, 'workspace-upsert', '--id', 'ws-box', '--title', 'Box', '--path', boxedRepo, '--primary-path', boxedRepo,
    '--metadata', JSON.stringify({ workspaceContainer: container })).status, 0)
  for (const [workspace, expected] of [
    ['ws-local', join(repo, '.evidence', 'agent-1', 'task-a', 'run-race')],
    ['ws-box', join(container, 'evidence', 'agent-1', 'task-a', 'run-race')]
  ] as const) {
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      cliAsync(dataDir, root, 'task-evidence-dir', '--workspace', workspace, '--task', 'task-a', '--agent-id', 'agent-1', '--run', 'run-race')))
    const winners = results.filter((r) => r.status === 0 && r.json?.ok === true)
    const losers = results.filter((r) => r.status === 1 && r.json?.code === 'evidence_run_exists')
    assert.equal(winners.length, 1, `${workspace}: exactly one process owns the run`)
    assert.equal(losers.length, 5, `${workspace}: every other process is refused`)
    assert.equal(winners[0].json.path, expected)
  }
}))
