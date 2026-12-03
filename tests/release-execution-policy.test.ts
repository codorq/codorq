// Release execution policy (task 4081bcaa): the full releaseMode x taskSetting matrix, the
// independence of execution policy from lifecycle state, and non-vacuous proof that allow_early
// crosses the release gate and nothing else.
import test, { type TestContext } from 'node:test'
import pg from 'pg'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { MemoryService } from '../src/core/service.js'
import {
  ReleaseError,
  RELEASE_EXECUTION_MODES,
  TASK_RELEASE_EXECUTIONS,
  evaluateReleaseDispatchPolicy,
  type ReleaseExecutionMode,
  type TaskReleaseExecution
} from '../src/core/releases.js'
import { releaseClaimPolicy } from '../src/core/task-visibility.js'
import { applyPendingMigrations, MIGRATIONS } from '../src/db/migrations.js'
import { SCHEMA_SQL } from '../src/db/schema.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

const WS = 'release-policy-ws'
const LIST = `work::workspace-${WS}`

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  await service.upsertWorkspaceAsync({ id: WS, title: 'Release policy workspace', paths: ['/tmp/release-policy-ws'] })
  return { db, service }
}

async function createReadyTask(service: MemoryService, title: string, metadata: Record<string, unknown> = {}) {
  return service.createTaskAsync({
    listId: LIST,
    title,
    status: 'ready',
    metadata: { workspaceId: WS, acceptanceCriteria: ['ok'], testPlan: ['ok'], requiredRoles: ['dev'], ...metadata }
  })
}

async function memberOf(service: MemoryService, releaseId: string, title: string, releaseExecution?: TaskReleaseExecution) {
  const task = await createReadyTask(service, title)
  await service.moveTasksToReleaseAsync({
    workspaceId: WS,
    targetReleaseId: releaseId,
    items: [{ taskId: task.id, expectedUpdatedAt: task.updatedAt }]
  })
  if (releaseExecution) await service.updateTaskAsync({ id: task.id, releaseExecution })
  return task.id
}

async function isDispatchable(service: MemoryService, taskId: string): Promise<boolean> {
  const ready = await service.listReadyTasksAsync(LIST)
  return ready.some((candidate) => candidate.id === taskId)
}

// The matrix the acceptance criteria name, asserted directly on the decision function so every
// one of the nine combinations is covered explicitly rather than by sampling.
const EXPECTED: Record<ReleaseExecutionMode, Record<TaskReleaseExecution, string | null>> = {
  planning_only: { inherit: 'release_planning_only', allow_early: 'release_planning_only', hold: 'release_planning_only' },
  selective: { inherit: 'release_selective_not_opted', allow_early: null, hold: 'release_task_held' },
  open: { inherit: null, allow_early: null, hold: 'release_task_held' }
}

test('the release execution matrix decides every mode and task setting combination', () => {
  let asserted = 0
  for (const executionMode of RELEASE_EXECUTION_MODES) {
    for (const taskReleaseExecution of TASK_RELEASE_EXECUTIONS) {
      const expected = EXPECTED[executionMode][taskReleaseExecution]
      const decision = evaluateReleaseDispatchPolicy({ executionMode, taskReleaseExecution })
      assert.equal(
        decision.eligible,
        expected === null,
        `${executionMode} x ${taskReleaseExecution} expected eligible=${expected === null}`
      )
      assert.equal(decision.reasonCode ?? null, expected, `${executionMode} x ${taskReleaseExecution} reason`)
      if (!decision.eligible) assert.ok((decision.detail || '').length > 0, 'a refusal must carry an operator-readable detail')
      asserted += 1
    }
  }
  assert.equal(asserted, RELEASE_EXECUTION_MODES.length * TASK_RELEASE_EXECUTIONS.length)
  assert.equal(asserted, 9)
})

test('a task outside every release dispatches unless it is held, and an unset task setting means inherit', () => {
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: null, taskReleaseExecution: null }).eligible, true)
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: null, taskReleaseExecution: 'allow_early' }).eligible, true)
  // Task 509ae8be: hold keeps any task out of dispatch, not only a release member.
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: null, taskReleaseExecution: 'hold' }).reasonCode, 'release_task_held')
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'open', taskReleaseExecution: null }).eligible, true)
  assert.equal(evaluateReleaseDispatchPolicy({ executionMode: 'selective', taskReleaseExecution: null }).reasonCode, 'release_selective_not_opted')
})

// QA finding 49c570e8 (task 509ae8be): release modes gate only the first claim. Task 609874bf: an
// explicit hold gates every waiting stage, but never work that is already claimed.
test('a hold gates every waiting stage, while release modes gate only the first claim', () => {
  for (const status of ['ready', 'changes_required', 'qa_failed', 'ready_for_review', 'ready_for_qa', 'tested'] as const) {
    assert.equal(releaseClaimPolicy({ status, releaseExecution: 'hold' }).reasonCode, 'release_task_held', status)
    assert.equal(releaseClaimPolicy({ status, releaseExecution: 'hold', releaseExecutionMode: 'open' }).reasonCode, 'release_task_held', status)
    assert.equal(releaseClaimPolicy({ status, releaseExecution: 'inherit' }).eligible, true, status)
  }
  for (const status of ['changes_required', 'qa_failed', 'ready_for_review', 'ready_for_qa', 'tested'] as const) {
    assert.equal(releaseClaimPolicy({ status, releaseExecution: 'inherit', releaseExecutionMode: 'planning_only' }).eligible, true, status)
  }
  for (const status of ['review_in_progress', 'qa_in_progress', 'in_progress'] as const) {
    assert.equal(releaseClaimPolicy({ status, releaseExecution: 'hold' }).eligible, true, status)
  }
})

test('execution policy is independent of lifecycle state in the live ready queue', async () => {
  const { db, service } = await setup()
  try {
    // A planned release opened for execution dispatches; an active release parked in planning_only
    // does not. Neither could be expressed while the gate read lifecycle state.
    const planned = await service.createReleaseAsync({ workspaceId: WS, name: 'Planned open', executionMode: 'open' })
    const plannedTask = await memberOf(service, planned.id, 'Planned but open')
    assert.equal(planned.state, 'planned')
    assert.equal(planned.executionMode, 'open')
    assert.equal(await isDispatchable(service, plannedTask), true)

    const active = await service.createReleaseAsync({ workspaceId: WS, name: 'Active parked' })
    const activated = await service.updateReleaseAsync({
      releaseId: active.id,
      expectedRevision: active.revision,
      state: 'active',
      executionMode: 'planning_only',
      allowParallel: true
    })
    const activeTask = await memberOf(service, active.id, 'Active but parked')
    assert.equal(activated.state, 'active')
    assert.equal(activated.executionMode, 'planning_only')
    assert.equal(await isDispatchable(service, activeTask), false)
  } finally {
    await db.close()
  }
})

test('a 0.5-open plus 1.0-selective roadmap dispatches exactly the opted-in future work', async () => {
  const { db, service } = await setup()
  try {
    const now = await service.createReleaseAsync({ workspaceId: WS, name: 'Codorq 0.5.0' })
    await service.updateReleaseAsync({ releaseId: now.id, expectedRevision: now.revision, state: 'active' })
    const next = await service.createReleaseAsync({ workspaceId: WS, name: 'Codorq 1.0.0', executionMode: 'selective' })

    const shipping = await memberOf(service, now.id, '0.5 work')
    const held = await memberOf(service, now.id, '0.5 work held back', 'hold')
    const future = await memberOf(service, next.id, '1.0 work')
    const pulledForward = await memberOf(service, next.id, '1.0 work pulled forward', 'allow_early')

    assert.equal(await isDispatchable(service, shipping), true)
    assert.equal(await isDispatchable(service, held), false)
    assert.equal(await isDispatchable(service, future), false)
    assert.equal(await isDispatchable(service, pulledForward), true)
  } finally {
    await db.close()
  }
})

test('allow_early crosses the release gate and no other gate', async () => {
  const { db, service } = await setup()
  try {
    const dev = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'policy-dev' })
    const release = await service.createReleaseAsync({ workspaceId: WS, name: 'Selective', executionMode: 'selective' })

    // Control: an allow_early task with nothing else in its way does dispatch. Without this the
    // assertions below would pass even if allow_early did nothing at all.
    const clear = await memberOf(service, release.id, 'Opted in and unblocked', 'allow_early')
    assert.equal(await isDispatchable(service, clear), true)

    // Dependencies still gate it.
    const blocker = await createReadyTask(service, 'Blocker')
    const blocked = await memberOf(service, release.id, 'Opted in but dependent', 'allow_early')
    await service.addTaskDependencyAsync({ taskId: blocked, dependsOnTaskId: blocker.id })
    assert.equal(await isDispatchable(service, blocked), false)

    // Task status still gates it: a draft is not dispatchable however early it is allowed.
    const draft = await service.createTaskAsync({
      listId: LIST,
      title: 'Opted in but draft',
      status: 'draft',
      metadata: { workspaceId: WS, requiredRoles: ['dev'] }
    })
    await service.moveTasksToReleaseAsync({
      workspaceId: WS,
      targetReleaseId: release.id,
      items: [{ taskId: draft.id, expectedUpdatedAt: draft.updatedAt }]
    })
    await service.updateTaskAsync({ id: draft.id, releaseExecution: 'allow_early' })
    assert.equal(await isDispatchable(service, draft.id), false)

    // And the claim backstop still admits the genuinely clear one, proving the checks above fail
    // for their own reasons rather than because allow_early was ignored everywhere.
    const started = await service.updateTaskAsync({ id: clear, status: 'in_progress', actorAgentId: dev.id })
    assert.equal(started.status, 'in_progress')
  } finally {
    await db.close()
  }
})

test('the claim backstop refuses a policy-blocked task and names the reason', async () => {
  const { db, service } = await setup()
  try {
    const dev = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'backstop-dev' })
    const release = await service.createReleaseAsync({ workspaceId: WS, name: 'Selective backstop', executionMode: 'selective' })
    const taskId = await memberOf(service, release.id, 'Not opted in')

    let raised: ReleaseError | null = null
    try {
      await service.updateTaskAsync({ id: taskId, status: 'in_progress', actorAgentId: dev.id })
    } catch (error) {
      raised = error as ReleaseError
    }
    assert.ok(raised instanceof ReleaseError)
    assert.equal(raised.code, 'RELEASE_NOT_ACTIVE')
    assert.equal(raised.details.reasonCode, 'release_selective_not_opted')
    assert.equal(raised.details.executionMode, 'selective')

    // Opting the task in is enough; the release stays exactly as it was.
    await service.updateTaskAsync({ id: taskId, releaseExecution: 'allow_early' })
    const started = await service.updateTaskAsync({ id: taskId, status: 'in_progress', actorAgentId: dev.id })
    assert.equal(started.status, 'in_progress')
    const after = await service.getReleaseAsync({ releaseId: release.id })
    assert.equal(after?.executionMode, 'selective')
    assert.equal(after?.state, 'planned')
  } finally {
    await db.close()
  }
})

test('a policy change moves dispatch eligibility without rewriting workflow status', async () => {
  const { db, service } = await setup()
  try {
    const release = await service.createReleaseAsync({ workspaceId: WS, name: 'Transitions' })
    const taskId = await memberOf(service, release.id, 'Content ready, not dispatchable')

    const beforeStatus = (await service.getTaskDetailAsync(taskId))?.status
    assert.equal(beforeStatus, 'ready')
    assert.equal(await isDispatchable(service, taskId), false)

    let revision = release.revision
    for (const mode of ['selective', 'open', 'selective', 'planning_only'] as ReleaseExecutionMode[]) {
      const updated = await service.updateReleaseAsync({ releaseId: release.id, expectedRevision: revision, executionMode: mode })
      revision = updated.revision
      assert.equal(updated.executionMode, mode)
      assert.equal(updated.state, 'planned', 'a policy edit must not move the lifecycle state')
      const detail = await service.getTaskDetailAsync(taskId)
      assert.equal(detail?.status, 'ready', 'a policy edit must not rewrite task workflow status')
      assert.equal(await isDispatchable(service, taskId), mode === 'open')
    }
  } finally {
    await db.close()
  }
})

test('narrowing the policy clears scheduler-written assignments but leaves lead assignments alone', async () => {
  const { db, service } = await setup()
  try {
    const schedulerAgent = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'narrow-scheduler' })
    const leadAgent = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'narrow-lead' })
    const release = await service.createReleaseAsync({ workspaceId: WS, name: 'Narrowing', executionMode: 'open' })
    const schedulerPinned = await memberOf(service, release.id, 'Scheduler pinned')
    const leadPinned = await memberOf(service, release.id, 'Lead pinned')

    await service.updateTaskAsync({
      id: schedulerPinned,
      metadata: { assignedAgentId: schedulerAgent.id, routing: { claimMode: 'scheduler_idle_wake', assignedAgentId: schedulerAgent.id } }
    })
    await service.updateTaskAsync({
      id: leadPinned,
      metadata: { assignedAgentId: leadAgent.id, routing: { claimMode: 'lead_directed', assignedAgentId: leadAgent.id } }
    })

    await service.updateReleaseAsync({ releaseId: release.id, expectedRevision: release.revision, executionMode: 'planning_only' })

    const scheduler = await service.getTaskDetailAsync(schedulerPinned)
    const lead = await service.getTaskDetailAsync(leadPinned)
    assert.equal(scheduler?.metadata?.assignedAgentId, undefined)
    assert.equal(lead?.metadata?.assignedAgentId, leadAgent.id)
  } finally {
    await db.close()
  }
})

test('the task graph exposes an auditable non-dispatch reason for policy-blocked members', async () => {
  const { db, service } = await setup()
  try {
    const release = await service.createReleaseAsync({ workspaceId: WS, name: 'Auditable', executionMode: 'selective' })
    const heldBack = await memberOf(service, release.id, 'Not opted in')
    const opted = await memberOf(service, release.id, 'Opted in', 'allow_early')

    const graph = await service.getTaskGraphAsync(LIST)
    const blockedNode = graph.tasks.find((node) => node.id === heldBack)
    const openNode = graph.tasks.find((node) => node.id === opted)

    assert.equal(blockedNode?.releaseExecutionMode, 'selective')
    assert.equal(blockedNode?.releaseDispatch?.eligible, false)
    assert.equal(blockedNode?.releaseDispatch?.reasonCode, 'release_selective_not_opted')
    assert.equal(openNode?.releaseExecution, 'allow_early')
    assert.equal(openNode?.releaseDispatch?.eligible, true)
  } finally {
    await db.close()
  }
})

test('release sequence edits stay deterministic and reject cycles with several active releases', async () => {
  const { db, service } = await setup()
  try {
    const first = await service.createReleaseAsync({ workspaceId: WS, name: 'Seq 1' })
    const second = await service.createReleaseAsync({ workspaceId: WS, name: 'Seq 2' })
    const third = await service.createReleaseAsync({ workspaceId: WS, name: 'Seq 3' })
    assert.deepEqual([first.rank, second.rank, third.rank], [1, 2, 3])

    const activeFirst = await service.updateReleaseAsync({ releaseId: first.id, expectedRevision: first.revision, state: 'active' })
    const activeSecond = await service.updateReleaseAsync({
      releaseId: second.id,
      expectedRevision: second.revision,
      state: 'active',
      allowParallel: true
    })
    assert.equal(activeFirst.state, 'active')
    assert.equal(activeSecond.state, 'active')

    const reordered = await service.reorderReleasesAsync({
      workspaceId: WS,
      orderedReleaseIds: [third.id, activeSecond.id, activeFirst.id],
      expectedRevisions: {
        [third.id]: third.revision,
        [activeSecond.id]: activeSecond.revision,
        [activeFirst.id]: activeFirst.revision
      }
    })
    assert.deepEqual(reordered.map((release) => release.id), [third.id, activeSecond.id, activeFirst.id])
    assert.deepEqual(reordered.map((release) => release.rank), [1, 2, 3])
    // Execution policy survives a sequence edit untouched.
    assert.deepEqual(reordered.map((release) => release.executionMode), ['planning_only', 'open', 'open'])

    const revisionOf = (id: string) => reordered.find((release) => release.id === id)!.revision

    // A duplicated id is rejected outright rather than producing an ambiguous order.
    await assert.rejects(
      service.reorderReleasesAsync({
        workspaceId: WS,
        orderedReleaseIds: [third.id, third.id, activeFirst.id],
        expectedRevisions: {
          [third.id]: revisionOf(third.id),
          [activeFirst.id]: revisionOf(activeFirst.id)
        }
      }),
      (error: unknown) => error instanceof ReleaseError && error.code === 'RELEASE_REORDER_INCOMPLETE'
    )

    // A predecessor cycle is refused once the chain would close on itself.
    const linked = await service.updateReleaseAsync({
      releaseId: activeFirst.id,
      expectedRevision: revisionOf(activeFirst.id),
      predecessorReleaseId: third.id
    })
    assert.equal(linked.predecessorReleaseId, third.id)
    await assert.rejects(
      service.updateReleaseAsync({
        releaseId: third.id,
        expectedRevision: revisionOf(third.id),
        predecessorReleaseId: activeFirst.id
      }),
      (error: unknown) => error instanceof ReleaseError && error.code === 'RELEASE_PREDECESSOR_CYCLE'
    )
  } finally {
    await db.close()
  }
})

test('migration 20260920_release_execution_policy backfills from state and is idempotent', async () => {
  const db = new Database(':memory:')
  try {
    db.exec(SCHEMA_SQL)
    // Simulate a database created before the policy columns existed.
    db.exec('DROP INDEX IF EXISTS idx_releases_workspace_execution_mode')
    db.exec('ALTER TABLE releases DROP COLUMN execution_mode')
    db.exec('ALTER TABLE tasks DROP COLUMN release_execution')
    db.exec("DELETE FROM schema_migrations WHERE id = '20260920_release_execution_policy'")

    db.prepare("INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES (?, ?, 'work', 'active', ?, ?)")
      .run(WS, 'Migration workspace', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
    const insertRelease = db.prepare(
      `INSERT INTO releases (id, workspace_id, name, rank, state, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`
    )
    insertRelease.run('rel-active', WS, 'Active', 1, 'active')
    insertRelease.run('rel-planned', WS, 'Planned', 2, 'planned')
    insertRelease.run('rel-released', WS, 'Released', 3, 'released')

    const policy = MIGRATIONS.filter((migration) => migration.id === '20260920_release_execution_policy')
    assert.equal(policy.length, 1, 'the migration must be registered exactly once')

    await applyPendingMigrations('sqlite', db, policy)
    const modes = db.prepare('SELECT id, execution_mode as executionMode FROM releases ORDER BY rank').all() as Array<{ id: string; executionMode: string }>
    assert.deepEqual(modes, [
      { id: 'rel-active', executionMode: 'open' },
      { id: 'rel-planned', executionMode: 'planning_only' },
      { id: 'rel-released', executionMode: 'planning_only' }
    ])
    assert.ok((db.pragma('table_info(tasks)') as Array<{ name: string }>).some((column) => column.name === 'release_execution'))

    // Re-running must neither fail nor rewrite a policy the operator has since changed.
    db.prepare("UPDATE releases SET execution_mode = 'selective' WHERE id = 'rel-active'").run()
    db.prepare("DELETE FROM schema_migrations WHERE id = '20260920_release_execution_policy'").run()
    await applyPendingMigrations('sqlite', db, policy)
    const after = db.prepare("SELECT execution_mode as executionMode FROM releases WHERE id = 'rel-active'").get() as { executionMode: string }
    assert.equal(after.executionMode, 'selective')
  } finally {
    db.close()
  }
})

// The SQL predicate in the ready-task queries mirrors the decision function so the database can
// filter without spending its LIMIT on held rows. Two representations can drift, so prove they
// agree on every combination against a real database rather than trusting the comment.
test('the ready-task SQL predicate agrees with the decision function on every combination', async () => {
  const { db, service } = await setup()
  try {
    const expectations: Array<{ taskId: string; eligible: boolean; label: string }> = []
    for (const mode of RELEASE_EXECUTION_MODES) {
      const release = await service.createReleaseAsync({ workspaceId: WS, name: `Parity ${mode}`, executionMode: mode })
      for (const setting of TASK_RELEASE_EXECUTIONS) {
        const taskId = await memberOf(service, release.id, `Parity ${mode} ${setting}`, setting)
        expectations.push({
          taskId,
          eligible: evaluateReleaseDispatchPolicy({ executionMode: mode, taskReleaseExecution: setting }).eligible,
          label: `${mode} x ${setting}`
        })
      }
    }
    assert.equal(expectations.length, 9)
    for (const setting of TASK_RELEASE_EXECUTIONS) {
      const task = await createReadyTask(service, `Parity no release ${setting}`)
      await service.updateTaskAsync({ id: task.id, releaseExecution: setting })
      expectations.push({
        taskId: task.id,
        eligible: evaluateReleaseDispatchPolicy({ executionMode: null, taskReleaseExecution: setting }).eligible,
        label: `no release x ${setting}`
      })
    }

    const ready = new Set((await service.listReadyTasksAsync(LIST, 100)).map((task) => task.id))
    for (const expectation of expectations) {
      assert.equal(ready.has(expectation.taskId), expectation.eligible, `SQL disagrees with the matrix for ${expectation.label}`)
    }
    // Non-vacuous: the combinations must not all land on the same side.
    assert.ok(expectations.some((entry) => entry.eligible), 'expected at least one dispatchable combination')
    assert.ok(expectations.some((entry) => !entry.eligible), 'expected at least one held combination')
  } finally {
    await db.close()
  }
})

test('postgres: the execution policy migration backfills from state and the policy gate holds', async (t) => {
  const probe = new pg.Pool({ host: 'localhost', port: 5432, database: 'codorq-test', ssl: false, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry: { code?: string }) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code || ''))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return
    }
    throw error
  } finally {
    await probe.end()
  }

  const overrides: Parameters<typeof createTestMemoryDb>[0] = { dbEngine: 'postgres', postgres: { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false } }
  const db = await createTestMemoryDb(overrides)
  try {
    const pool = db.getAdapter().requirePostgres()
    // Reproduce a pre-policy database, then exercise the full startup path.
    // The base schema must not index execution_mode before its migration adds it.
    await pool.query('DROP INDEX IF EXISTS idx_releases_workspace_execution_mode')
    await pool.query('ALTER TABLE releases DROP COLUMN IF EXISTS execution_mode')
    await pool.query('ALTER TABLE tasks DROP COLUMN IF EXISTS release_execution')
    await pool.query("DELETE FROM schema_migrations WHERE id = '20260920_release_execution_policy'")

    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
    await service.upsertWorkspaceAsync({ id: WS, title: 'PG policy workspace', paths: ['/tmp/pg-policy-ws'] })
    await pool.query(
      `INSERT INTO releases (id, workspace_id, name, rank, state, revision, created_at, updated_at)
       VALUES ('pg-active', $1, 'PG active', 1, 'active', 1, now(), now()),
              ('pg-planned', $1, 'PG planned', 2, 'planned', 1, now(), now())`,
      [WS]
    )

    const policy = MIGRATIONS.filter((migration) => migration.id === '20260920_release_execution_policy')
    assert.equal(policy.length, 1)
    // A new MemoryDb over the same schema is a restart: an adapter applies its schema once, so
    // calling init() again on the adapter that already ran would be a no-op.
    const restarted = await createTestMemoryDb(overrides)
    await restarted.close()

    const modes = await pool.query<{ id: string; executionMode: string }>(
      'SELECT id, execution_mode as "executionMode" FROM releases WHERE workspace_id = $1 ORDER BY rank',
      [WS]
    )
    assert.deepEqual(modes.rows, [
      { id: 'pg-active', executionMode: 'open' },
      { id: 'pg-planned', executionMode: 'planning_only' }
    ])

    // Re-running is a no-op that preserves an operator's later edit.
    await pool.query("UPDATE releases SET execution_mode = 'selective' WHERE id = 'pg-active'")
    await pool.query("DELETE FROM schema_migrations WHERE id = '20260920_release_execution_policy'")
    await applyPendingMigrations('postgres', pool, policy)
    const after = await pool.query<{ executionMode: string }>("SELECT execution_mode as \"executionMode\" FROM releases WHERE id = 'pg-active'")
    assert.equal(after.rows[0].executionMode, 'selective')

    // And the gate works end to end on PostgreSQL: selective admits only allow_early.
    const task = await createReadyTask(service, 'PG selective member')
    await pool.query('UPDATE tasks SET release_id = $1 WHERE id = $2', ['pg-active', task.id])
    assert.equal(await isDispatchable(service, task.id), false)
    await service.updateTaskAsync({ id: task.id, releaseExecution: 'allow_early' })
    assert.equal(await isDispatchable(service, task.id), true)
  } finally {
    await db.close()
  }
})
