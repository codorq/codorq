import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { retireWorktreesOnTaskClose } from '../src/core/worktree-close-retire.js'
import { defaultWorktreeDiskReportRunners } from '../src/core/worktree-disk-report.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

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

test('retireWorktreesOnTaskClose retires clean reachable unused worktree on close', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-close-retire-'))
  const { repo, baseSha } = initRepo(root)
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), dataDir: join(root, 'data'), agentWorktree: { enabled: false } })
  try {
    const wsId = 'ws-close-clean'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Close Clean', paths: [repo] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Clean task',
      status: 'draft',
      priority: 3,
      metadata: { workspaceId: wsId }
    })
    const wtPath = join(repo, '.worktrees', 'agent-1', task.id.slice(0, 8))
    mkdirSync(join(repo, '.worktrees', 'agent-1'), { recursive: true })
    git(repo, ['worktree', 'add', '-b', 'feat/clean', wtPath, baseSha])
    db.getAdapter().requireSqlite().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({ workspaceId: wsId, worktreePath: wtPath }),
      task.id
    )

    const updated = await service.getTaskByIdAsync(task.id)
    assert.ok(updated)
    const result = await retireWorktreesOnTaskClose({
      getWorkspaceByIdAsync: (id) => service.findWorkspaceAsync(id),
      getTaskGraphAsync: (listId) => service.getTaskGraphAsync(listId),
      patchTaskMetadataAsync: async (id, patch) => {
        const cur = await service.getTaskByIdAsync(id)
        db.getAdapter().requireSqlite().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
          JSON.stringify({ ...(cur?.metadata ?? {}), ...patch }),
          id
        )
      }
    }, {
      task: updated,
      nextStatus: 'cancelled',
      workspaceId: wsId,
      actorAgentId: 'lead-1',
      namespace: 'work'
    }, {
      ...defaultWorktreeDiskReportRunners,
      processCwds: () => [],
      processCommands: () => [],
      processOpenFiles: () => ({ openPaths: [], complete: true })
    })

    assert.equal(result.action, 'retired')
    assert.deepEqual(result.retiredPaths, [wtPath])
    assert.equal(existsSync(wtPath), false)
    const afterTask = await service.getTaskByIdAsync(task.id)
    assert.equal((afterTask?.metadata?.worktreeRetirement as Record<string, unknown>)?.state, 'retired')
  } finally {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('retireWorktreesOnTaskClose refuses dirty, in-use, or unreachable worktrees and records retention', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-close-retain-'))
  const { repo, baseSha } = initRepo(root)
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), dataDir: join(root, 'data'), agentWorktree: { enabled: false } })
  try {
    const wsId = 'ws-close-retain'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Close Retain', paths: [repo] })

    const makeTaskAndWt = async (suffix: string, detached = false) => {
      const task = service.createTask({
        listId: `work::workspace-${wsId}`,
        title: `Task ${suffix}`,
        status: 'draft',
        priority: 3,
        metadata: { workspaceId: wsId }
      })
      const wtPath = join(repo, '.worktrees', 'agent-1', `${task.id.slice(0, 8)}-${suffix}`)
      mkdirSync(join(repo, '.worktrees', 'agent-1'), { recursive: true })
      if (detached) {
        git(repo, ['worktree', 'add', '--detach', wtPath, baseSha])
      } else {
        git(repo, ['worktree', 'add', '-b', `feat/${suffix}`, wtPath, baseSha])
      }
      db.getAdapter().requireSqlite().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
        JSON.stringify({ workspaceId: wsId, worktreePath: wtPath }),
        task.id
      )
      return { taskId: task.id, wtPath }
    }

    const dirty = await makeTaskAndWt('dirty')
    writeFileSync(join(dirty.wtPath, 'untracked.txt'), 'keep me\n')

    const unreachable = await makeTaskAndWt('unreachable', true)
    writeFileSync(join(unreachable.wtPath, 'orphan.txt'), 'unmerged\n')
    git(unreachable.wtPath, ['add', 'orphan.txt'])
    git(unreachable.wtPath, ['commit', '-m', 'orphan'])

    const inUse = await makeTaskAndWt('inuse')

    const deps = {
      getWorkspaceByIdAsync: (id: string) => service.findWorkspaceAsync(id),
      getTaskGraphAsync: (listId: string) => service.getTaskGraphAsync(listId),
      patchTaskMetadataAsync: async (id: string, patch: Record<string, unknown>) => {
        const cur = await service.getTaskByIdAsync(id)
        db.getAdapter().requireSqlite().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
          JSON.stringify({ ...(cur?.metadata ?? {}), ...patch }),
          id
        )
      }
    }

    for (const [entry, expectedReason, cwds] of [
      [dirty, 'dirty_uncommitted_changes', [] as string[]],
      [unreachable, 'head_unreachable_from_any_ref', [] as string[]],
      [inUse, 'in_use_by_live_process', [inUse.wtPath]]
    ] as const) {
      const t = await service.getTaskByIdAsync(entry.taskId)
      assert.ok(t)
      const res = await retireWorktreesOnTaskClose(deps, {
        task: t,
        nextStatus: 'done',
        workspaceId: wsId,
        actorAgentId: 'lead-1',
        namespace: 'work'
      }, {
        ...defaultWorktreeDiskReportRunners,
        processCwds: () => [...cwds],
        processCommands: () => [],
        processOpenFiles: () => ({ openPaths: [], complete: true })
      })
      assert.equal(res.action, 'retained')
      assert.ok(res.retainedPaths[0].reasons.includes(expectedReason))
      assert.equal(existsSync(entry.wtPath), true)
      const persisted = await service.getTaskByIdAsync(entry.taskId)
      const ret = persisted?.metadata?.worktreeRetention as Record<string, unknown>
      assert.equal(ret.owner, 'lead-1')
      assert.ok(typeof ret.expiresAt === 'string')
    }
  } finally {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspaceIdleReport surfaces expired worktree retentions in lead sweep', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-expired-retention-'))
  const { repo } = initRepo(root)
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), dataDir: join(root, 'data'), agentWorktree: { enabled: false } })
  try {
    const wsId = 'ws-expired-ret'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Expired Ret', paths: [repo] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Retained task',
      status: 'draft',
      priority: 3,
      metadata: { workspaceId: wsId }
    })
    db.getAdapter().requireSqlite().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(
      'done',
      JSON.stringify({
        workspaceId: wsId,
        worktreePath: join(repo, '.worktrees', 'agent-1', task.id.slice(0, 8)),
        worktreeRetention: {
          owner: 'lead-1',
          reason: 'dirty_uncommitted_changes',
          expiresAt: '2020-01-01T00:00:00.000Z'
        }
      }),
      task.id
    )

    const idleReport = await service.workspaceIdleReport(wsId)
    assert.equal(idleReport.expiredWorktreeRetentions?.length, 1)
    assert.equal(idleReport.expiredWorktreeRetentions?.[0].taskId, task.id)
    assert.equal(idleReport.expiredWorktreeRetentions?.[0].owner, 'lead-1')
    assert.ok(idleReport.leadAction?.reasons.some((r) => r.includes('expired worktree retention')))
  } finally {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('retireWorktreesOnTaskClose refuses when open-file probe finds external user or containing ref vanishes on recheck', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-close-recheck-'))
  const { repo, baseSha } = initRepo(root)
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), dataDir: join(root, 'data'), agentWorktree: { enabled: false } })
  try {
    const wsId = 'ws-close-recheck'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Close Recheck', paths: [repo] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Detached task',
      status: 'draft',
      priority: 3,
      metadata: { workspaceId: wsId }
    })
    const wtPath = join(repo, '.worktrees', 'agent-1', task.id.slice(0, 8))
    mkdirSync(join(repo, '.worktrees', 'agent-1'), { recursive: true })
    git(repo, ['worktree', 'add', '-b', 'feat/ref-vanish', wtPath, baseSha])
    db.getAdapter().requireSqlite().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(
      'done',
      JSON.stringify({ workspaceId: wsId, worktreePath: wtPath }),
      task.id
    )
    const deps = {
      getWorkspaceByIdAsync: (id: string) => service.findWorkspaceAsync(id),
      getTaskByIdAsync: (id: string) => service.getTaskByIdAsync(id),
      getTaskGraphAsync: (listId: string) => service.getTaskGraphAsync(listId),
      patchTaskMetadataAsync: async (id: string, patch: Record<string, unknown>) => {
        const cur = await service.getTaskByIdAsync(id)
        db.getAdapter().requireSqlite().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
          JSON.stringify({ ...(cur?.metadata ?? {}), ...patch }),
          id
        )
      }
    }

    const updated = await service.getTaskByIdAsync(task.id)
    assert.ok(updated)

    // 1. Open file inside wtPath while cwd & argv are outside
    const openFileRes = await retireWorktreesOnTaskClose(deps, {
      task: updated,
      nextStatus: 'done',
      workspaceId: wsId,
      actorAgentId: 'lead-1',
      namespace: 'work'
    }, {
      ...defaultWorktreeDiskReportRunners,
      processCwds: () => [],
      processCommands: () => [],
      processOpenFiles: () => ({ openPaths: [join(wtPath, 'README.md')], complete: true })
    })
    assert.equal(openFileRes.action, 'retained')
    assert.ok(openFileRes.retainedPaths[0].reasons.includes('in_use_by_live_process'))
    assert.equal(existsSync(wtPath), true)

    // 2. Last containing ref vanishes between initial probe and final recheck
    let refCall = 0
    const vanishRes = await retireWorktreesOnTaskClose(deps, {
      task: updated,
      nextStatus: 'done',
      workspaceId: wsId,
      actorAgentId: 'lead-1',
      namespace: 'work'
    }, {
      ...defaultWorktreeDiskReportRunners,
      processCwds: () => [],
      processCommands: () => [],
      processOpenFiles: () => ({ openPaths: [], complete: true }),
      git(cwd, args) {
        if (args[0] === 'for-each-ref') {
          refCall += 1
          if (refCall === 2) return { status: 0, stdout: '' }
        }
        return defaultWorktreeDiskReportRunners.git(cwd, args)
      }
    })
    assert.equal(vanishRes.action, 'retained')
    assert.ok(vanishRes.retainedPaths[0].reasons.includes('head_unreachable_on_recheck'))
    assert.equal(existsSync(wtPath), true)
  } finally {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
