import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskWorktree } from '../src/git-worktree.js'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

function initNodeRepo(root: string): { repo: string; baseSha: string } {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }))
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: 'fixture', lockfileVersion: 3, v: 1 }))
  git(repo, ['add', '.gitignore', 'package.json', 'package-lock.json'])
  git(repo, ['commit', '-m', 'init'])

  // Shared node_modules in repoPath
  mkdirSync(join(repo, 'node_modules', 'pkg-a'), { recursive: true })
  writeFileSync(join(repo, 'node_modules', 'pkg-a', 'index.js'), 'module.exports = 1\n')
  return { repo, baseSha: git(repo, ['rev-parse', 'HEAD']) }
}

test('createTaskWorktree symlinks node_modules to shared install on matching lockfile hash', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-nm-share-'))
  try {
    const { repo, baseSha } = initNodeRepo(root)
    const wt = join(repo, '.worktrees', 'agent-1', 'task-match')
    let installCalled = false

    const res = createTaskWorktree({
      repoPath: repo,
      worktreePath: wt,
      branch: 'dev/task-match',
      base: baseSha,
      installRunner: () => {
        installCalled = true
        return { ok: true }
      }
    })

    assert.equal(res.path, wt)
    assert.equal(res.created, true)
    assert.equal(installCalled, false)
    assert.equal(res.nodeModules?.mode, 'symlink')
    const st = lstatSync(join(wt, 'node_modules'))
    assert.equal(st.isSymbolicLink(), true)
    assert.equal(readlinkSync(join(wt, 'node_modules')), realpathSync(join(repo, 'node_modules')))
    assert.equal(git(wt, ['status', '--porcelain', '--ignore-submodules']), '', 'shared symlink worktree must stay Git-clean')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createTaskWorktree revalidates node_modules when reusing a worktree across a lockfile change', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-nm-reuse-change-'))
  try {
    const { repo, baseSha } = initNodeRepo(root)
    const wt1 = join(repo, '.worktrees', 'agent-1', 'task-reuse')
    const wt2 = join(repo, '.worktrees', 'agent-1', 'task-reuse-c2')

    const first = createTaskWorktree({
      repoPath: repo,
      worktreePath: wt1,
      branch: 'dev/task-reuse',
      base: baseSha
    })
    assert.equal(first.path, wt1)
    assert.equal(first.nodeModules?.mode, 'symlink')
    assert.equal(lstatSync(join(wt1, 'node_modules')).isSymbolicLink(), true)

    // Create branch dev/task-reuse-v2 with a different package-lock.json
    git(repo, ['checkout', '-b', 'dev/task-reuse-v2', baseSha])
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: 'fixture', lockfileVersion: 3, v: 99 }))
    git(repo, ['add', 'package-lock.json'])
    git(repo, ['commit', '-m', 'bump lockfile'])
    const v2Sha = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['checkout', 'main'])

    let installCalled = false
    const reused = createTaskWorktree({
      repoPath: repo,
      worktreePath: wt2,
      branch: 'dev/task-reuse-v2',
      base: v2Sha,
      installRunner: (wtPath) => {
        installCalled = true
        mkdirSync(join(wtPath, 'node_modules'), { recursive: true })
        return { ok: true }
      }
    })
    assert.equal(reused.path, wt1)
    assert.equal(reused.reused, true)
    assert.equal(installCalled, true, 'must replace stale symlink with real install when lockfile changed')
    assert.equal(lstatSync(join(wt1, 'node_modules')).isSymbolicLink(), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createTaskWorktree falls back to real install on lockfile hash mismatch', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-nm-mismatch-'))
  try {
    const { repo, baseSha } = initNodeRepo(root)
    // Simulate repoPath moving ahead with a different lockfile hash
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: 'fixture', lockfileVersion: 3, v: 2 }))

    const wt = join(repo, '.worktrees', 'agent-1', 'task-mismatch')
    let installArgs: string | null = null

    const res = createTaskWorktree({
      repoPath: repo,
      worktreePath: wt,
      branch: 'dev/task-mismatch',
      base: baseSha,
      installRunner: (wtPath, lockfileName) => {
        installArgs = `${wtPath}:${lockfileName}`
        mkdirSync(join(wtPath, 'node_modules'), { recursive: true })
        return { ok: true }
      }
    })

    assert.equal(res.path, wt)
    assert.equal(res.created, true)
    assert.equal(installArgs, `${wt}:package-lock.json`)
    assert.deepEqual(res.nodeModules, { mode: 'installed', reason: 'lockfile_mismatch' })
    const st = lstatSync(join(wt, 'node_modules'))
    assert.equal(st.isSymbolicLink(), false)
    assert.equal(st.isDirectory(), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
