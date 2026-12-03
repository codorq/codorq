import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { buildWorktreeDiskReport, defaultWorktreeDiskReportRunners } from '../src/core/worktree-disk-report.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

test('buildWorktreeDiskReport lists worktrees and evidence campaigns read-only with AC6 safety flags', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-wt-report-'))
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'README.md'), 'init\n')
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-m', 'init'])
  const baseSha = git(repo, ['rev-parse', 'HEAD'])

  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), dataDir: join(root, 'data'), agentWorktree: { enabled: false } })
  try {
    const wsId = 'ws-report-test'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Report Test', paths: [repo] })

    const doneTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Done clean task',
      status: 'draft',
      priority: 3,
      metadata: { workspaceId: wsId }
    })
    const activeTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Active dirty task',
      status: 'draft',
      priority: 2,
      metadata: { workspaceId: wsId }
    })
    const sqlite = db.getAdapter().requireSqlite()
    sqlite.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('done', doneTask.id)
    sqlite.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('in_progress', activeTask.id)

    const doneWt = join(repo, '.worktrees', 'agent-1', doneTask.id.slice(0, 8))
    const activeWt = join(repo, '.worktrees', 'agent-1', activeTask.id.slice(0, 8))
    const orphanWt = join(repo, '.worktrees', 'agent-1', 'orphan-detached')
    mkdirSync(join(repo, '.worktrees', 'agent-1'), { recursive: true })
    git(repo, ['worktree', 'add', '-b', 'feat/done', doneWt, baseSha])
    git(repo, ['worktree', 'add', '-b', 'feat/active', activeWt, baseSha])
    git(repo, ['worktree', 'add', '--detach', orphanWt, baseSha])

    // Make activeWt dirty
    writeFileSync(join(activeWt, 'dirty.txt'), 'uncommitted\n')
    // Make orphanWt commit unreachable from any ref
    writeFileSync(join(orphanWt, 'unmerged.txt'), 'orphan\n')
    git(orphanWt, ['add', 'unmerged.txt'])
    git(orphanWt, ['commit', '-m', 'orphan commit'])

    // Add a nested per-run evidence campaign directory (<agent>/<task>/<run>)
    const evidenceDir = join(repo, '.evidence', 'agent-1', doneTask.id.slice(0, 8), 'run-1')
    mkdirSync(evidenceDir, { recursive: true })
    writeFileSync(join(evidenceDir, 'log.txt'), 'evidence output\n')

    const report = await buildWorktreeDiskReport(
      service,
      { workspaceId: wsId, namespace: 'work' },
      {
        ...defaultWorktreeDiskReportRunners,
        processCwds: () => [],
        processCommands: () => [],
        processOpenFiles: () => ({ openPaths: [], complete: true })
      }
    )

    assert.equal(report.worktrees.length, 3)
    const doneEntry = report.worktrees.find((w) => w.taskId === doneTask.id)
    assert.ok(doneEntry)
    assert.equal(doneEntry.taskStatus, 'done')
    assert.equal(doneEntry.dirty, false)
    assert.equal(doneEntry.reachableFromRef, true)
    assert.equal(doneEntry.safeToRetire, true)
    assert.deepEqual(doneEntry.blockReasons, [])
    assert.ok((doneEntry.sizeKb ?? 0) > 0)
    assert.ok(doneEntry.lastCommitAt)

    const activeEntry = report.worktrees.find((w) => w.taskId === activeTask.id)
    assert.ok(activeEntry)
    assert.equal(activeEntry.dirty, true)
    assert.equal(activeEntry.activeTask, true)
    assert.equal(activeEntry.safeToRetire, false)
    assert.ok(activeEntry.blockReasons.includes('dirty_uncommitted_changes'))
    assert.ok(activeEntry.blockReasons.includes('active_task:in_progress'))

    const orphanEntry = report.worktrees.find((w) => w.taskDirName === 'orphan-detached')
    assert.ok(orphanEntry)
    assert.equal(orphanEntry.reachableFromRef, false)
    assert.equal(orphanEntry.safeToRetire, false)
    assert.ok(orphanEntry.blockReasons.includes('head_unreachable_from_any_ref'))

    assert.equal(report.evidenceCampaigns.length, 1)
    assert.equal(report.evidenceCampaigns[0].taskId, doneTask.id)
    assert.equal(report.evidenceCampaigns[0].taskStatus, 'done')
    assert.equal(report.summary.safeToRetireCount, 1)

    // Read-only: all 3 worktrees and evidence dir still exist
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).split('worktree ').length - 1, 4)
  } finally {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
