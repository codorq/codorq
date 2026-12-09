import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { MemoryService } from '../src/core/service.js'
import { assertDeliveryKeyWrites } from '../src/core/delivery-guards.js'
import { assertRetainedCleanupWrite, retainedSourceProblems } from '../src/core/retained-source.js'
import {
  defaultSourceWorktreeRecoveryFs,
  recoverMissingSourceWorktreeAsync,
  type SourceWorktreeRecoveryDeps,
  type SourceWorktreeRecoveryWorkspace
} from '../src/core/source-worktree-recovery.js'
import { resolveStrictTransportLeadActorForRecovery } from '../src/core/strict-recovery-actor.js'
import { createTestMemoryDbWithConfig } from './support/memory-db.js'

// Disposable fixture Git, shared by the SQLite, PostgreSQL mock, and PostgreSQL integration cases.
function createRecoveryFixture(layout: 'project-local' | 'container' = 'project-local') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-src-recovery-')))
  const container = join(root, 'container')
  const repo = layout === 'container' ? join(container, 'repo') : join(root, 'repo')
  const taskId = 'task-recover'
  const owner = 'dev-owner'
  const branch = 'feat/recovered-source'
  const source = layout === 'container'
    ? join(container, 'worktrees', owner, taskId, 'source')
    : join(repo, '.worktrees', owner, taskId, 'source')

  const fixtureEnv = { ...process.env }
  for (const key of Object.keys(fixtureEnv)) if (key.startsWith('GIT_')) delete fixtureEnv[key]
  Object.assign(fixtureEnv, {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0'
  })
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', cwd, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: fixtureEnv }
    ).trim()

  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'accepted candidate')
  const commit = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'update-ref', 'refs/remotes/origin/main', commit)
  mkdirSync(join(source, '..'), { recursive: true })
  git(repo, 'worktree', 'add', '-q', '-b', branch, source, commit)
  writeFileSync(join(source, 'artifact.txt'), 'kept')

  const db = new Database(':memory:')
  db.exec('CREATE TABLE workspaces (id TEXT PRIMARY KEY, primary_path TEXT, lead_agent_id TEXT, lead_state TEXT, metadata_json TEXT)')
  db.exec('CREATE TABLE agent_instances (id TEXT PRIMARY KEY, workspace_id TEXT, role_json TEXT, status TEXT)')
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, updated_at TEXT, metadata_json TEXT, list_id TEXT)')

  const metadata: Record<string, unknown> = {
    workspaceId: 'ws',
    completionPolicy: 'git',
    lastImplementerAgentId: owner,
    reviewedCandidate: { commit, branch },
    acceptedCandidate: { commit, branch, qaResultId: 'qa-pass' },
    evidence: { commit, branch, worktreePath: source },
    integrationLane: { holderAgentId: owner },
    deliveryReceipt: {
      candidate: { commit, qaResultId: 'qa-pass' },
      integration: { targetRef: 'main', targetCommit: commit, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'main', oid: commit },
      ci: { state: 'passed', commit, runRefs: ['ci-1'] }
    }
  }
  const task: any = {
    id: taskId,
    listId: 'work::workspace-ws',
    title: 'Recover missing source binding',
    status: 'tested',
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: 'v1',
    priority: 0,
    complexity: 1,
    metadata
  }
  const wsMetadata = layout === 'container' ? { workspaceContainer: container } : null
  db.prepare('INSERT INTO workspaces VALUES (?, ?, ?, ?, ?)').run(
    'ws',
    repo,
    'lead',
    'active',
    wsMetadata ? JSON.stringify(wsMetadata) : null
  )
  db.prepare('INSERT INTO agent_instances VALUES (?, ?, ?, ?)').run('lead', 'ws', JSON.stringify(['lead']), 'active')
  db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)').run(
    task.id,
    task.status,
    task.updatedAt,
    JSON.stringify(metadata),
    task.listId
  )

  const workspace: SourceWorktreeRecoveryWorkspace = {
    id: 'ws',
    leadAgentId: 'lead',
    leadState: 'active',
    primaryPath: repo,
    metadata: wsMetadata
  }
  const leadActor: any = { id: 'lead', workspaceId: 'ws', status: 'active', roles: ['lead'], family: 'antigravity' }
  const qaResult: any = { id: 'qa-pass', taskId, workspaceId: 'ws', outcome: 'pass', candidateCommit: commit }
  const events: any[] = []
  const published: any[] = []

  const deps: SourceWorktreeRecoveryDeps = {
    adapter: { engine: 'sqlite', requireSqlite: () => db } as any,
    namespace: 'work',
    verifiedActorAgentId: 'lead',
    now: () => '2026-11-17T07:00:00.000Z',
    getTaskByIdAsync: async (id) => (id === task.id ? task : null),
    getAgentInstanceByIdAsync: async (id) => (id === leadActor.id ? leadActor : null),
    getWorkspaceByIdAsync: async (id) => (id === workspace.id ? workspace : null),
    getQaResultByIdAsync: async (id) => (id === qaResult.id ? qaResult : null),
    insertTaskEvent: (...args) => { events.push(args) },
    insertTaskEventAsync: async () => { throw new Error('unexpected pg event') },
    invalidateCaches: () => {},
    publishTaskUpdated: (_ws, payload) => { published.push(payload) }
  }

  return {
    root,
    container,
    repo,
    source,
    commit,
    branch,
    taskId,
    owner,
    db,
    task,
    workspace,
    leadActor,
    qaResult,
    deps,
    events,
    published,
    git,
    dispose: () => {
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
}

function createPgMock(f: ReturnType<typeof createRecoveryFixture>) {
  const state = {
    wsRow: {
      id: 'ws',
      primary_path: f.repo as string | null,
      lead_agent_id: 'lead',
      lead_state: 'active',
      metadata_json: f.workspace.metadata ? JSON.stringify(f.workspace.metadata) : null
    },
    actorRow: { id: 'lead', workspace_id: 'ws', role_json: JSON.stringify(['lead']), status: 'active' },
    taskStatus: 'tested',
    taskUpdatedAt: f.task.updatedAt as string,
    taskListId: f.task.listId as string,
    taskMetadataJson: JSON.stringify(f.task.metadata),
    begun: false,
    committed: false,
    rolledBack: false,
    released: false,
    discarded: false,
    pgEvents: 0,
    onBegin: undefined as (() => void) | undefined
  }
  const pgClient = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql === 'BEGIN') {
        state.begun = true
        state.onBegin?.()
        return { rows: [] }
      }
      if (sql === 'COMMIT') { state.committed = true; return { rows: [] } }
      if (sql === 'ROLLBACK') { state.rolledBack = true; return { rows: [] } }
      if (sql.includes('FROM workspaces')) {
        return { rows: params[0] === state.wsRow.id ? [state.wsRow] : [] }
      }
      if (sql.includes('FROM agent_instances')) {
        return { rows: params[0] === state.actorRow.id ? [state.actorRow] : [] }
      }
      if (sql.includes('FROM tasks') && sql.includes('FOR UPDATE')) {
        return {
          rows: params[0] === f.taskId
            ? [{ status: state.taskStatus, version_matches: state.taskUpdatedAt === params[1], list_id: state.taskListId }]
            : []
        }
      }
      if (sql.startsWith('UPDATE tasks')) {
        const [nextMetaJson, nextUpdatedAt, id, expectedVersion, workspaceId, listId, expectedMetaJson] = params as string[]
        if (
          id !== f.taskId ||
          expectedVersion !== state.taskUpdatedAt ||
          state.taskStatus !== 'tested' ||
          workspaceId !== 'ws' ||
          listId !== state.taskListId ||
          expectedMetaJson !== state.taskMetadataJson
        ) {
          return { rowCount: 0 }
        }
        state.taskMetadataJson = nextMetaJson
        state.taskUpdatedAt = nextUpdatedAt
        return { rowCount: 1 }
      }
      throw new Error(`Unexpected SQL in PG mock: ${sql}`)
    },
    release: (discard?: boolean) => {
      state.released = true
      state.discarded = Boolean(discard)
    }
  }
  const pgDeps: SourceWorktreeRecoveryDeps = {
    ...f.deps,
    adapter: {
      engine: 'postgres',
      requirePostgres: () => ({ connect: async () => pgClient })
    } as any,
    insertTaskEvent: () => { throw new Error('sqlite event writer must not run on postgres') },
    insertTaskEventAsync: async (_listId, _taskId, eventType, _actor, _payload, actorAgentId, client) => {
      assert.match(eventType, /^source_worktree_(recovered|rebound)$/)
      assert.equal(actorAgentId, 'lead')
      assert.equal(client, pgClient)
      state.pgEvents += 1
    }
  }
  return { state, pgClient, pgDeps }
}

const baseInput = (taskId: string) => ({
  taskId,
  workspaceId: 'ws',
  expectedVersion: 'v1',
  reason: 'Backfill missing top-level metadata.worktreePath after legacy promotion',
  actorAgentId: 'lead'
})

test('current verified lead recovers missing top-level worktreePath, preserves evidence/receipt, and unblocks retained cleanup', async () => {
  const f = createRecoveryFixture()
  try {
    const result = await recoverMissingSourceWorktreeAsync(f.deps, baseInput(f.taskId))
    assert.equal(result.status, 'tested')
    assert.equal(result.worktreePath, f.source)
    assert.equal(result.sourceWorktreeRecovery.originalWorktreePath, null)
    assert.equal(result.sourceWorktreeRecovery.originalWorktreePathAbsent, true)
    assert.equal(result.sourceWorktreeRecovery.recoveredWorktreePath, f.source)
    assert.equal(result.sourceWorktreeRecovery.recoveredBy, 'lead')
    assert.equal(result.sourceWorktreeRecovery.sourceCommit, f.commit)
    assert.equal(result.sourceWorktreeRecovery.sourceBranch, f.branch)
    assert.equal(result.sourceWorktreeRecovery.qaResultId, 'qa-pass')
    assert.equal(result.sourceWorktreeRecovery.sourceOwnerAgentId, f.owner)

    const row = f.db.prepare('SELECT status, updated_at, metadata_json FROM tasks WHERE id = ?').get(f.taskId) as any
    const saved = JSON.parse(row.metadata_json)
    assert.equal(row.status, 'tested')
    assert.equal(row.updated_at, '2026-11-17T07:00:00.000Z')
    assert.equal(saved.worktreePath, f.source)
    assert.deepEqual(saved.acceptedCandidate, f.task.metadata.acceptedCandidate)
    assert.deepEqual(saved.reviewedCandidate, f.task.metadata.reviewedCandidate)
    assert.deepEqual(saved.evidence, f.task.metadata.evidence)
    assert.deepEqual(saved.integrationLane, f.task.metadata.integrationLane)
    assert.deepEqual(saved.deliveryReceipt, f.task.metadata.deliveryReceipt)

    assert.equal(f.events.length, 1)
    assert.equal(f.events[0][2], 'source_worktree_recovered')
    assert.equal(f.events[0][5], 'lead')
    assert.equal(f.published.length, 1)

    const retainedMeta = {
      ...saved,
      deliveryReceipt: {
        ...saved.deliveryReceipt,
        cleanup: {
          state: 'retained',
          worktreePath: f.source,
          sourceCommit: f.commit,
          sourceBranch: f.branch,
          reason: 'Consumer task depends on source worktree',
          ownerAgentId: f.owner,
          nextAction: 'Retire after consumer completes',
          approvedBy: 'lead'
        }
      }
    }
    assert.deepEqual(
      retainedSourceProblems(retainedMeta.deliveryReceipt.cleanup, {
        taskId: f.taskId,
        sourceMetadata: saved,
        workspace: { id: 'ws', primaryPath: f.repo, leadAgentId: 'lead' }
      }),
      []
    )
    assertRetainedCleanupWrite({
      taskId: f.taskId,
      sourceMetadata: saved,
      workspace: { id: 'ws', primaryPath: f.repo, leadAgentId: 'lead' },
      currentStatus: 'tested',
      nextStatus: 'done',
      nextMetadata: retainedMeta,
      actor: f.leadActor
    })

    // Second recovery is rejected because worktreePath is now bound.
    f.task.metadata = saved
    f.task.updatedAt = row.updated_at
    await assert.rejects(
      recoverMissingSourceWorktreeAsync(f.deps, { ...baseInput(f.taskId), expectedVersion: row.updated_at }),
      /SOURCE_WORKTREE_RECOVERY_ALREADY_BOUND/
    )
  } finally {
    f.dispose()
  }
})

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`configured workspaceContainer layout succeeds through commit-boundary revalidation (${engine})`, async () => {
    const f = createRecoveryFixture('container')
    try {
      if (engine === 'postgres') {
        const { state, pgDeps } = createPgMock(f)
        const res = await recoverMissingSourceWorktreeAsync(pgDeps, baseInput(f.taskId))
        assert.equal(res.worktreePath, f.source)
        assert.equal(state.committed, true)
        assert.equal(state.pgEvents, 1)
      } else {
        const res = await recoverMissingSourceWorktreeAsync(f.deps, baseInput(f.taskId))
        assert.equal(res.worktreePath, f.source)
        assert.equal(f.events.length, 1)
      }
    } finally {
      f.dispose()
    }
  })
}

test('postgres transaction path locks workspace/actor/task, validates CAS, commits, and releases client', async () => {
  const f = createRecoveryFixture()
  try {
    const { state, pgDeps } = createPgMock(f)
    const res = await recoverMissingSourceWorktreeAsync(pgDeps, baseInput(f.taskId))
    assert.equal(res.worktreePath, f.source)
    assert.equal(state.pgEvents, 1)
    assert.equal(state.begun, true)
    assert.equal(state.committed, true)
    assert.equal(state.rolledBack, false)
    assert.equal(state.released, true)
    assert.equal(state.discarded, false)
    assert.equal(JSON.parse(state.taskMetadataJson).worktreePath, f.source)
  } finally {
    f.dispose()
  }
})

test('postgres recovery accepts the API version and refuses microsecond drift without writing', async () => {
  const f = createRecoveryFixture()
  try {
    const { db, config } = await createTestMemoryDbWithConfig({ dbEngine: 'postgres' })
    try {
      const pool = db.getAdapter().requirePostgres()
      const schema = await pool.query<{ name: string }>('SELECT current_schema() AS name')
      assert.match(config.postgres.schema ?? '', /^codorq_test_/)
      assert.equal(schema.rows[0].name, config.postgres.schema)

      const { id: taskId, listId, createdAt, title, metadata } = f.task
      const version = '2026-11-17T06:00:00.123Z'
      await pool.query(
        `INSERT INTO workspaces (id, title, namespace, primary_path, lead_agent_id, lead_state, created_at, updated_at)
         VALUES ('ws', 'Recovery fixture', 'work', $1, 'lead', 'active', $2, $2)`,
        [f.repo, createdAt]
      )
      await pool.query(
        `INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, registered_at, updated_at)
         VALUES ('lead', 'ws', 'antigravity', 'Fixture lead', '["lead"]', $1, $1)`,
        [createdAt]
      )
      await pool.query(
        'INSERT INTO task_lists (id, title, created_at, updated_at) VALUES ($1, $2, $3, $3)',
        [listId, title, createdAt]
      )
      await pool.query(
        `INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json)
         VALUES ($1, $2, $3, 'tested', $4, $5, $6)`,
        [taskId, listId, title, createdAt, version, JSON.stringify(metadata)]
      )
      await pool.query(
        `INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, candidate_commit, created_at)
         VALUES ('qa-pass', 'ws', $1, 'fixture-qa', 'pass', '[]', $2, $3)`,
        [taskId, f.commit, createdAt]
      )

      const service = new MemoryService(db).withVerifiedActor('lead')
      const initial = await service.getTaskDetailAsync(taskId)
      assert.ok(initial)
      assert.equal(initial.updatedAt, version)
      const input = { ...baseInput(taskId), expectedVersion: initial.updatedAt }
      const auditEvents = () => pool.query<{ actor_agent_id: string }>(
        "SELECT actor_agent_id FROM task_events WHERE task_id = $1 AND event_type = 'source_worktree_recovered'",
        [taskId]
      )

      await pool.query("UPDATE tasks SET updated_at = updated_at + interval '1 microsecond' WHERE id = $1", [taskId])
      // The API token still matches preflight. PostgreSQL must detect the drift at the lock.
      assert.equal((await service.getTaskDetailAsync(taskId))?.updatedAt, input.expectedVersion)
      const taskRow = () => pool.query<{ status: string; version: string; metadata_json: string }>(
        'SELECT status, updated_at::text AS version, metadata_json FROM tasks WHERE id = $1', [taskId]
      )
      const drifted = (await taskRow()).rows[0]
      await assert.rejects(service.recoverMissingSourceWorktreeAsync(input), /SOURCE_WORKTREE_RECOVERY_VERSION_CONFLICT/)
      assert.deepEqual((await taskRow()).rows[0], drifted)
      assert.deepEqual((await auditEvents()).rows, [])

      await pool.query('UPDATE tasks SET updated_at = $2 WHERE id = $1', [taskId, version])
      const result = await service.recoverMissingSourceWorktreeAsync(input)
      assert.equal(result.worktreePath, f.source)
      const saved = await service.getTaskDetailAsync(taskId)
      assert.equal(saved?.status, 'tested')
      assert.equal(saved?.metadata?.worktreePath, f.source)
      assert.deepEqual(saved?.metadata?.acceptedCandidate, metadata.acceptedCandidate)
      assert.deepEqual(saved?.metadata?.sourceWorktreeRecovery, result.sourceWorktreeRecovery)
      assert.deepEqual((await auditEvents()).rows, [{ actor_agent_id: 'lead' }])
    } finally {
      await db.close()
    }
  } finally {
    f.dispose()
  }
})

test('audit failure rolls back SQLite recovery write', async () => {
  const f = createRecoveryFixture()
  try {
    f.deps.insertTaskEvent = () => { throw new Error('audit sink failed') }
    await assert.rejects(recoverMissingSourceWorktreeAsync(f.deps, baseInput(f.taskId)), /audit sink failed/)
    const row = f.db.prepare('SELECT updated_at, metadata_json FROM tasks WHERE id = ?').get(f.taskId) as any
    assert.equal(row.updated_at, 'v1')
    assert.equal(JSON.parse(row.metadata_json).worktreePath, undefined)
    assert.equal(JSON.parse(row.metadata_json).sourceWorktreeRecovery, undefined)
  } finally {
    f.dispose()
  }
})

test('commit-boundary authority, workspace-root, and post-preflight source drift refuse atomically on SQLite and PostgreSQL', async () => {
  for (const engine of ['sqlite', 'postgres'] as const) {
    for (const drift of [
      'lead-transfer',
      'actor-deactivated',
      'primary-path-null',
      'container-drift',
      'container-invalid',
      'branch-drift',
      'head-drift'
    ] as const) {
      const f = createRecoveryFixture(drift === 'container-drift' || drift === 'container-invalid' ? 'container' : 'project-local')
      try {
        const pg = engine === 'postgres' ? createPgMock(f) : null
        const targetDeps = pg ? pg.pgDeps : f.deps

        const injectDrift = () => {
          if (drift === 'lead-transfer') {
            if (pg) pg.state.wsRow.lead_agent_id = 'new-lead'
            else f.db.prepare('UPDATE workspaces SET lead_agent_id = ? WHERE id = ?').run('new-lead', 'ws')
          }
          if (drift === 'actor-deactivated') {
            if (pg) pg.state.actorRow.status = 'inactive'
            else f.db.prepare('UPDATE agent_instances SET status = ? WHERE id = ?').run('inactive', 'lead')
          }
          if (drift === 'primary-path-null') {
            if (pg) pg.state.wsRow.primary_path = null
            else f.db.prepare('UPDATE workspaces SET primary_path = NULL WHERE id = ?').run('ws')
          }
          if (drift === 'container-drift') {
            // f.root still contains f.repo, so resolveWorkspaceWorkRoots succeeds and hits WORKSPACE_DRIFT.
            const shifted = JSON.stringify({ workspaceContainer: f.root })
            if (pg) pg.state.wsRow.metadata_json = shifted
            else f.db.prepare('UPDATE workspaces SET metadata_json = ? WHERE id = ?').run(shifted, 'ws')
          }
          if (drift === 'container-invalid') {
            const invalid = JSON.stringify({ workspaceContainer: join(f.root, 'other-container') })
            if (pg) pg.state.wsRow.metadata_json = invalid
            else f.db.prepare('UPDATE workspaces SET metadata_json = ? WHERE id = ?').run(invalid, 'ws')
          }
          if (drift === 'branch-drift') {
            f.git(f.source, 'checkout', '-q', '-b', 'feat/drifted-branch')
          }
          if (drift === 'head-drift') {
            f.git(f.source, 'commit', '-q', '--allow-empty', '-m', 'drifted commit')
          }
        }

        if (pg) {
          // Fires inside BEGIN after initial preflight has already succeeded.
          pg.state.onBegin = injectDrift
        } else {
          // For SQLite, inject drift right as the transaction starts via insertTaskEvent? No — before UPDATE!
          // Hook `now()` which runs immediately after initial preflight succeeds and before `db.transaction`.
          targetDeps.now = () => {
            injectDrift()
            return '2026-11-17T07:00:00.000Z'
          }
        }

        const expectedErr =
          drift === 'lead-transfer' || drift === 'actor-deactivated'
            ? /SOURCE_WORKTREE_RECOVERY_CURRENT_LEAD_REQUIRED/
            : drift === 'primary-path-null' || drift === 'container-drift'
              ? /SOURCE_WORKTREE_RECOVERY_WORKSPACE_DRIFT/
              : drift === 'container-invalid'
                ? /does not contain the repository/
                : /worktree HEAD\/branch/
        await assert.rejects(recoverMissingSourceWorktreeAsync(targetDeps, baseInput(f.taskId)), expectedErr)
        assert.equal(f.events.length, 0)
        if (pg) {
          assert.equal(pg.state.begun, true)
          assert.equal(pg.state.pgEvents, 0)
          assert.equal(pg.state.committed, false)
          assert.equal(pg.state.rolledBack, true)
          assert.equal(pg.state.released, true)
          assert.equal(JSON.parse(pg.state.taskMetadataJson).worktreePath, undefined)
        } else {
          const row = f.db.prepare('SELECT updated_at, metadata_json FROM tasks WHERE id = ?').get(f.taskId) as any
          assert.equal(row.updated_at, 'v1')
          assert.equal(JSON.parse(row.metadata_json).worktreePath, undefined)
        }
      } finally {
        f.dispose()
      }
    }
  }
})

test('ordinary task_update cannot backfill/change worktreePath on tested Git tasks or forge sourceWorktreeRecovery', () => {
  const leadActor = { id: 'lead', roles: ['lead'], isLead: true }
  assert.throws(
    () =>
      assertDeliveryKeyWrites({
        taskId: 'task-1',
        explicitMetadata: { worktreePath: '/tmp/wt' },
        currentMetadata: { workspaceId: 'ws', completionPolicy: 'git', acceptedCandidate: { commit: 'abc' } },
        actor: leadActor,
        currentStatus: 'tested',
        nextStatus: 'tested'
      }),
    /metadata\.worktreePath cannot be added or changed by ordinary task_update; use task_recover_source_worktree/
  )
  assert.throws(
    () =>
      assertDeliveryKeyWrites({
        taskId: 'task-1',
        explicitMetadata: { worktreePath: '/tmp/wt-2' },
        currentMetadata: { workspaceId: 'ws', completionPolicy: 'git', worktreePath: '/tmp/wt-1', acceptedCandidate: { commit: 'abc' } },
        actor: leadActor,
        currentStatus: 'tested',
        nextStatus: 'done'
      }),
    /metadata\.worktreePath cannot be added or changed by ordinary task_update; use task_recover_source_worktree/
  )
  assert.throws(
    () =>
      assertDeliveryKeyWrites({
        taskId: 'task-1',
        explicitMetadata: { sourceWorktreeRecovery: { originalWorktreePathAbsent: true } },
        currentMetadata: { workspaceId: 'ws' },
        actor: leadActor
      }),
    /metadata\.sourceWorktreeRecovery is written by the runtime, not by task_update/
  )
})

test('strict MCP transport resolver fails closed on revalidation errors, unbound, ambiguous, or mismatched callers', async () => {
  const baseService = {
    getRuntimeSessionByMcpTransportIdAsync: async (sid: string) =>
      sid === 't-1' ? ({ sessionId: 'r-1', agentId: 'lead', workspaceId: 'ws' } as any) : null,
    getRuntimeSessionByIdAsync: async (rid: string) =>
      rid === 'r-1' ? ({ sessionId: 'r-1', agentId: 'lead', workspaceId: 'ws' } as any) : null,
    getMcpTransportSessionIdForRuntimeSessionAsync: async (rid: string) => (rid === 'r-1' ? 't-1' : null)
  }

  assert.equal(
    await resolveStrictTransportLeadActorForRecovery(baseService, {
      sessionId: 't-1',
      workspaceId: 'ws',
      boundRuntimeSessionId: 'r-1',
      claimedActorAgentId: 'lead'
    }),
    'lead'
  )

  await assert.rejects(
    resolveStrictTransportLeadActorForRecovery(baseService, {
      sessionId: 't-1',
      workspaceId: 'ws',
      boundRuntimeSessionId: 'r-1',
      transportRevalidationFailed: true
    }),
    /SOURCE_WORKTREE_RECOVERY_TRANSPORT_REVALIDATION_FAILED/
  )

  await assert.rejects(
    resolveStrictTransportLeadActorForRecovery(
      {
        ...baseService,
        getRuntimeSessionByMcpTransportIdAsync: async () => { throw new Error('transport lookup failed') }
      },
      { sessionId: 't-1', workspaceId: 'ws' }
    ),
    /transport lookup failed/
  )

  await assert.rejects(
    resolveStrictTransportLeadActorForRecovery(
      {
        ...baseService,
        getMcpTransportSessionIdForRuntimeSessionAsync: async () => { throw new Error('revalidation lookup failed') }
      },
      { sessionId: 't-1', workspaceId: 'ws', boundRuntimeSessionId: 'r-1' }
    ),
    /revalidation lookup failed/
  )

  await assert.rejects(
    resolveStrictTransportLeadActorForRecovery(baseService, { sessionId: undefined, workspaceId: 'ws' }),
    /SOURCE_WORKTREE_RECOVERY_UNBOUND_ACTOR/
  )

  await assert.rejects(
    resolveStrictTransportLeadActorForRecovery(
      { ...baseService, getMcpTransportSessionIdForRuntimeSessionAsync: async () => null },
      { sessionId: 't-1', workspaceId: 'ws', boundRuntimeSessionId: 'r-1' }
    ),
    /SOURCE_WORKTREE_RECOVERY_ACTOR_AMBIGUOUS/
  )

  await assert.rejects(
    resolveStrictTransportLeadActorForRecovery(baseService, {
      sessionId: 't-1',
      workspaceId: 'ws',
      claimedActorAgentId: 'other-lead'
    }),
    /SOURCE_WORKTREE_RECOVERY_ACTOR_MISMATCH/
  )
})

test('refuses unbound, mismatched, non-lead, stale-lead, foreign-workspace, and empty-reason calls', async () => {
  const scenarios = [
    ['unbound', /SOURCE_WORKTREE_RECOVERY_UNBOUND_ACTOR/],
    ['mismatch', /SOURCE_WORKTREE_RECOVERY_ACTOR_MISMATCH/],
    ['non-lead', /SOURCE_WORKTREE_RECOVERY_CURRENT_LEAD_REQUIRED/],
    ['inactive-lead', /SOURCE_WORKTREE_RECOVERY_CURRENT_LEAD_REQUIRED/],
    ['stale-lead', /SOURCE_WORKTREE_RECOVERY_CURRENT_LEAD_REQUIRED/],
    ['foreign-actor-ws', /SOURCE_WORKTREE_RECOVERY_CURRENT_LEAD_REQUIRED/],
    ['empty-reason', /SOURCE_WORKTREE_RECOVERY_REASON_REQUIRED/]
  ] as const

  for (const [s, pattern] of scenarios) {
    const f = createRecoveryFixture()
    try {
      if (s === 'unbound') f.deps.verifiedActorAgentId = undefined
      if (s === 'mismatch') f.deps.verifiedActorAgentId = 'other-agent'
      if (s === 'non-lead') f.leadActor.roles = ['dev']
      if (s === 'inactive-lead') f.leadActor.status = 'inactive'
      if (s === 'stale-lead') f.workspace.leadAgentId = 'other-lead'
      if (s === 'foreign-actor-ws') f.leadActor.workspaceId = 'other-ws'
      const req = s === 'empty-reason' ? { ...baseInput(f.taskId), reason: '   ' } : baseInput(f.taskId)
      await assert.rejects(recoverMissingSourceWorktreeAsync(f.deps, req), pattern)
      assert.equal(f.events.length, 0)
    } finally {
      f.dispose()
    }
  }
})

test('refuses invalid task states, missing QA/evidence, symlinked/shared/foreign/drifted worktrees, and version conflicts', async () => {
  const cases = [
    ['version-conflict', /SOURCE_WORKTREE_RECOVERY_VERSION_CONFLICT/],
    ['not-tested', /SOURCE_WORKTREE_RECOVERY_STATE_CONFLICT/],
    ['non-git', /SOURCE_WORKTREE_RECOVERY_GIT_TASK_REQUIRED/],
    ['already-recorded', /SOURCE_WORKTREE_RECOVERY_ALREADY_RECORDED/],
    ['qa-not-pass', /SOURCE_WORKTREE_RECOVERY_QA_PASS_REQUIRED/],
    ['missing-owner', /SOURCE_WORKTREE_RECOVERY_OWNER_REQUIRED/],
    ['symlink-source', /missing or not a real directory/],
    ['shared-checkout', /cannot be the shared workspace checkout/],
    ['foreign-repo', /common Git dir/],
    ['head-drift', /worktree HEAD\/branch/],
    ['branch-drift', /worktree HEAD\/branch/]
  ] as const

  for (const [c, pattern] of cases) {
    const f = createRecoveryFixture()
    try {
      let req = baseInput(f.taskId)
      if (c === 'version-conflict') req = { ...req, expectedVersion: 'stale-v0' }
      if (c === 'not-tested') {
        f.task.status = 'in_progress'
        f.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('in_progress', f.taskId)
      }
      if (c === 'non-git') {
        f.task.metadata = { workspaceId: 'ws', completionPolicy: 'none' }
      }
      if (c === 'already-recorded') {
        f.task.metadata.sourceWorktreeRecovery = { originalWorktreePathAbsent: true }
      }
      if (c === 'qa-not-pass') {
        f.qaResult.outcome = 'fail'
      }
      if (c === 'missing-owner') {
        delete f.task.metadata.lastImplementerAgentId
        delete f.task.metadata.integrationLane
      }
      if (c === 'symlink-source') {
        const linkPath = join(f.repo, '.worktrees', f.owner, f.taskId, 'symlink-src')
        symlinkSync(f.source, linkPath)
        f.task.metadata.evidence.worktreePath = linkPath
      }
      if (c === 'shared-checkout') {
        f.task.metadata.evidence.worktreePath = f.repo
      }
      if (c === 'foreign-repo') {
        const foreignRepo = join(f.root, 'foreign-repo')
        const foreignSource = join(f.repo, '.worktrees', f.owner, f.taskId, 'foreign-wt')
        mkdirSync(foreignRepo)
        f.git(foreignRepo, 'init', '-q', '-b', 'main')
        f.git(foreignRepo, 'commit', '-q', '--allow-empty', '-m', 'foreign')
        const foreignCommit = f.git(foreignRepo, 'rev-parse', 'HEAD')
        f.git(foreignRepo, 'worktree', 'add', '-q', '-b', f.branch, foreignSource, foreignCommit)
        f.task.metadata.evidence.worktreePath = foreignSource
      }
      if (c === 'head-drift') {
        f.git(f.source, 'commit', '-q', '--allow-empty', '-m', 'drifted commit')
      }
      if (c === 'branch-drift') {
        f.git(f.source, 'checkout', '-q', '-b', 'feat/other-branch')
      }

      if (['not-tested', 'non-git', 'already-recorded', 'missing-owner', 'symlink-source', 'shared-checkout', 'foreign-repo'].includes(c)) {
        f.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.taskId)
      }

      await assert.rejects(recoverMissingSourceWorktreeAsync(f.deps, req), pattern)
      assert.equal(f.events.length, 0)
    } finally {
      f.dispose()
    }
  }
})

// Task c70f72f6 (73036842 shape): the recorded binding is the original author's worktree, but the
// fix QA accepted was committed by a second agent in its own worktree after a review finding.
function withMovedCandidate(f: ReturnType<typeof createRecoveryFixture>) {
  const originalOwner = 'orig-owner'
  const original = join(f.repo, '.worktrees', originalOwner, f.taskId, 'source-r1')
  f.git(f.repo, 'commit', '-q', '--allow-empty', '-m', 'unrelated main work')
  const originalCommit = f.git(f.repo, 'rev-parse', 'HEAD~1')
  mkdirSync(join(original, '..'), { recursive: true })
  f.git(f.repo, 'worktree', 'add', '-q', '-b', 'feat/original-lineage', original, originalCommit)
  f.git(original, 'commit', '-q', '--allow-empty', '-m', 'original reviewed candidate')
  f.task.metadata.worktreePath = original
  f.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.taskId)
  return { original, originalOwner }
}

const retainedCleanup = (f: ReturnType<typeof createRecoveryFixture>) => ({
  state: 'retained',
  worktreePath: f.source,
  sourceCommit: f.commit,
  sourceBranch: f.branch,
  reason: 'Accepted fix kept for audit',
  ownerAgentId: f.owner,
  nextAction: 'Retire after release',
  approvedBy: 'lead'
})

test('a QA-accepted candidate in another owner worktree rebinds the source with the previous binding recorded', async () => {
  const f = createRecoveryFixture()
  try {
    const { original } = withMovedCandidate(f)
    const workspace = { id: 'ws', primaryPath: f.repo, leadAgentId: 'lead' }
    assert.match(retainedSourceProblems(retainedCleanup(f), { taskId: f.taskId, sourceMetadata: f.task.metadata, workspace }).join('; '),
      /does not match the original durable task and source-evidence paths/, 'the moved candidate cannot be retained before the rebind')

    const result = await recoverMissingSourceWorktreeAsync(f.deps, { ...baseInput(f.taskId), reason: 'Finding rework committed in the fixer worktree' })
    assert.equal(result.worktreePath, f.source)
    assert.equal(result.sourceWorktreeRecovery.state, 'rebound')
    assert.equal(result.sourceWorktreeRecovery.originalWorktreePath, original)
    assert.equal(result.sourceWorktreeRecovery.originalWorktreePathAbsent, false)
    assert.equal(result.sourceWorktreeRecovery.reason, 'Finding rework committed in the fixer worktree')
    assert.equal(f.events.length, 1)
    assert.equal(f.events[0][2], 'source_worktree_rebound')
    assert.equal(f.events[0][4].sourceWorktreeRecovery.originalWorktreePath, original)

    const saved = JSON.parse((f.db.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(f.taskId) as any).metadata_json)
    assert.equal(saved.worktreePath, f.source)
    assert.deepEqual(saved.evidence, f.task.metadata.evidence)
    assert.deepEqual(saved.acceptedCandidate, f.task.metadata.acceptedCandidate)
    assert.deepEqual(retainedSourceProblems(retainedCleanup(f), { taskId: f.taskId, sourceMetadata: saved, workspace }), [])
    assertRetainedCleanupWrite({ taskId: f.taskId, sourceMetadata: saved, workspace, currentStatus: 'tested', nextStatus: 'done',
      nextMetadata: { ...saved, deliveryReceipt: { ...saved.deliveryReceipt, cleanup: retainedCleanup(f) } }, actor: f.leadActor })

    f.task.metadata = saved
    f.task.updatedAt = '2026-11-17T07:00:00.000Z'
    await assert.rejects(recoverMissingSourceWorktreeAsync(f.deps, { ...baseInput(f.taskId), expectedVersion: f.task.updatedAt }),
      /SOURCE_WORKTREE_RECOVERY_ALREADY_BOUND/, 'a rebound task is not rebound again')
  } finally {
    f.dispose()
  }
})

test('the rebind commits through the PostgreSQL transaction with the rebound audit event', async () => {
  const f = createRecoveryFixture()
  try {
    const { original } = withMovedCandidate(f)
    const { state, pgDeps } = createPgMock(f)
    const result = await recoverMissingSourceWorktreeAsync(pgDeps, baseInput(f.taskId))
    assert.equal(result.sourceWorktreeRecovery.state, 'rebound')
    assert.equal(state.committed, true)
    assert.equal(state.pgEvents, 1)
    const saved = JSON.parse(state.taskMetadataJson)
    assert.equal(saved.worktreePath, f.source)
    assert.equal(saved.sourceWorktreeRecovery.originalWorktreePath, original)
  } finally {
    f.dispose()
  }
})

test('a rebind refuses an unmoved source, a wrong commit, a foreign owner layout and an unregistered path', async () => {
  const cases = [
    ['not-moved', /SOURCE_WORKTREE_RECOVERY_SOURCE_NOT_MOVED/],
    ['same-path', /SOURCE_WORKTREE_RECOVERY_ALREADY_BOUND/],
    ['wrong-commit', /worktree HEAD\/branch/],
    ['wrong-owner-layout', /outside permitted layouts/],
    ['unregistered', /common Git dir|cannot resolve Git registration/]
  ] as const
  for (const [c, pattern] of cases) {
    const f = createRecoveryFixture()
    try {
      const { original, originalOwner } = withMovedCandidate(f)
      if (c === 'not-moved') {
        // The recorded worktree still checks out the accepted commit on the accepted branch.
        f.git(original, 'checkout', '-q', '--detach')
        f.git(original, 'checkout', '-q', '--ignore-other-worktrees', f.branch)
      }
      if (c === 'same-path') f.task.metadata.worktreePath = f.source
      if (c === 'wrong-commit') f.git(f.source, 'commit', '-q', '--allow-empty', '-m', 'unreviewed change after QA')
      if (c === 'wrong-owner-layout') {
        const elsewhere = join(f.repo, '.worktrees', originalOwner, f.taskId, 'fixer-copy')
        f.git(f.source, 'checkout', '-q', '--detach')
        mkdirSync(join(elsewhere, '..'), { recursive: true })
        f.git(f.repo, 'worktree', 'add', '-q', elsewhere, f.branch)
        f.task.metadata.evidence.worktreePath = elsewhere
      }
      if (c === 'unregistered') {
        const clone = join(f.repo, '.worktrees', f.owner, f.taskId, 'standalone-clone')
        f.git(f.root, 'clone', '-q', '--no-local', '-b', f.branch, f.repo, clone)
        f.task.metadata.evidence.worktreePath = clone
      }
      f.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.taskId)

      await assert.rejects(recoverMissingSourceWorktreeAsync(f.deps, baseInput(f.taskId)), pattern, c)
      assert.equal(f.events.length, 0, c)
      const saved = JSON.parse((f.db.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(f.taskId) as any).metadata_json)
      assert.equal(saved.sourceWorktreeRecovery, undefined, c)
    } finally {
      f.dispose()
    }
  }
})

test('recover, rebind, and retain accept rework contributor B custody when historical implementer A remains recorded', async () => {
  for (const mode of ['recover', 'rebind'] as const) {
    const f = createRecoveryFixture()
    try {
      const historicalAuthor = 'historical-author-a'
      const reworkBranch = f.branch
      const original = mode === 'rebind' ? withMovedCandidate(f).original : undefined
      f.task.metadata.implementerAgentId = historicalAuthor
      f.task.metadata.lastImplementerAgentId = f.owner
      f.task.metadata.sourceSodActors = { implementers: [historicalAuthor, f.owner], reviewers: ['prior-reviewer'] }
      f.task.metadata.routing = { implementationAssignedAgentId: f.owner }
      f.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.taskId)

      const workspace = { id: 'ws', primaryPath: f.repo, leadAgentId: 'lead' }
      const result = await recoverMissingSourceWorktreeAsync(f.deps, {
        ...baseInput(f.taskId),
        reason: `Recover ${mode} custody for rework contributor`
      })
      assert.equal(result.worktreePath, f.source)
      assert.equal(result.sourceWorktreeRecovery.state, mode === 'rebind' ? 'rebound' : 'recovered')
      assert.equal(result.sourceWorktreeRecovery.sourceOwnerAgentId, f.owner)
      assert.equal(result.sourceWorktreeRecovery.sourceCommit, f.commit)
      assert.equal(result.sourceWorktreeRecovery.sourceBranch, reworkBranch)
      assert.equal(result.sourceWorktreeRecovery.originalWorktreePath, original ?? null)

      const saved = JSON.parse((f.db.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(f.taskId) as any).metadata_json)
      assert.equal(saved.implementerAgentId, historicalAuthor, 'historical implementer identity stays preserved')
      assert.equal(saved.lastImplementerAgentId, f.owner)
      assert.deepEqual(saved.sourceSodActors, { implementers: [historicalAuthor, f.owner], reviewers: ['prior-reviewer'] })

      const validCleanup = { ...retainedCleanup(f), ownerAgentId: f.owner }
      assert.deepEqual(retainedSourceProblems(validCleanup, { taskId: f.taskId, sourceMetadata: saved, workspace }), [])
      assertRetainedCleanupWrite({
        taskId: f.taskId,
        sourceMetadata: saved,
        workspace,
        currentStatus: 'tested',
        nextStatus: 'done',
        nextMetadata: { ...saved, deliveryReceipt: { ...saved.deliveryReceipt, cleanup: validCleanup } },
        actor: f.leadActor
      })

      // Intentional refusals when historical author or mismatched path/branch claims custody.
      assert.ok(retainedSourceProblems({ ...validCleanup, ownerAgentId: historicalAuthor }, { taskId: f.taskId, sourceMetadata: saved, workspace })
        .some(p => p.includes('recorded source owner')))
      assert.ok(retainedSourceProblems({ ...validCleanup, sourceBranch: 'feat/wrong-branch' }, { taskId: f.taskId, sourceMetadata: saved, workspace })
        .some(p => p.includes('QA-accepted source commit and branch')))

      const unownedRecoveryFixture = createRecoveryFixture()
      try {
        const altPath = join(unownedRecoveryFixture.repo, '.worktrees', 'rogue-agent', unownedRecoveryFixture.taskId, 'bad-copy')
        unownedRecoveryFixture.git(unownedRecoveryFixture.source, 'checkout', '-q', '--detach')
        mkdirSync(join(altPath, '..'), { recursive: true })
        unownedRecoveryFixture.git(unownedRecoveryFixture.repo, 'worktree', 'add', '-q', altPath, unownedRecoveryFixture.branch)
        unownedRecoveryFixture.task.metadata.implementerAgentId = historicalAuthor
        unownedRecoveryFixture.task.metadata.lastImplementerAgentId = unownedRecoveryFixture.owner
        unownedRecoveryFixture.task.metadata.openFindingVerification = {
          commit: unownedRecoveryFixture.commit,
          implementerAgentId: unownedRecoveryFixture.owner,
          findingGeneration: '1',
          findingVersions: { f1: 1 },
          submittedAt: new Date().toISOString()
        }
        unownedRecoveryFixture.task.metadata.evidence.worktreePath = altPath
        unownedRecoveryFixture.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?')
          .run(JSON.stringify(unownedRecoveryFixture.task.metadata), unownedRecoveryFixture.taskId)
        await assert.rejects(
          recoverMissingSourceWorktreeAsync(unownedRecoveryFixture.deps, baseInput(unownedRecoveryFixture.taskId)),
          /outside permitted layouts/
        )
      } finally {
        unownedRecoveryFixture.dispose()
      }
    } finally {
      f.dispose()
    }
  }
})

test('recovery keeps A source custody when a stale review-stage heartbeat stamps B or only routing.lastImplementerAgentId disagrees', async () => {
  // Case 1: stale review-stage heartbeat onto B while review-packaged A owns accepted evidence path.
  const staleHeartbeat = createRecoveryFixture()
  try {
    const staleActorB = 'stale-review-actor-b'
    const original = withMovedCandidate(staleHeartbeat).original
    staleHeartbeat.task.metadata.implementerAgentId = staleHeartbeat.owner
    staleHeartbeat.task.metadata.lastImplementerAgentId = staleActorB
    staleHeartbeat.task.metadata.routing = { implementationAssignedAgentId: staleActorB }
    staleHeartbeat.task.metadata.execution = {
      lastTransition: { from: 'in_progress', to: 'ready_for_review', actorAgentId: staleActorB }
    }
    staleHeartbeat.task.metadata.openFindingVerification = {
      findingVersions: { f1: 1 },
      findingGeneration: '1',
      manifestSha256: 'a'.repeat(64),
      implementerAgentId: staleActorB,
      submittedAt: new Date().toISOString()
    }
    staleHeartbeat.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify(staleHeartbeat.task.metadata), staleHeartbeat.taskId)

    const workspace = { id: 'ws', primaryPath: staleHeartbeat.repo, leadAgentId: 'lead' }
    const result = await recoverMissingSourceWorktreeAsync(staleHeartbeat.deps, {
      ...baseInput(staleHeartbeat.taskId),
      reason: 'Recover after stale review heartbeat attribution'
    })
    assert.equal(result.worktreePath, staleHeartbeat.source)
    assert.equal(result.sourceWorktreeRecovery.state, 'rebound')
    assert.equal(result.sourceWorktreeRecovery.sourceOwnerAgentId, staleHeartbeat.owner)
    assert.equal(result.sourceWorktreeRecovery.originalWorktreePath, original)

    const saved = JSON.parse((staleHeartbeat.db.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(staleHeartbeat.taskId) as any).metadata_json)
    const cleanupA = retainedCleanup(staleHeartbeat)
    assert.deepEqual(retainedSourceProblems(cleanupA, { taskId: staleHeartbeat.taskId, sourceMetadata: saved, workspace }), [])
    assert.ok(retainedSourceProblems({ ...cleanupA, ownerAgentId: staleActorB }, { taskId: staleHeartbeat.taskId, sourceMetadata: saved, workspace })
      .some(p => p.includes('recorded source owner')))
    assert.ok(retainedSourceProblems({ ...cleanupA, worktreePath: staleHeartbeat.repo }, { taskId: staleHeartbeat.taskId, sourceMetadata: saved, workspace }).length > 0)
  } finally {
    staleHeartbeat.dispose()
  }

  // Case 2: legacy record with implementerAgentId A, no top-level lastImplementerAgentId, conflicting routing.lastImplementerAgentId B.
  const legacyRouting = createRecoveryFixture()
  try {
    const rogueRoutingB = 'rogue-routing-b'
    delete legacyRouting.task.metadata.lastImplementerAgentId
    legacyRouting.task.metadata.implementerAgentId = legacyRouting.owner
    legacyRouting.task.metadata.routing = { lastImplementerAgentId: rogueRoutingB }
    legacyRouting.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify(legacyRouting.task.metadata), legacyRouting.taskId)

    const workspace = { id: 'ws', primaryPath: legacyRouting.repo, leadAgentId: 'lead' }
    const result = await recoverMissingSourceWorktreeAsync(legacyRouting.deps, {
      ...baseInput(legacyRouting.taskId),
      reason: 'Recover legacy record with conflicting routing hint'
    })
    assert.equal(result.sourceWorktreeRecovery.state, 'recovered')
    assert.equal(result.sourceWorktreeRecovery.sourceOwnerAgentId, legacyRouting.owner)
    const saved = JSON.parse((legacyRouting.db.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(legacyRouting.taskId) as any).metadata_json)
    assert.deepEqual(retainedSourceProblems(retainedCleanup(legacyRouting), {
      taskId: legacyRouting.taskId,
      sourceMetadata: saved,
      workspace
    }), [])
    assert.ok(retainedSourceProblems({ ...retainedCleanup(legacyRouting), ownerAgentId: rogueRoutingB }, {
      taskId: legacyRouting.taskId,
      sourceMetadata: saved,
      workspace
    }).some(p => p.includes('recorded source owner')))

    // Unrelated worktree path outside recorded owner layouts still refuses recovery.
    const unownedPath = join(legacyRouting.repo, '.worktrees', rogueRoutingB, legacyRouting.taskId)
    legacyRouting.git(legacyRouting.source, 'checkout', '-q', '--detach')
    mkdirSync(join(unownedPath, '..'), { recursive: true })
    legacyRouting.git(legacyRouting.repo, 'worktree', 'add', '-q', unownedPath, legacyRouting.branch)
    legacyRouting.task.metadata.evidence.worktreePath = unownedPath
    legacyRouting.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify(legacyRouting.task.metadata), legacyRouting.taskId)
    await assert.rejects(
      recoverMissingSourceWorktreeAsync(legacyRouting.deps, baseInput(legacyRouting.taskId)),
      /outside permitted layouts/
    )
  } finally {
    legacyRouting.dispose()
  }
})

test('recovery refuses contradictory evidence paths in both orders, CAS drift, inconsistent proof, and overlapping legacy prefixes without writing', async () => {
  const assertNoMutationOrAudit = (f: ReturnType<typeof createRecoveryFixture>, expectedMeta: string) => {
    const row = f.db.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(f.taskId) as { metadata_json: string }
    assert.equal(row.metadata_json, expectedMeta)
    assert.equal(f.events.length, 0)
    assert.equal(f.published.length, 0)
  }

  // Case 1: divergent evidence.worktreePath and evidence.worktree in both field orders.
  for (const order of ['path-first', 'worktree-first'] as const) {
    const f = createRecoveryFixture()
    try {
      const otherDir = join(f.repo, '.worktrees', f.owner, f.taskId, 'other')
      mkdirSync(otherDir, { recursive: true })
      if (order === 'path-first') {
        f.task.metadata.evidence.worktreePath = f.source
        f.task.metadata.evidence.worktree = otherDir
      } else {
        f.task.metadata.evidence.worktreePath = otherDir
        f.task.metadata.evidence.worktree = f.source
      }
      const metaJson = JSON.stringify(f.task.metadata)
      f.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(metaJson, f.taskId)
      await assert.rejects(
        recoverMissingSourceWorktreeAsync(f.deps, baseInput(f.taskId)),
        /source evidence paths conflict/
      )
      assertNoMutationOrAudit(f, metaJson)
    } finally {
      f.dispose()
    }
  }

  // Case 2: evidence.worktree mutates into a conflicting real path at the CAS commit boundary.
  const casConflict = createRecoveryFixture()
  try {
    const aliasDir = join(casConflict.repo, '.worktrees', casConflict.owner, casConflict.taskId, 'cas-other')
    mkdirSync(aliasDir, { recursive: true })
    casConflict.task.metadata.evidence.worktreePath = casConflict.source
    casConflict.task.metadata.evidence.worktree = casConflict.source
    const metaJson = JSON.stringify(casConflict.task.metadata)
    casConflict.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(metaJson, casConflict.taskId)
    let inCommitTx = false
    let txSourceChecks = 0
    await assert.rejects(
      recoverMissingSourceWorktreeAsync({
        ...casConflict.deps,
        adapter: {
          engine: 'sqlite',
          requireSqlite: () => {
            inCommitTx = true
            return casConflict.deps.adapter.requireSqlite()
          }
        } as any,
        fs: {
          ...defaultSourceWorktreeRecoveryFs,
          realpathSync: (target) => {
            if (inCommitTx && target === casConflict.source) {
              txSourceChecks += 1
              if (txSourceChecks === 2) return aliasDir
            }
            return defaultSourceWorktreeRecoveryFs.realpathSync(target)
          }
        }
      }, baseInput(casConflict.taskId)),
      /source evidence paths conflict/
    )
    assert.ok(inCommitTx, 'must reach CAS commit boundary before rejecting post-preflight divergence')
    assertNoMutationOrAudit(casConflict, metaJson)
  } finally {
    casConflict.dispose()
  }

  // Case 3: overlapping prefix-based legacy layouts between historical author and rework contributor refuse custody.
  const overlapping = createRecoveryFixture()
  try {
    const legacyBase = join(overlapping.root, 'legacy-worktrees')
    const legacyWsDir = join(legacyBase, 'ws')
    const legacySource = join(legacyWsDir, 'agent-2-work')
    overlapping.git(overlapping.source, 'checkout', '-q', '--detach')
    mkdirSync(legacyWsDir, { recursive: true })
    overlapping.git(overlapping.repo, 'worktree', 'add', '-q', legacySource, overlapping.branch)
    overlapping.task.metadata.implementerAgentId = 'agent'
    overlapping.task.metadata.lastImplementerAgentId = 'agent-2'
    overlapping.task.metadata.evidence.worktreePath = legacySource
    const metaJson = JSON.stringify(overlapping.task.metadata)
    overlapping.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(metaJson, overlapping.taskId)
    await assert.rejects(
      recoverMissingSourceWorktreeAsync({ ...overlapping.deps, legacyBaseDir: legacyBase }, baseInput(overlapping.taskId)),
      /SOURCE_WORKTREE_RECOVERY_OWNER_REQUIRED/
    )
    assertNoMutationOrAudit(overlapping, metaJson)
  } finally {
    overlapping.dispose()
  }

  // Case 4: inconsistent commit-bound verification (B verified commit while accepted path sits in A's layout) refuses cleanly.
  const inconsistent = createRecoveryFixture()
  try {
    inconsistent.task.metadata.implementerAgentId = inconsistent.owner
    inconsistent.task.metadata.lastImplementerAgentId = 'rework-b'
    inconsistent.task.metadata.openFindingVerification = {
      commit: inconsistent.commit,
      implementerAgentId: 'rework-b',
      findingGeneration: '1',
      findingVersions: { f1: 1 },
      submittedAt: new Date().toISOString()
    }
    const metaJson = JSON.stringify(inconsistent.task.metadata)
    inconsistent.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(metaJson, inconsistent.taskId)
    await assert.rejects(
      recoverMissingSourceWorktreeAsync(inconsistent.deps, baseInput(inconsistent.taskId)),
      /SOURCE_WORKTREE_RECOVERY_OWNER_REQUIRED/
    )
    assertNoMutationOrAudit(inconsistent, metaJson)
  } finally {
    inconsistent.dispose()
  }
})

test('recoverMissingSourceWorktreeAsync rebinds a stale legacy path to a verified standalone clone of the workspace repo and rejects foreign/missing/corrupt clones (165bc1d0)', async () => {
  // 1. Positive case: stale legacy worktreePath -> standalone clone of the same repo owned by rework contributor.
  const f = createRecoveryFixture()
  try {
    const newOwner = 'rework-standalone'
    const standaloneClone = join(f.repo, '.worktrees', newOwner, f.taskId, 'source')
    mkdirSync(join(standaloneClone, '..'), { recursive: true })
    f.git(f.repo, 'clone', '-q', '--no-hardlinks', f.repo, standaloneClone)
    f.git(standaloneClone, 'checkout', '-q', '-b', 'feat/standalone-rebind')
    writeFileSync(join(standaloneClone, 'rework.txt'), 'standalone fix\n')
    f.git(standaloneClone, 'add', 'rework.txt')
    f.git(standaloneClone, 'commit', '-q', '-m', 'standalone accepted fix')
    const acceptedCommit = f.git(standaloneClone, 'rev-parse', 'HEAD')
    const acceptedTree = f.git(standaloneClone, 'rev-parse', 'HEAD^{tree}')

    // Move stale original binding off the accepted candidate.
    f.git(f.source, 'checkout', '-q', '--detach', f.commit)

    f.task.metadata.worktreePath = f.source
    f.task.metadata.implementerAgentId = f.owner
    f.task.metadata.lastImplementerAgentId = newOwner
    f.task.metadata.openFindingVerification = { commit: acceptedCommit, implementerAgentId: newOwner, findingGeneration: '1', submittedAt: new Date().toISOString() }
    f.task.metadata.reviewedCandidate = { commit: acceptedCommit, branch: 'feat/standalone-rebind' }
    f.task.metadata.acceptedCandidate = { commit: acceptedCommit, branch: 'feat/standalone-rebind', qaResultId: 'qa-pass' }
    f.task.metadata.evidence = { commit: acceptedCommit, branch: 'feat/standalone-rebind', tree: acceptedTree, worktreePath: standaloneClone }
    f.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(f.task.metadata), f.taskId)
    f.qaResult.candidateCommit = acceptedCommit

    // Without allowStandaloneClone, standalone rebind stays refused.
    await assert.rejects(
      recoverMissingSourceWorktreeAsync(f.deps, {
        taskId: f.taskId,
        workspaceId: 'ws',
        expectedVersion: f.task.updatedAt,
        reason: 'Default rebind without standalone opt-in must refuse'
      }),
      /does not match workspace common Git dir/
    )

    const res = await recoverMissingSourceWorktreeAsync(f.deps, {
      taskId: f.taskId,
      workspaceId: 'ws',
      expectedVersion: f.task.updatedAt,
      reason: 'Rebind stale legacy path to verified standalone clone',
      allowStandaloneClone: true
    })
    assert.equal(res.worktreePath, standaloneClone)
    assert.equal(res.sourceWorktreeRecovery.state, 'rebound')
    assert.equal(res.sourceWorktreeRecovery.originalWorktreePath, f.source)
    assert.equal(res.sourceWorktreeRecovery.standaloneClone, true)
    assert.equal(res.sourceWorktreeRecovery.observedTree, acceptedTree)
    assert.equal(res.sourceWorktreeRecovery.sourceOwnerAgentId, newOwner)
  } finally {
    f.dispose()
  }

  // 2. Negative case: missing worktreePath (not a stale rebind) still refuses standalone clones even with allowStandaloneClone.
  const missingPrev = createRecoveryFixture()
  try {
    const standaloneClone = join(missingPrev.repo, '.worktrees', missingPrev.owner, `${missingPrev.taskId}-other`, 'source')
    mkdirSync(join(standaloneClone, '..'), { recursive: true })
    missingPrev.git(missingPrev.repo, 'clone', '-q', '--no-hardlinks', missingPrev.repo, standaloneClone)
    missingPrev.git(standaloneClone, 'checkout', '-q', '-b', missingPrev.branch, missingPrev.commit)
    missingPrev.task.metadata.evidence.worktreePath = standaloneClone
    missingPrev.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(missingPrev.task.metadata), missingPrev.taskId)
    await assert.rejects(
      recoverMissingSourceWorktreeAsync(missingPrev.deps, {
        taskId: missingPrev.taskId, workspaceId: 'ws', expectedVersion: missingPrev.task.updatedAt, reason: 'Should refuse missing-path standalone', allowStandaloneClone: true
      }),
      /does not match workspace common Git dir/
    )
  } finally {
    missingPrev.dispose()
  }

  // 3. Negative case: foreign standalone repository with different root commit is refused.
  const foreign = createRecoveryFixture()
  try {
    const foreignOwner = 'foreign-owner'
    const foreignClone = join(foreign.repo, '.worktrees', foreignOwner, foreign.taskId, 'source')
    mkdirSync(foreignClone, { recursive: true })
    foreign.git(foreignClone, 'init', '-q', '-b', 'feat/foreign')
    foreign.git(foreignClone, 'commit', '-q', '--allow-empty', '-m', 'unrelated root')
    const foreignCommit = foreign.git(foreignClone, 'rev-parse', 'HEAD')
    foreign.git(foreign.source, 'checkout', '-q', '--detach')
    foreign.task.metadata.worktreePath = foreign.source
    foreign.task.metadata.lastImplementerAgentId = foreignOwner
    foreign.task.metadata.reviewedCandidate = { commit: foreignCommit, branch: 'feat/foreign' }
    foreign.task.metadata.acceptedCandidate = { commit: foreignCommit, branch: 'feat/foreign', qaResultId: 'qa-pass' }
    foreign.task.metadata.evidence = { commit: foreignCommit, branch: 'feat/foreign', worktreePath: foreignClone }
    foreign.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(foreign.task.metadata), foreign.taskId)
    foreign.qaResult.candidateCommit = foreignCommit
    await assert.rejects(
      recoverMissingSourceWorktreeAsync(foreign.deps, {
        taskId: foreign.taskId, workspaceId: 'ws', expectedVersion: foreign.task.updatedAt, reason: 'Should refuse unrelated repo', allowStandaloneClone: true
      }),
      /does not share repository root identity/
    )
  } finally {
    foreign.dispose()
  }

  // 4. Positive case: shallow standalone clone (--depth=1, boundary commit exists in workspace repo, different root from full history).
  const shallow = createRecoveryFixture()
  try {
    const newOwner = 'rework-shallow'
    // Add an extra commit on a branch in repo so shallow depth=1 has a non-root boundary commit.
    shallow.git(shallow.repo, 'checkout', '-q', '-b', 'feat/shallow-rebind', shallow.commit)
    writeFileSync(join(shallow.repo, 'base.txt'), 'base\n')
    shallow.git(shallow.repo, 'add', 'base.txt')
    shallow.git(shallow.repo, 'commit', '-q', '-m', 'shallow boundary')
    writeFileSync(join(shallow.repo, 'tip.txt'), 'tip\n')
    shallow.git(shallow.repo, 'add', 'tip.txt')
    shallow.git(shallow.repo, 'commit', '-q', '-m', 'shallow tip')
    const acceptedCommit = shallow.git(shallow.repo, 'rev-parse', 'HEAD')
    const acceptedTree = shallow.git(shallow.repo, 'rev-parse', 'HEAD^{tree}')
    shallow.git(shallow.repo, 'checkout', '-q', 'main')

    const shallowClone = join(shallow.repo, '.worktrees', newOwner, shallow.taskId, 'source')
    mkdirSync(join(shallowClone, '..'), { recursive: true })
    shallow.git(shallow.root, 'clone', '-q', '--depth=1', '-b', 'feat/shallow-rebind', `file://${shallow.repo}`, shallowClone)
    shallow.git(shallow.source, 'checkout', '-q', '--detach')

    shallow.task.metadata.worktreePath = shallow.source
    shallow.task.metadata.implementerAgentId = shallow.owner
    shallow.task.metadata.lastImplementerAgentId = newOwner
    shallow.task.metadata.openFindingVerification = { commit: acceptedCommit, implementerAgentId: newOwner, findingGeneration: '1', submittedAt: new Date().toISOString() }
    shallow.task.metadata.reviewedCandidate = { commit: acceptedCommit, branch: 'feat/shallow-rebind' }
    shallow.task.metadata.acceptedCandidate = { commit: acceptedCommit, branch: 'feat/shallow-rebind', qaResultId: 'qa-pass' }
    shallow.task.metadata.evidence = { commit: acceptedCommit, branch: 'feat/shallow-rebind', tree: acceptedTree, worktreePath: shallowClone }
    shallow.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(shallow.task.metadata), shallow.taskId)
    shallow.qaResult.candidateCommit = acceptedCommit

    const res = await recoverMissingSourceWorktreeAsync(shallow.deps, {
      taskId: shallow.taskId, workspaceId: 'ws', expectedVersion: shallow.task.updatedAt,
      reason: 'Rebind stale legacy path to verified shallow standalone clone', allowStandaloneClone: true
    })
    assert.equal(res.worktreePath, shallowClone)
    assert.equal(res.sourceWorktreeRecovery.standaloneClone, true)
    assert.equal(res.sourceWorktreeRecovery.observedTree, acceptedTree)
  } finally {
    shallow.dispose()
  }

  // 5. Negative case: mismatched evidence.tree is refused even when commit matches.
  const badTree = createRecoveryFixture()
  try {
    const newOwner = 'rework-bad-tree'
    const standaloneClone = join(badTree.repo, '.worktrees', newOwner, badTree.taskId, 'source')
    mkdirSync(join(standaloneClone, '..'), { recursive: true })
    badTree.git(badTree.repo, 'clone', '-q', '--no-hardlinks', '-b', badTree.branch, badTree.repo, standaloneClone)
    badTree.git(badTree.source, 'checkout', '-q', '--detach')
    badTree.task.metadata.worktreePath = badTree.source
    badTree.task.metadata.lastImplementerAgentId = newOwner
    badTree.task.metadata.evidence = { commit: badTree.commit, branch: badTree.branch, tree: '0'.repeat(40), worktreePath: standaloneClone }
    badTree.db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(badTree.task.metadata), badTree.taskId)
    await assert.rejects(
      recoverMissingSourceWorktreeAsync(badTree.deps, {
        taskId: badTree.taskId, workspaceId: 'ws', expectedVersion: badTree.task.updatedAt,
        reason: 'Wrong evidence.tree must refuse', allowStandaloneClone: true
      }),
      /does not match accepted source tree/
    )
  } finally {
    badTree.dispose()
  }
})
