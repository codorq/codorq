import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDbWithConfig } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

// Task 6d2ac582, review finding 855ef672. A tested Git task whose original source is a standalone
// clone recorded only in its source evidence (no top-level worktreePath) closes as retained through
// the real task-update path, and only for the lead bound to the calling transport.
test('an evidence-only standalone clone closes as retained only for the transport-bound lead', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-evidence-only-retained-')))
  let closeDb: (() => Promise<void>) | undefined
  t.after(async () => {
    try { await closeDb?.() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const repo = join(root, 'repo')
  const taskId = 'target'
  const owner = 'original-owner'
  const source = join(repo, '.worktrees', owner, taskId, 'release-compose')
  const branch = 'integration/fixture'
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args
  ], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
    }
  }).trim()
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'accepted candidate')
  const commit = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'update-ref', 'refs/remotes/origin/main', commit)
  mkdirSync(join(source, '..'), { recursive: true })
  // A standalone clone with its own .git, as release-compose and the agents' isolated clones are.
  git(repo, 'clone', '-q', '--no-hardlinks', repo, source)
  git(source, 'checkout', '-q', '-b', branch, commit)
  writeFileSync(join(source, 'keep.txt'), 'untouched by retention')
  const sourceStatus = git(source, 'status', '--porcelain')

  const { db } = await createTestMemoryDbWithConfig({ dbEngine: 'sqlite', dataDir: join(root, 'runtime') })
  closeDb = () => db.close()
  const sqlite = db.getAdapter().requireSqlite()
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work', dataDir: join(root, 'runtime'), schedulerDisabled: true, autoContinueDisabled: true,
    agentWorktree: { enabled: false, baseDir: join(root, 'legacy') }
  }))
  const workspaceId = 'codorq-runtime'
  const listId = `work::workspace-${workspaceId}`
  const lead = 'lead'
  const now = new Date().toISOString()
  sqlite.prepare(`INSERT INTO workspaces (id, title, namespace, primary_path, lead_agent_id, lead_state, created_at, updated_at)
    VALUES (?, 'Fixture', 'work', ?, ?, 'active', ?, ?)`).run(workspaceId, repo, lead, now, now)
  sqlite.prepare('INSERT INTO workspace_paths (workspace_id, path, ord) VALUES (?, ?, 0)').run(workspaceId, repo)
  const insertAgent = sqlite.prepare(`INSERT INTO agent_instances
    (id, workspace_id, family, display_name, role_json, session_id, is_lead, registered_at, updated_at)
    VALUES (?, ?, 'codex', ?, ?, NULL, ?, ?, ?)`)
  insertAgent.run(lead, workspaceId, 'Fixture lead', '["lead"]', 1, now, now)
  insertAgent.run(owner, workspaceId, 'Fixture author', '["dev"]', 0, now, now)
  insertAgent.run('worker', workspaceId, 'Fixture worker', '["dev"]', 0, now, now)
  sqlite.prepare(`INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, 'Fixture', ?, ?)`).run(listId, now, now)
  // As on 2cbb7bbd: the source is named only in evidence; there is no top-level worktreePath.
  const metadata = {
    namespace: 'work', workspaceId, completionPolicy: 'git',
    lastImplementerAgentId: owner, assignedAgentId: owner,
    evidence: { commit, branch, worktreePath: source },
    reviewedCandidate: { commit, branch, approvedBy: 'prior-reviewer', approvedAt: now },
    acceptedCandidate: { commit, branch, qaResultId: 'qa-target', qaAgentId: 'fixture-qa', acceptedAt: now },
    integrationLane: { holderAgentId: owner, candidateCommit: commit, claimedAt: now },
    deliveryPolicy: { requires: ['push'], targetRef: 'refs/heads/main' },
    deliveryReceipt: {
      candidate: { commit, qaResultId: 'qa-target' },
      integration: { state: 'pushed', targetRef: 'refs/heads/main', targetCommit: commit, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: commit }
    }
  }
  sqlite.prepare(`INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json, last_mcp_session_id)
    VALUES (?, ?, 'Tested work with a standalone source', 'tested', ?, ?, ?, 'fixture')`).run(taskId, listId, now, now, JSON.stringify(metadata))
  sqlite.prepare(`INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, candidate_commit, created_at)
    VALUES ('qa-target', ?, ?, 'fixture-qa', 'pass', '[]', ?, ?)`).run(workspaceId, taskId, commit, now)

  const cleanup = {
    state: 'retained', worktreePath: source, sourceCommit: commit, sourceBranch: branch, ownerAgentId: owner,
    approvedBy: lead, reason: 'The integration branch lives in this clone', nextAction: 'Retire after the release ships'
  }
  const receipt = { ...metadata.deliveryReceipt, cleanup }
  const approve = (caller: MemoryService, actorAgentId = lead) =>
    caller.updateTaskAsync({ id: taskId, actorAgentId, metadata: { deliveryReceipt: receipt } })
  const close = (caller: MemoryService, actorAgentId = lead) => caller.updateTaskAsync({ id: taskId, actorAgentId, status: 'done' })
  const leadService = service.withVerifiedActor(lead)

  // Approval: the named lead without a bound transport, another bound agent, and a non-lead are refused.
  await assert.rejects(approve(service), /transport-bound lead/)
  await assert.rejects(approve(service.withVerifiedActor('worker')), /transport-bound lead/)
  await assert.rejects(approve(service.withVerifiedActor('worker'), 'worker'), /current verified workspace lead/)
  assert.equal(((await service.getTaskDetailAsync(taskId))?.metadata?.deliveryReceipt as any)?.cleanup, undefined, 'nothing was written')

  // The approval write cannot introduce or substitute a path.
  await assert.rejects(leadService.updateTaskAsync({
    id: taskId, actorAgentId: lead, metadata: { worktreePath: source, deliveryReceipt: receipt }
  }), /cannot replace the original|worktreePath cannot be added/)

  await approve(leadService)
  assert.equal(((await service.getTaskDetailAsync(taskId))?.metadata?.deliveryReceipt as any)?.cleanup?.state, 'retained')

  // Close: the same rule applies to the tested -> done write.
  await assert.rejects(close(service), /transport-bound lead/)
  await assert.rejects(close(service.withVerifiedActor('worker')), /transport-bound lead/)
  assert.equal((await service.getTaskDetailAsync(taskId))?.status, 'tested')
  const done = await close(leadService)
  assert.equal(done.status, 'done')
  assert.equal(((done.metadata as any)?.deliveryReceipt)?.cleanup?.state, 'retained')
  assert.equal((done.metadata as any)?.worktreePath, undefined, 'no path was added')

  // Retention touched nothing.
  assert.equal(readFileSync(join(source, 'keep.txt'), 'utf8'), 'untouched by retention')
  assert.equal(git(source, 'status', '--porcelain'), sourceStatus)
  assert.equal(git(source, 'rev-parse', 'HEAD'), commit)
})

// The MCP task_update entry point refuses an evidence-only retained write from a transport with no
// bound actor before it reaches the core, the same way it already treats shared custody.
test('MCP task_update refuses an evidence-only retained cleanup from an unbound transport', async t => {
  const { startMcpHttpServer } = await import('../src/mcp/server.js')
  const { createTestMemoryDb } = await import('./support/memory-db.js')
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    schedulerDisabled: true, backgroundTimersDisabled: true, semantic: { enabled: false } as any
  })
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-evidence-only-mcp-')))
  const runtime = await startMcpHttpServer(service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' })
  t.after(async () => {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
  const task = await service.createTaskAsync({ listId: 'work::workspace-ws1', title: 'Evidence-only source', metadata: { workspaceId: 'ws1' } })
  const post = (body: unknown, sessionId?: string) => fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', connection: 'close',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
    body: JSON.stringify(body)
  })
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } } })
  const sessionId = init.headers.get('mcp-session-id')
  assert.ok(sessionId)
  const response = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'task_update', arguments: {
    taskId: task.id, actorAgentId: 'lead',
    metadata: { deliveryReceipt: { cleanup: { state: 'retained', worktreePath: '/tmp/ws1/.worktrees/owner/x/source' } } }
  } } }, sessionId)
  const text = await response.text()
  assert.match(text, /evidence-only retained source requires the transport-bound actor/)
  assert.equal(((await service.getTaskDetailAsync(task.id))?.metadata?.deliveryReceipt as any)?.cleanup, undefined, 'nothing was written')
})

// Task 7b65793f: the original clone now checks out another tested task's accepted branch. The
// real task-update path loads that co-resident record and retains the first source in place.
test('a standalone clone serving another accepted task at HEAD closes as retained through task_update', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-co-resident-retained-')))
  let closeDb: (() => Promise<void>) | undefined
  t.after(async () => {
    try { await closeDb?.() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const repo = join(root, 'repo')
  const owner = 'original-owner'
  const source = join(repo, '.worktrees', owner, 'target')
  const branch = 'dev/target'
  const otherBranch = 'dev/other'
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args
  ], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
    }
  }).trim()
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'accepted candidate')
  const commit = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'update-ref', 'refs/remotes/origin/main', commit)
  mkdirSync(join(source, '..'), { recursive: true })
  git(repo, 'clone', '-q', '--no-hardlinks', repo, source)
  git(source, 'checkout', '-q', '-b', branch, commit)
  git(source, 'checkout', '-q', '-b', otherBranch)
  git(source, 'commit', '-q', '--allow-empty', '-m', 'other accepted task')
  const otherCommit = git(source, 'rev-parse', 'HEAD')

  const { db } = await createTestMemoryDbWithConfig({ dbEngine: 'sqlite', dataDir: join(root, 'runtime') })
  closeDb = () => db.close()
  const sqlite = db.getAdapter().requireSqlite()
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work', dataDir: join(root, 'runtime'), schedulerDisabled: true, autoContinueDisabled: true,
    agentWorktree: { enabled: false, baseDir: join(root, 'legacy') }
  }))
  const workspaceId = 'codorq-runtime'
  const listId = `work::workspace-${workspaceId}`
  const lead = 'lead'
  const now = new Date().toISOString()
  sqlite.prepare(`INSERT INTO workspaces (id, title, namespace, primary_path, lead_agent_id, lead_state, created_at, updated_at)
    VALUES (?, 'Fixture', 'work', ?, ?, 'active', ?, ?)`).run(workspaceId, repo, lead, now, now)
  sqlite.prepare('INSERT INTO workspace_paths (workspace_id, path, ord) VALUES (?, ?, 0)').run(workspaceId, repo)
  const insertAgent = sqlite.prepare(`INSERT INTO agent_instances
    (id, workspace_id, family, display_name, role_json, session_id, is_lead, registered_at, updated_at)
    VALUES (?, ?, 'codex', ?, ?, NULL, ?, ?, ?)`)
  insertAgent.run(lead, workspaceId, 'Fixture lead', '["lead"]', 1, now, now)
  insertAgent.run(owner, workspaceId, 'Fixture author', '["dev"]', 0, now, now)
  sqlite.prepare(`INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, 'Fixture', ?, ?)`).run(listId, now, now)
  const relative = source.slice(repo.length + 1)
  const metadata = {
    namespace: 'work', workspaceId, completionPolicy: 'git',
    lastImplementerAgentId: owner, assignedAgentId: owner,
    evidence: { commit, branch, worktree: relative },
    reviewedCandidate: { commit, branch, approvedBy: 'prior-reviewer', approvedAt: now },
    acceptedCandidate: { commit, branch, qaResultId: 'qa-target', qaAgentId: 'fixture-qa', acceptedAt: now },
    integrationLane: { holderAgentId: owner, candidateCommit: commit, claimedAt: now },
    deliveryPolicy: { requires: ['push'], targetRef: 'refs/heads/main' },
    deliveryReceipt: {
      candidate: { commit, qaResultId: 'qa-target' },
      integration: { state: 'pushed', targetRef: 'refs/heads/main', targetCommit: commit, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: commit }
    }
  }
  const insertTask = sqlite.prepare(`INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json, last_mcp_session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'fixture')`)
  insertTask.run('target', listId, 'Tested work whose clone now serves another task', 'tested', now, now, JSON.stringify(metadata))
  sqlite.prepare(`INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, candidate_commit, created_at)
    VALUES ('qa-target', ?, 'target', 'fixture-qa', 'pass', '[]', ?, ?)`).run(workspaceId, commit, now)

  const cleanup = {
    state: 'retained', worktreePath: source, sourceCommit: commit, sourceBranch: branch, ownerAgentId: owner,
    approvedBy: lead, reason: 'The clone now serves another accepted task', nextAction: 'Retire after both sources ship'
  }
  const leadService = service.withVerifiedActor(lead)
  const approve = () => leadService.updateTaskAsync({ id: 'target', actorAgentId: lead, metadata: { deliveryReceipt: { ...metadata.deliveryReceipt, cleanup } } })

  // An unrecorded or not yet accepted branch at HEAD is refused.
  await assert.rejects(approve(), /accepted source identity/)
  const other = { namespace: 'work', workspaceId, completionPolicy: 'git', evidence: { commit: otherCommit, branch: otherBranch, worktree: relative },
    acceptedCandidate: { commit: otherCommit, branch: otherBranch, qaResultId: 'qa-other' } }
  insertTask.run('other', listId, 'Other accepted work in the same clone', 'ready_for_qa', now, now, JSON.stringify(other))
  await assert.rejects(approve(), /accepted source identity/, 'a co-resident task must be tested or done')
  sqlite.prepare(`UPDATE tasks SET status = 'tested' WHERE id = 'other'`).run()

  await approve()
  const done = await leadService.updateTaskAsync({ id: 'target', actorAgentId: lead, status: 'done' })
  assert.equal(done.status, 'done')
  assert.equal(((done.metadata as any)?.deliveryReceipt)?.cleanup?.state, 'retained')
  assert.equal(git(source, 'symbolic-ref', 'HEAD'), `refs/heads/${otherBranch}`, 'HEAD still serves the other task')
  assert.equal(git(source, 'rev-parse', 'HEAD'), otherCommit)
  assert.equal(git(source, 'rev-parse', `refs/heads/${branch}`), commit)
  assert.equal(git(source, 'status', '--porcelain'), '')
})

for (const engine of ['sqlite', 'postgres'] as const) test(`${engine}: co-resident accepted sources load only other tested/done tasks of the same list`, async t => {
  const { loadCoResidentSourcesPostgres, loadCoResidentSourcesSqlite } = await import('../src/core/retained-source.js')
  const { createTestMemoryDb } = await import('./support/memory-db.js')
  const db = await createTestMemoryDb(engine === 'postgres'
    ? { dbEngine: 'postgres', postgres: { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false } } as any
    : {})
  t.after(() => db.close())
  const now = new Date().toISOString()
  const accepted = (c: string) => JSON.stringify({ evidence: { commit: c, branch: 'b-' + c, worktree: 'w' }, acceptedCandidate: { commit: c, branch: 'b-' + c } })
  const rows: Array<[string, string, string, string]> = [
    ['target', 'list-a', 'tested', accepted('1'.repeat(40))],
    ['other-tested', 'list-a', 'tested', accepted('2'.repeat(40))],
    ['other-done', 'list-a', 'done', accepted('3'.repeat(40))],
    ['other-qa', 'list-a', 'ready_for_qa', accepted('4'.repeat(40))],
    ['foreign', 'list-b', 'tested', accepted('5'.repeat(40))],
    ['mismatch', 'list-a', 'tested', JSON.stringify({ evidence: { commit: '6'.repeat(40), branch: 'x' }, acceptedCandidate: { commit: '7'.repeat(40), branch: 'x' } })]
  ]
  let sources
  if (engine === 'sqlite') {
    const sqlite = db.getAdapter().requireSqlite()
    for (const list of ['list-a', 'list-b']) sqlite.prepare(`INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, 'L', ?, ?)`).run(list, now, now)
    for (const [id, list, status, meta] of rows) sqlite.prepare(`INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json)
      VALUES (?, ?, 'T', ?, ?, ?, ?)`).run(id, list, status, now, now, meta)
    sources = loadCoResidentSourcesSqlite(sqlite, 'target')
  } else {
    const pool = db.getAdapter().requirePostgres()
    for (const list of ['list-a', 'list-b']) await pool.query(`INSERT INTO task_lists (id, title, created_at, updated_at) VALUES ($1, 'L', $2, $2)`, [list, now])
    for (const [id, list, status, meta] of rows) await pool.query(`INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json)
      VALUES ($1, $2, 'T', $3, $4, $4, $5)`, [id, list, status, now, meta])
    sources = await loadCoResidentSourcesPostgres(pool, 'target')
  }
  assert.deepEqual(sources.map(s => s.taskId).sort(), ['other-done', 'other-tested'])
})
