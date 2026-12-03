import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ensureAgentWorktree, hasImplementationRole, pruneAgentWorktree, validateImplementationHandoffWorktree } from '../src/git-worktree.js'
import { withWorktreeOpenFileProbe } from './support/worktree-open-file-probe.js'

function mkGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-wt-test-'))
  spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  spawnSync('git', ['config', 'user.email', 'test@test.com'], { cwd: dir, stdio: 'ignore' })
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  spawnSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  return dir
}

test('hasImplementationRole', () => {
  assert.equal(hasImplementationRole(['dev']), true)
  assert.equal(hasImplementationRole(['maintenance_dev']), true)
  assert.equal(hasImplementationRole(['docs_dev']), true)
  assert.equal(hasImplementationRole(['backend_dev']), true)
  assert.equal(hasImplementationRole(['frontend_dev']), true)
  assert.equal(hasImplementationRole(['reviewer']), true)
  assert.equal(hasImplementationRole(['qa']), true)
  assert.equal(hasImplementationRole(['lead']), false)
  assert.equal(hasImplementationRole([]), false)
  assert.equal(hasImplementationRole(['lead', 'dev']), true)
})

test('ensureAgentWorktree creates worktree on first call', () => {
  const repoDir = mkGitRepo()
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-wt-base-'))
  try {
    const result = ensureAgentWorktree({
      agentId: 'agent-abc',
      workspaceId: 'ws1',
      baseDir,
      projectPath: repoDir
    })
    assert.ok(result.path, 'expected path to be set')
    assert.equal(result.path, join(baseDir, 'ws1', 'agent-abc'))
    assert.equal((result as { created: boolean }).created, true)
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('ensureAgentWorktree is idempotent', () => {
  const repoDir = mkGitRepo()
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-wt-base-'))
  try {
    const params = {
      agentId: 'agent-xyz',
      workspaceId: 'ws1',
      baseDir,
      projectPath: repoDir
    }
    const r1 = ensureAgentWorktree(params)
    const r2 = ensureAgentWorktree(params)
    assert.ok(r1.path)
    assert.ok(r2.path)
    assert.equal(r1.path, r2.path)
    assert.equal((r1 as { created: boolean }).created, true)
    assert.equal((r2 as { created: boolean }).created, false)
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('ensureAgentWorktree returns error for invalid git repo', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-wt-base-'))
  const notARepo = mkdtempSync(join(tmpdir(), 'codorq-not-repo-'))
  try {
    const result = ensureAgentWorktree({
      agentId: 'agent-err',
      workspaceId: 'ws1',
      baseDir,
      projectPath: notARepo
    })
    assert.equal(result.path, null)
    assert.ok('error' in result)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
    rmSync(notARepo, { recursive: true, force: true })
  }
})

test('two impl agents get distinct worktrees and edits are isolated', () => {
  const repoDir = mkGitRepo()
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-wt-base-'))
  try {
    const r1 = ensureAgentWorktree({ agentId: 'agent-1', workspaceId: 'ws1', baseDir, projectPath: repoDir })
    const r2 = ensureAgentWorktree({ agentId: 'agent-2', workspaceId: 'ws1', baseDir, projectPath: repoDir })

    assert.ok(r1.path, 'agent-1 got a worktree path')
    assert.ok(r2.path, 'agent-2 got a worktree path')
    assert.notEqual(r1.path, r2.path, 'paths must be distinct')

    // Write a file in agent-1 worktree only
    writeFileSync(join(r1.path!, 'agent1-only.txt'), 'hello from agent 1')

    // agent-2 worktree should NOT see it
    assert.equal(existsSync(join(r2.path!, 'agent1-only.txt')), false, 'agent-2 must not see agent-1 file')
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('pruneAgentWorktree removes clean worktree only after a complete idle probe', t => {
  const repoDir = mkGitRepo()
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-wt-base-'))
  try {
    const r = ensureAgentWorktree({ agentId: 'agent-gc', workspaceId: 'ws1', baseDir, projectPath: repoDir })
    const path = r.path
    assert.ok(path)
    assert.ok(existsSync(path))

    const incomplete = withWorktreeOpenFileProbe(t, [path], { status: 1, stderr: 'fixture inspection incomplete' },
      () => pruneAgentWorktree(path))
    assert.deepEqual(incomplete, { pruned: false, reason: 'process open-file probe incomplete' })
    assert.ok(existsSync(path))

    const active = withWorktreeOpenFileProbe(t, [path], { status: 0, stdout: `n${path}/.git\n` },
      () => pruneAgentWorktree(path))
    assert.deepEqual(active, { pruned: false, reason: 'worktree in use by live process' })
    assert.ok(existsSync(path))

    const result = withWorktreeOpenFileProbe(t, [path], { status: 1 }, () => pruneAgentWorktree(path))
    assert.equal(result.pruned, true, `expected pruned=true but got: ${result.reason}`)
    assert.equal(existsSync(path), false, 'worktree directory should be removed after prune')
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('pruneAgentWorktree skips worktree with uncommitted changes', () => {
  const repoDir = mkGitRepo()
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-wt-base-'))
  try {
    const r = ensureAgentWorktree({ agentId: 'agent-dirty', workspaceId: 'ws1', baseDir, projectPath: repoDir })
    assert.ok(r.path)

    // Create an uncommitted file
    writeFileSync(join(r.path!, 'dirty.txt'), 'uncommitted work')

    const result = pruneAgentWorktree(r.path!)
    assert.equal(result.pruned, false)
    assert.ok(result.reason.includes('uncommitted'))
    assert.ok(existsSync(r.path!), 'dirty worktree must not be removed')
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(baseDir, { recursive: true, force: true })
  }
})

function headOf(dir: string): string {
  return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim()
}

test('validateImplementationHandoffWorktree rejects missing evidence.branch/commit', () => {
  const result = validateImplementationHandoffWorktree({
    actorAgentId: 'agent-1',
    metadata: {}
  })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.ok(result.reasons.some((r) => r.includes('evidence.branch/evidence.commit')))
    assert.ok(result.message.includes('own worktree'))
  }
})

test('validateImplementationHandoffWorktree rejects dirty shared main worktree', () => {
  const mainRepo = mkGitRepo()
  try {
    writeFileSync(join(mainRepo, 'dirty.txt'), 'uncommitted')
    const result = validateImplementationHandoffWorktree({
      actorAgentId: 'agent-1',
      metadata: { evidence: { branch: 'fix/x', commit: headOf(mainRepo) } },
      sharedMainPath: mainRepo
    })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.ok(result.reasons.some((r) => r.includes('shared main working tree has uncommitted changes')))
    }
  } finally {
    rmSync(mainRepo, { recursive: true, force: true })
  }
})

test('validateImplementationHandoffWorktree rejects own-worktree HEAD mismatch with evidence.commit', () => {
  const repoDir = mkGitRepo()
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-wt-base-'))
  try {
    const wt = ensureAgentWorktree({ agentId: 'agent-1', workspaceId: 'ws1', baseDir, projectPath: repoDir })
    assert.ok(wt.path)
    const result = validateImplementationHandoffWorktree({
      actorAgentId: 'agent-1',
      metadata: { evidence: { branch: 'fix/x', commit: 'deadbeef' } },
      actorWorktreePath: wt.path!
    })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.ok(result.reasons.some((r) => r.includes('does not match evidence.commit')))
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('validateImplementationHandoffWorktree passes with committed evidence, clean own worktree and clean shared main', () => {
  const repoDir = mkGitRepo()
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-wt-base-'))
  try {
    const wt = ensureAgentWorktree({ agentId: 'agent-1', workspaceId: 'ws1', baseDir, projectPath: repoDir })
    assert.ok(wt.path)
    const head = headOf(wt.path!)
    const result = validateImplementationHandoffWorktree({
      actorAgentId: 'agent-1',
      metadata: { evidence: { branch: 'fix/x', commit: head } },
      actorWorktreePath: wt.path!,
      sharedMainPath: repoDir
    })
    assert.equal(result.ok, true)
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(baseDir, { recursive: true, force: true })
  }
})

// Task a7a282f8: a multi-repo workspace's root is a plain folder holding several repositories.
function mkMultiRepoRoot(): { root: string; ui: string; api: string } {
  const root = mkdtempSync(join(tmpdir(), 'codorq-wt-multirepo-'))
  const ui = mkGitRepo()
  const api = mkGitRepo()
  spawnSync('mv', [ui, join(root, 'storefront-ui')])
  spawnSync('mv', [api, join(root, 'aws-api')])
  return { root, ui: join(root, 'storefront-ui'), api: join(root, 'aws-api') }
}

test('multi-repo workspace: a clean repo named by evidence.repo passes without a warning', () => {
  const { root, ui, api } = mkMultiRepoRoot()
  try {
    writeFileSync(join(api, 'dirty.txt'), 'another repo is dirty, which is not this task')
    const result = validateImplementationHandoffWorktree({
      actorAgentId: 'agent-1',
      metadata: { evidence: { branch: 'fix/x', commit: headOf(ui), repo: 'storefront-ui' } },
      sharedMainPath: root
    })
    assert.equal(result.ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('multi-repo workspace: a dirty checkout of the task repo still warns, by evidence.repo or repo tag', () => {
  const { root, ui } = mkMultiRepoRoot()
  try {
    writeFileSync(join(ui, 'dirty.txt'), 'uncommitted')
    for (const input of [
      { metadata: { evidence: { branch: 'fix/x', commit: headOf(ui), repo: 'storefront-ui' } } },
      { metadata: { evidence: { branch: 'fix/x', commit: headOf(ui), repo: ui } } },
      { metadata: { evidence: { branch: 'fix/x', commit: headOf(ui) } }, tags: ['bug', 'repo:storefront-ui'] }
    ]) {
      const result = validateImplementationHandoffWorktree({ actorAgentId: 'agent-1', sharedMainPath: root, ...input })
      assert.equal(result.ok, false)
      if (!result.ok) assert.deepEqual(result.reasons, ['shared main working tree has uncommitted changes'])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('multi-repo workspace: with no resolvable repo the shared-main check is skipped, not failed', () => {
  const { root, ui } = mkMultiRepoRoot()
  try {
    for (const evidence of [
      { branch: 'fix/x', commit: headOf(ui) },
      { branch: 'fix/x', commit: headOf(ui), repo: 'no-such-repo' }
    ]) {
      const result = validateImplementationHandoffWorktree({ actorAgentId: 'agent-1', metadata: { evidence }, sharedMainPath: root })
      assert.equal(result.ok, true, `no warning for evidence ${JSON.stringify(evidence)}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
