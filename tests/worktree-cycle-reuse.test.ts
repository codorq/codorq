import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskWorktree } from '../src/git-worktree.js'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

function initRepo(root: string): { repo: string; baseSha: string } {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'README.md'), 'init\n')
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-m', 'init'])
  return { repo, baseSha: git(repo, ['rev-parse', 'HEAD']) }
}

test('createTaskWorktree reuses clean author task worktree on correction cycle instead of creating -c2', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-cycle-reuse-'))
  try {
    const { repo, baseSha } = initRepo(root)
    const wt1 = join(repo, '.worktrees', 'agent-1', 'task1234')
    const wt2 = join(repo, '.worktrees', 'agent-1', 'task1234-c2')

    const first = createTaskWorktree({
      repoPath: repo,
      worktreePath: wt1,
      branch: 'dev/task1234',
      base: baseSha
    })
    assert.equal(first.path, wt1)
    assert.equal(first.created, true)

    const second = createTaskWorktree({
      repoPath: repo,
      worktreePath: wt2,
      branch: 'dev/task1234-c2',
      base: baseSha
    })
    assert.equal(second.path, wt1)
    assert.equal(second.created, false)
    assert.equal(second.reused, true)
    assert.equal(existsSync(wt2), false, '-c2 directory must not be created when existing worktree is clean')
    assert.equal(git(wt1, ['symbolic-ref', '--short', 'HEAD']), 'dev/task1234-c2')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createTaskWorktree creates -c2 copy when existing author worktree holds uncommitted work', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-cycle-dirty-'))
  try {
    const { repo, baseSha } = initRepo(root)
    const wt1 = join(repo, '.worktrees', 'agent-1', 'task5678')
    const wt2 = join(repo, '.worktrees', 'agent-1', 'task5678-c2')

    const first = createTaskWorktree({
      repoPath: repo,
      worktreePath: wt1,
      branch: 'dev/task5678',
      base: baseSha
    })
    assert.equal(first.path, wt1)

    // Leave uncommitted work in wt1
    writeFileSync(join(wt1, 'wip.txt'), 'uncommitted wip\n')

    const second = createTaskWorktree({
      repoPath: repo,
      worktreePath: wt2,
      branch: 'dev/task5678-c2',
      base: baseSha
    })
    assert.equal(second.path, wt2)
    assert.equal(second.created, true)
    assert.equal(existsSync(wt2), true)
    assert.equal(readFileSync(join(wt1, 'wip.txt'), 'utf8'), 'uncommitted wip\n')
    assert.equal(git(wt1, ['symbolic-ref', '--short', 'HEAD']), 'dev/task5678')
    assert.equal(git(wt2, ['symbolic-ref', '--short', 'HEAD']), 'dev/task5678-c2')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createTaskWorktree refuses to reuse primary checkout or another author worktree', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-cycle-scope-'))
  try {
    const { repo, baseSha } = initRepo(root)
    const otherWt = join(repo, '.worktrees', 'agent-other', 'task9999')
    const ownWt = join(repo, '.worktrees', 'agent-1', 'task9999-c2')

    const other = createTaskWorktree({
      repoPath: repo,
      worktreePath: otherWt,
      branch: 'dev/other-task9999',
      base: baseSha
    })
    assert.equal(other.path, otherWt)

    const res = createTaskWorktree({
      repoPath: repo,
      worktreePath: ownWt,
      branch: 'dev/own-task9999-c2',
      base: baseSha,
      existingWorktreePath: otherWt
    })
    assert.equal(res.path, ownWt)
    assert.equal(res.created, true)
    assert.equal(git(otherWt, ['symbolic-ref', '--short', 'HEAD']), 'dev/other-task9999')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
