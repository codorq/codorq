import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { pruneStaleWorktrees, type AgentLivenessReaperDeps } from '../src/core/agent-liveness-reaper.js'
import { retireWorktreesOnTaskClose } from '../src/core/worktree-close-retire.js'
import { patchClosedTaskMetadataAsync } from '../src/core/tasks-crud.js'
import { defaultWorktreeDiskReportRunners } from '../src/core/worktree-disk-report.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { withWorktreeOpenFileProbe } from './support/worktree-open-file-probe.js'

// Findings 09851d44 and b494f1d5 on public candidate db76b4ac. A closed task can still hold a
// checkout through unexpired worktreeRetention, and an open task can record its checkout relative
// to the workspace root. Neither the close-time retirement nor the SQLite stale-agent reaper may
// remove such a checkout. Everything below runs in a disposable repository and private data.

const DAY_MS = 24 * 60 * 60 * 1000
const idleRunners = {
  ...defaultWorktreeDiskReportRunners,
  processCwds: () => [],
  processCommands: () => [],
  processOpenFiles: () => ({ openPaths: [], complete: true })
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

async function fixture(name: string) {
  const root = mkdtempSync(join(tmpdir(), `codorq-${name}-`))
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
  const wsId = `ws-${name}`
  await service.upsertWorkspaceAsync({ id: wsId, title: name, paths: [repo] })
  const sqlite = db.getAdapter().requireSqlite()
  const addWorktree = (relativePath: string, branch: string) => {
    mkdirSync(join(repo, relativePath, '..'), { recursive: true })
    git(repo, ['worktree', 'add', '-b', branch, join(repo, relativePath), baseSha])
    return join(repo, relativePath)
  }
  const createTask = (title: string) => service.createTask({ listId: `work::workspace-${wsId}`, title, status: 'draft', priority: 3, metadata: { workspaceId: wsId } })
  // Status and metadata are written directly so no transition hook retires anything on its own.
  const setTask = (id: string, status: string, metadata: Record<string, unknown>) =>
    sqlite.prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(status, JSON.stringify({ workspaceId: wsId, ...metadata }), id)
  const retention = (expiresAt: number) => ({ owner: 'lead-1', reason: 'kept for review', expiresAt: new Date(expiresAt).toISOString(), recordedAt: new Date().toISOString() })
  return { repo, db, service, wsId, sqlite, addWorktree, createTask, setTask, retention }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

function closeDeps(f: Fixture) {
  return {
    getWorkspaceByIdAsync: (id: string) => f.service.findWorkspaceAsync(id),
    getTaskByIdAsync: (id: string) => f.service.getTaskByIdAsync(id),
    getTaskGraphAsync: (listId: string) => f.service.getTaskGraphAsync(listId),
    patchTaskMetadataAsync: async (id: string, patch: Record<string, unknown>) => {
      const current = await f.service.getTaskByIdAsync(id)
      f.sqlite.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...(current?.metadata ?? {}), ...patch }), id)
    }
  }
}

async function closeTask(f: Fixture, id: string, nowMs: number) {
  const task = await f.service.getTaskByIdAsync(id)
  assert.ok(task)
  return retireWorktreesOnTaskClose(closeDeps(f), { task, nextStatus: 'done', workspaceId: f.wsId, actorAgentId: 'lead-1', namespace: 'work', nowMs }, idleRunners)
}

test('closing the last open owner keeps a shared checkout while an earlier closed owner still holds retention', async () => {
  const f = await fixture('shared-close')
  const wtPath = f.addWorktree('.worktrees/agent-1/shared', 'feat/shared')
  const a = f.createTask('A')
  const b = f.createTask('B')
  const now = Date.now()
  f.setTask(a.id, 'done', { worktreePath: wtPath, worktreeRetention: f.retention(now + DAY_MS) })
  f.setTask(b.id, 'done', { worktreePath: wtPath })

  const beforeExpiry = await closeTask(f, b.id, now)
  assert.equal(beforeExpiry.action, 'retained')
  assert.deepEqual(beforeExpiry.retiredPaths, [])
  assert.ok(beforeExpiry.retainedPaths[0].reasons.includes(`shared_with_retained_task:${a.id}`), beforeExpiry.retainedPaths[0].reasons.join('; '))
  assert.equal(existsSync(wtPath), true, 'A was promised the checkout until tomorrow')

  // B's own retention from that refusal and A's retention both lapse: the checkout may now go.
  f.setTask(b.id, 'done', { worktreePath: wtPath })
  const afterExpiry = await closeTask(f, b.id, now + 2 * DAY_MS)
  assert.equal(afterExpiry.action, 'retired')
  assert.deepEqual(afterExpiry.retiredPaths, [wtPath])
  assert.equal(existsSync(wtPath), false)
})

test('the final recheck honours and keeps an explicit hold recorded on the closing task after the first scan', async () => {
  const f = await fixture('late-retention')
  const wtPath = f.addWorktree('.worktrees/agent-1/late', 'feat/late')
  const task = f.createTask('Late retention')
  const now = Date.now()
  f.setTask(task.id, 'done', { worktreePath: wtPath })
  const initial = await f.service.getTaskByIdAsync(task.id)
  assert.ok(initial)
  // The closing row read at the start has no retention; a concurrent writer adds a 30-day hold
  // before removal. It must survive writeback unchanged, not become the default seven-day record.
  const hold = f.retention(now + 30 * DAY_MS)
  f.setTask(task.id, 'done', { worktreePath: wtPath, worktreeRetention: hold })

  const result = await retireWorktreesOnTaskClose(closeDeps(f), { task: initial, nextStatus: 'done', workspaceId: f.wsId, actorAgentId: 'lead-1', namespace: 'work', nowMs: now }, idleRunners)
  assert.equal(result.action, 'retained')
  assert.ok(result.retainedPaths[0].reasons.some((reason) => reason.startsWith('explicit_retention_until_on_recheck:')), result.retainedPaths[0].reasons.join('; '))
  assert.equal(existsSync(wtPath), true)
  const stored = (await f.service.getTaskByIdAsync(task.id))?.metadata?.worktreeRetention as Record<string, unknown>
  assert.deepEqual(
    { owner: stored?.owner, reason: stored?.reason, expiresAt: stored?.expiresAt, autoRecorded: stored?.autoRecorded },
    { owner: hold.owner, reason: hold.reason, expiresAt: hold.expiresAt, autoRecorded: undefined }
  )

  // Eight days on, past any default hold, the explicit 30-day hold still keeps the checkout.
  const dayEight = await closeTask(f, task.id, now + 8 * DAY_MS)
  assert.equal(dayEight.action, 'retained')
  assert.equal(existsSync(wtPath), true)
})

test('the default record never replaces an explicit hold recorded concurrently on a dirty checkout', async () => {
  const f = await fixture('dirty-hold')
  const wtPath = f.addWorktree('.worktrees/agent-1/dirty', 'feat/dirty')
  writeFileSync(join(wtPath, 'scratch.txt'), 'uncommitted\n')
  const task = f.createTask('Dirty retention')
  const now = Date.now()
  f.setTask(task.id, 'done', { worktreePath: wtPath })
  const initial = await f.service.getTaskByIdAsync(task.id)
  assert.ok(initial)
  // The dirty checkout is retained before the final recheck runs, so only the writeback can see a
  // 30-day hold recorded after the initial read. The production writer must keep it exactly.
  const hold = f.retention(now + 30 * DAY_MS)
  f.setTask(task.id, 'done', { worktreePath: wtPath, worktreeRetention: hold })
  const deps = { ...closeDeps(f), patchTaskMetadataAsync: (id: string, patch: Record<string, unknown>, applies?: (current: Record<string, unknown>) => boolean) =>
    patchClosedTaskMetadataAsync({ getAdapter: () => f.db.getAdapter() }, id, patch, applies) }

  const result = await retireWorktreesOnTaskClose(deps, { task: initial, nextStatus: 'done', workspaceId: f.wsId, actorAgentId: 'lead-1', namespace: 'work', nowMs: now }, idleRunners)
  assert.equal(result.action, 'retained')
  assert.ok(result.retainedPaths[0].reasons.includes('dirty_uncommitted_changes'), result.retainedPaths[0].reasons.join('; '))
  assert.ok(result.retainedPaths[0].reasons.some((reason) => reason.startsWith('explicit_retention_until_at_writeback:')), result.retainedPaths[0].reasons.join('; '))
  assert.equal(result.retainedPaths[0].retention.expiresAt, hold.expiresAt)
  const stored = (await f.service.getTaskByIdAsync(task.id))?.metadata?.worktreeRetention
  assert.deepEqual(stored, hold)

  // Eight days on, past any default hold, the explicit 30-day hold still keeps the checkout.
  const dayEight = await retireWorktreesOnTaskClose(deps, { task: (await f.service.getTaskByIdAsync(task.id))!, nextStatus: 'done', workspaceId: f.wsId, actorAgentId: 'lead-1', namespace: 'work', nowMs: now + 8 * DAY_MS }, idleRunners)
  assert.equal(dayEight.action, 'retained')
  assert.equal(existsSync(wtPath), true)
  assert.deepEqual((await f.service.getTaskByIdAsync(task.id))?.metadata?.worktreeRetention, hold)
})

function reaperDeps(f: Fixture): AgentLivenessReaperDeps {
  return { db: f.sqlite, memDb: f.db, getPanePresence: () => null, getAdapter: () => f.db.getAdapter(), options: {} } as unknown as AgentLivenessReaperDeps
}

function expiredAgentWith(f: Fixture, id: string, worktreePath: string) {
  const at = new Date().toISOString()
  f.sqlite.prepare(`INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at, metadata_json)
    VALUES (?, ?, 'claude', ?, '["dev"]', 'expired', ?, ?, ?)`).run(id, f.wsId, id, at, at, JSON.stringify({ worktreePath }))
}

test('branch-only custody in the reaper is limited to the checkout\'s own repository', async t => {
  const f = await fixture('branch-scope')
  // Repository A is the fixture repository; repository B is unrelated but uses the same branch name.
  const repoB = join(f.repo, '..', 'repo-b')
  mkdirSync(repoB, { recursive: true })
  git(repoB, ['init', '-b', 'release'])
  git(repoB, ['config', 'user.email', 'test@example.com'])
  git(repoB, ['config', 'user.name', 'Test'])
  writeFileSync(join(repoB, 'README.md'), 'b\n')
  git(repoB, ['add', 'README.md'])
  git(repoB, ['commit', '-m', 'b'])
  const wsB = 'ws-branch-scope-b'
  await f.service.upsertWorkspaceAsync({ id: wsB, title: 'B', paths: [repoB] })
  const taskB = f.service.createTask({ listId: `work::workspace-${wsB}`, title: 'Release in B', status: 'draft', priority: 3, metadata: { workspaceId: wsB } })
  f.sqlite.prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run('in_progress', JSON.stringify({ workspaceId: wsB, evidence: { branch: 'release' } }), taskB.id)

  const crossRepository = f.addWorktree('.worktrees/agent-c/release', 'release')
  const sameRepository = f.addWorktree('.worktrees/agent-s/hotfix', 'hotfix')
  // Control: an open task in repository A works on `hotfix` from a path of its own.
  f.setTask(f.createTask('Hotfix in A').id, 'in_progress', { evidence: { branch: 'hotfix' } })
  // A workspace with no path proves no repository, so its open task's branch text alone must not
  // borrow the expired agent's repository to hold a checkout there.
  const pathless = f.addWorktree('.worktrees/agent-p/pathless', 'pathless-work')
  const wsPathless = 'ws-branch-scope-pathless'
  await f.service.upsertWorkspaceAsync({ id: wsPathless, title: 'Pathless', paths: [join(f.repo, '..', 'pathless')] })
  f.sqlite.prepare('UPDATE workspaces SET primary_path = NULL WHERE id = ?').run(wsPathless)
  const taskPathless = f.service.createTask({ listId: `work::workspace-${wsPathless}`, title: 'Pathless work', status: 'draft', priority: 3, metadata: { workspaceId: wsPathless } })
  f.sqlite.prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run('in_progress', JSON.stringify({ workspaceId: wsPathless, evidence: { branch: 'pathless-work' } }), taskPathless.id)
  expiredAgentWith(f, 'agent-c', crossRepository)
  expiredAgentWith(f, 'agent-s', sameRepository)
  expiredAgentWith(f, 'agent-p', pathless)

  withWorktreeOpenFileProbe(t, [crossRepository, pathless], { status: 1 }, () => pruneStaleWorktrees(reaperDeps(f)))

  assert.deepEqual(
    { crossRepository: existsSync(crossRepository), sameRepository: existsSync(sameRepository), pathless: existsSync(pathless) },
    { crossRepository: false, sameRepository: true, pathless: false }
  )
})

test('the SQLite reaper keeps checkouts held by a retained closed task or a relative open-task path, and prunes an expired one', async t => {
  const f = await fixture('reaper')
  const retained = f.addWorktree('.worktrees/agent-r/retained', 'feat/retained')
  const relative = f.addWorktree('.worktrees/agent-o/relative', 'feat/relative')
  const lapsed = f.addWorktree('.worktrees/agent-x/lapsed', 'feat/lapsed')
  const now = Date.now()
  f.setTask(f.createTask('Retained').id, 'done', { evidence: { worktree: retained }, worktreeRetention: f.retention(now + DAY_MS) })
  f.setTask(f.createTask('Relative').id, 'in_progress', { evidence: { worktree: '.worktrees/agent-o/relative' } })
  f.setTask(f.createTask('Lapsed').id, 'done', { evidence: { worktree: lapsed }, worktreeRetention: f.retention(now - DAY_MS) })
  expiredAgentWith(f, 'agent-r', retained)
  expiredAgentWith(f, 'agent-o', relative)
  expiredAgentWith(f, 'agent-x', lapsed)

  withWorktreeOpenFileProbe(t, [lapsed], { status: 1 }, () => pruneStaleWorktrees(reaperDeps(f)))

  // Unexpired retention on a closed task protects its checkout, a relative path on an open task
  // resolves to the same checkout, and expired retention no longer protects a clean merged one.
  assert.deepEqual(
    { retained: existsSync(retained), relative: existsSync(relative), lapsed: existsSync(lapsed) },
    { retained: true, relative: true, lapsed: false }
  )
})
