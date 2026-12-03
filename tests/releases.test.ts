import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { ReleaseError } from '../src/core/releases.js'
import { applyPendingMigrations, MIGRATIONS } from '../src/db/migrations.js'
import { SCHEMA_SQL } from '../src/db/schema.js'
import Database from 'better-sqlite3'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

const WS = 'release-ws'
const LIST = `work::workspace-${WS}`

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  await service.upsertWorkspaceAsync({ id: WS, title: 'Release workspace', paths: ['/tmp/release-ws'] })
  return { db, service }
}

async function createTask(service: MemoryService, title: string, metadata: Record<string, unknown> = {}, status: 'draft' | 'ready' = 'ready') {
  return service.createTaskAsync({
    listId: LIST,
    title,
    status,
    metadata: { workspaceId: WS, acceptanceCriteria: ['ok'], testPlan: ['ok'], requiredRoles: ['dev'], ...metadata }
  })
}

async function expectReleaseError(promise: Promise<unknown>, code: string): Promise<ReleaseError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof ReleaseError, `expected ReleaseError, got ${String(error)}`)
    assert.equal(error.code, code)
    return error
  }
  assert.fail(`expected ${code} to be thrown`)
}

test('planned release members are absent from task_ready and cannot start through the update backstop', async () => {
  const { db, service } = await setup()
  try {
    const dev = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'release-gate-dev' })
    const release = await service.createReleaseAsync({ workspaceId: WS, name: 'Gated' })
    const task = await createTask(service, 'Gated implementation')
    await service.moveTasksToReleaseAsync({
      workspaceId: WS,
      targetReleaseId: release.id,
      items: [{ taskId: task.id, expectedUpdatedAt: task.updatedAt }]
    })

    assert.equal((await service.listReadyTasksAsync(LIST)).some((candidate) => candidate.id === task.id), false)
    await expectReleaseError(
      service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id }),
      'RELEASE_NOT_ACTIVE'
    )

    const active = await service.updateReleaseAsync({ releaseId: release.id, expectedRevision: release.revision, state: 'active' })
    assert.equal((await service.listReadyTasksAsync(LIST)).some((candidate) => candidate.id === task.id), true)
    const started = await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    assert.equal(started.status, 'in_progress')
    assert.equal(active.state, 'active')
  } finally {
    await db.close()
  }
})

test('a lead release-gate override is explicit and leaves a durable task event', async () => {
  const { db, service } = await setup()
  try {
    const lead = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['lead', 'dev'], sessionId: 'release-gate-lead' })
    const release = await service.createReleaseAsync({ workspaceId: WS, name: 'Lead override' })
    const task = await createTask(service, 'Explicit override')
    await service.moveTasksToReleaseAsync({
      workspaceId: WS,
      targetReleaseId: release.id,
      items: [{ taskId: task.id, expectedUpdatedAt: task.updatedAt }]
    })

    const started = await service.updateTaskAsync({
      id: task.id,
      status: 'in_progress',
      actorAgentId: lead.id,
      releaseGateOverride: true
    })
    assert.equal(started.status, 'in_progress')
    const events = await service.listTaskEventsForTaskAsync(task.id)
    assert.ok(events.some((event) => event.eventType === 'task_release_gate_override' && event.actorAgentId === lead.id))
  } finally {
    await db.close()
  }
})

test('release lifecycle: create, rank, reorder, transitions, single active, predecessor cycle', async () => {
  const { db, service } = await setup()
  try {
    const r1 = await service.createReleaseAsync({ workspaceId: WS, name: 'R1', version: '0.5.0' })
    const r2 = await service.createReleaseAsync({ workspaceId: WS, name: 'R2' })
    assert.equal(r1.rank, 1)
    assert.equal(r2.rank, 2)
    assert.equal(r1.state, 'planned')

    await expectReleaseError(service.createReleaseAsync({ workspaceId: WS, name: 'r1' }), 'RELEASE_NAME_TAKEN')
    await expectReleaseError(service.createReleaseAsync({ workspaceId: 'missing-ws', name: 'X' }), 'WORKSPACE_NOT_FOUND')

    const r0 = await service.createReleaseAsync({ workspaceId: WS, name: 'R0', rank: 1 })
    let listing = await service.listReleasesAsync({ workspaceId: WS })
    assert.deepEqual(listing.releases.map((r) => [r.name, r.rank]), [['R0', 1], ['R1', 2], ['R2', 3]])

    await expectReleaseError(
      service.reorderReleasesAsync({ workspaceId: WS, orderedReleaseIds: [r2.id, r1.id], expectedRevisions: { [r1.id]: 1, [r2.id]: 1 } }),
      'RELEASE_REORDER_INCOMPLETE'
    )
    const revisions = Object.fromEntries(listing.releases.map((r) => [r.id, r.revision]))
    const reordered = await service.reorderReleasesAsync({ workspaceId: WS, orderedReleaseIds: [r2.id, r0.id, r1.id], expectedRevisions: revisions })
    assert.deepEqual(reordered.map((r) => [r.name, r.rank]), [['R2', 1], ['R0', 2], ['R1', 3]])
    await expectReleaseError(
      service.reorderReleasesAsync({ workspaceId: WS, orderedReleaseIds: [r2.id, r0.id, r1.id], expectedRevisions: revisions }),
      'RELEASE_REVISION_CONFLICT'
    )

    listing = await service.listReleasesAsync({ workspaceId: WS })
    const rev = (id: string) => listing.releases.find((r) => r.id === id)!.revision
    await expectReleaseError(service.updateReleaseAsync({ releaseId: r1.id, expectedRevision: rev(r1.id), state: 'released' }), 'RELEASE_INVALID_TRANSITION')
    await expectReleaseError(service.updateReleaseAsync({ releaseId: r1.id, expectedRevision: 99, state: 'active' }), 'RELEASE_REVISION_CONFLICT')

    const active1 = await service.updateReleaseAsync({ releaseId: r1.id, expectedRevision: rev(r1.id), state: 'active' })
    assert.equal(active1.state, 'active')
    const conflict = await expectReleaseError(service.updateReleaseAsync({ releaseId: r2.id, expectedRevision: rev(r2.id), state: 'active' }), 'RELEASE_ALREADY_ACTIVE')
    assert.deepEqual(conflict.details.activeReleaseIds, [r1.id])
    const active2 = await service.updateReleaseAsync({ releaseId: r2.id, expectedRevision: rev(r2.id), state: 'active', allowParallel: true })
    assert.equal(active2.state, 'active')

    // predecessor chain r0 -> r1 -> r2 -> r0 must be rejected
    listing = await service.listReleasesAsync({ workspaceId: WS })
    const rev2 = (id: string) => listing.releases.find((r) => r.id === id)!.revision
    await service.updateReleaseAsync({ releaseId: r1.id, expectedRevision: rev2(r1.id), predecessorReleaseId: r0.id })
    listing = await service.listReleasesAsync({ workspaceId: WS })
    await service.updateReleaseAsync({ releaseId: r2.id, expectedRevision: rev2(r2.id) + 0, predecessorReleaseId: r1.id }).catch(async () => {
      const fresh = await service.listReleasesAsync({ workspaceId: WS })
      return service.updateReleaseAsync({ releaseId: r2.id, expectedRevision: fresh.releases.find((r) => r.id === r2.id)!.revision, predecessorReleaseId: r1.id })
    })
    listing = await service.listReleasesAsync({ workspaceId: WS })
    await expectReleaseError(
      service.updateReleaseAsync({ releaseId: r0.id, expectedRevision: listing.releases.find((r) => r.id === r0.id)!.revision, predecessorReleaseId: r2.id }),
      'RELEASE_PREDECESSOR_CYCLE'
    )
    await expectReleaseError(
      service.updateReleaseAsync({ releaseId: r0.id, expectedRevision: listing.releases.find((r) => r.id === r0.id)!.revision, predecessorReleaseId: r0.id }),
      'RELEASE_PREDECESSOR_CYCLE'
    )
  } finally {
    await db.close()
  }
})

test('membership: transitive roots, whole-subtree moves, child divergence, stale conflict, released lock, inheritance', async () => {
  const { db, service } = await setup()
  try {
    const summary = await createTask(service, 'Summary S', { isSummaryTask: true }, 'draft')
    const t1 = await createTask(service, 'T1', { summaryTaskId: summary.id })
    const t1a = await createTask(service, 'T1a', { parentTaskId: t1.id })
    const nested = await createTask(service, 'Nested S2', { parentSummaryTaskId: summary.id, isSummaryTask: true }, 'draft')
    const t2 = await createTask(service, 'T2', { summaryTaskId: nested.id })
    const standalone = await createTask(service, 'Standalone X')

    const r1 = await service.createReleaseAsync({ workspaceId: WS, name: 'R1' })

    // a non-root cannot be moved directly, and the receipt names the top root
    const divergence = await expectReleaseError(
      service.moveTasksToReleaseAsync({ workspaceId: WS, targetReleaseId: r1.id, items: [{ taskId: t2.id, expectedUpdatedAt: t2.updatedAt }] }),
      'CHILD_RELEASE_DIVERGENCE'
    )
    assert.equal(divergence.details.rootTaskId, summary.id)

    // moving the top summary moves the whole subtree, depth 3 included
    const receipt = await service.moveTasksToReleaseAsync({
      workspaceId: WS, targetReleaseId: r1.id, items: [{ taskId: summary.id, expectedUpdatedAt: summary.updatedAt }]
    })
    assert.deepEqual(receipt.moved.map((m) => m.taskId).sort(), [summary.id, t1.id, t1a.id, nested.id, t2.id].sort())
    for (const id of [summary.id, t1.id, t1a.id, nested.id, t2.id]) {
      assert.equal((await service.getTaskByIdAsync(id))?.releaseId, r1.id, `${id} should be in R1`)
    }
    assert.equal((await service.getTaskByIdAsync(standalone.id))?.releaseId, null)

    // stale expectedUpdatedAt rejects the whole batch, standalone untouched
    await expectReleaseError(
      service.moveTasksToReleaseAsync({
        workspaceId: WS, targetReleaseId: r1.id,
        items: [{ taskId: standalone.id, expectedUpdatedAt: standalone.updatedAt }, { taskId: summary.id, expectedUpdatedAt: summary.updatedAt }]
      }),
      'RELEASE_MEMBERSHIP_CONFLICT'
    )
    assert.equal((await service.getTaskByIdAsync(standalone.id))?.releaseId, null)

    // inheritance on create and on re-parent
    const t3 = await createTask(service, 'T3 under S', { summaryTaskId: summary.id })
    assert.equal(t3.releaseId, r1.id)
    const y = await createTask(service, 'Y with own child')
    const yChild = await createTask(service, 'Y child', { parentTaskId: y.id })
    const reparented = await service.updateTaskAsync({ id: y.id, actorAgent: 'human', metadata: { summaryTaskId: summary.id } })
    assert.equal(reparented.releaseId, r1.id)
    assert.equal((await service.getTaskByIdAsync(yChild.id))?.releaseId, r1.id, 'subtree follows the re-parented task')

    // progress counts executable leaves once: leaves T1a, T2, T3, Y child; containers S, S2, T1, Y
    const listing = await service.listReleasesAsync({ workspaceId: WS })
    const progress = listing.releases.find((r) => r.id === r1.id)!.progress
    assert.equal(progress.leafTotal, 4)
    assert.equal(progress.summaries, 4)
    assert.equal(progress.leafDone, 0)

    // task_graph carries release state per node
    const graph = await service.getTaskGraphAsync(LIST)
    assert.equal(graph.releasesById?.[r1.id]?.name, 'R1')
    assert.equal(graph.tasks.find((t) => t.id === t2.id)?.releaseState, 'planned')
    assert.equal(graph.tasks.find((t) => t.id === standalone.id)?.releaseState, null)

    // released scope is frozen in both directions
    const fresh = (await service.listReleasesAsync({ workspaceId: WS })).releases.find((r) => r.id === r1.id)!
    const active = await service.updateReleaseAsync({ releaseId: r1.id, expectedRevision: fresh.revision, state: 'active' })
    await service.updateReleaseAsync({ releaseId: r1.id, expectedRevision: active.revision, state: 'released' })
    const summaryNow = (await service.getTaskByIdAsync(summary.id))!
    await expectReleaseError(
      service.moveTasksToReleaseAsync({ workspaceId: WS, targetReleaseId: null, items: [{ taskId: summary.id, expectedUpdatedAt: summaryNow.updatedAt }] }),
      'RELEASE_SCOPE_LOCKED'
    )
    const standaloneNow = (await service.getTaskByIdAsync(standalone.id))!
    await expectReleaseError(
      service.moveTasksToReleaseAsync({ workspaceId: WS, targetReleaseId: r1.id, items: [{ taskId: standalone.id, expectedUpdatedAt: standaloneNow.updatedAt }] }),
      'RELEASE_SCOPE_LOCKED'
    )
    await expectReleaseError(createTask(service, 'late child', { summaryTaskId: summary.id }), 'RELEASE_SCOPE_LOCKED')

    // membership never touched status or assignment
    assert.equal((await service.getTaskByIdAsync(t1.id))?.status, 'ready')
  } finally {
    await db.close()
  }
})

test('membership: unresolvable roots are rejected without a partial move', async () => {
  const { db, service } = await setup()
  try {
    const b = await createTask(service, 'B')
    const a = await createTask(service, 'A', { parentTaskId: b.id })
    // re-parenting B under A would close the cycle B -> A -> B: the write path rejects it (contract 4.2)
    await expectReleaseError(
      service.updateTaskAsync({ id: b.id, actorAgent: 'human', metadata: { parentTaskId: a.id } }),
      'ROOT_UNRESOLVABLE'
    )
    // legacy data can still contain a cycle; inject one below the API and prove the move path refuses it
    const sqlite = db.getAdapter().requireSqlite()
    const row = sqlite.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(b.id) as { metadata_json: string }
    sqlite.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.metadata_json), parentTaskId: a.id }), b.id)
    const r1 = await service.createReleaseAsync({ workspaceId: WS, name: 'R1' })
    const bNow = (await service.getTaskByIdAsync(b.id))!
    const error = await expectReleaseError(
      service.moveTasksToReleaseAsync({ workspaceId: WS, targetReleaseId: r1.id, items: [{ taskId: b.id, expectedUpdatedAt: bNow.updatedAt }] }),
      'ROOT_UNRESOLVABLE'
    )
    assert.equal(error.details.reason, 'cycle')
    assert.equal((await service.getTaskByIdAsync(a.id))?.releaseId, null)
    assert.equal((await service.getTaskByIdAsync(b.id))?.releaseId, null)
  } finally {
    await db.close()
  }
})

test('leaving active clears scheduler-written assignments on unclaimed ready members only', async () => {
  const { db, service } = await setup()
  try {
    const r1 = await service.createReleaseAsync({ workspaceId: WS, name: 'R1' })
    const scheduled = await createTask(service, 'Scheduler assigned')
    const leadAssigned = await createTask(service, 'Lead assigned')
    const sqlite = db.getAdapter().requireSqlite()
    const inject = (taskId: string, agentId: string, claimMode: string) => {
      const row = sqlite.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(taskId) as { metadata_json: string }
      const metadata = { ...JSON.parse(row.metadata_json), assignedAgentId: agentId, routing: { assignedAgentId: agentId, claimMode } }
      sqlite.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), taskId)
    }
    inject(scheduled.id, 'agent-sched', 'scheduler_idle_wake')
    inject(leadAssigned.id, 'agent-lead', 'role_pull')
    await service.moveTasksToReleaseAsync({
      workspaceId: WS, targetReleaseId: r1.id,
      items: [
        { taskId: scheduled.id, expectedUpdatedAt: scheduled.updatedAt },
        { taskId: leadAssigned.id, expectedUpdatedAt: leadAssigned.updatedAt }
      ]
    })
    const active = await service.updateReleaseAsync({ releaseId: r1.id, expectedRevision: r1.revision, state: 'active' })
    await service.updateReleaseAsync({ releaseId: r1.id, expectedRevision: active.revision, state: 'planned' })
    const scheduledNow = (await service.getTaskByIdAsync(scheduled.id))!
    const leadNow = (await service.getTaskByIdAsync(leadAssigned.id))!
    assert.equal(scheduledNow.metadata?.assignedAgentId, undefined)
    assert.equal((scheduledNow.metadata?.routing as Record<string, unknown> | undefined)?.assignedAgentId, undefined)
    assert.equal(leadNow.metadata?.assignedAgentId, 'agent-lead')
    assert.equal(scheduledNow.status, 'ready')
    const events = await service.listTaskEventsForTaskAsync(scheduled.id)
    assert.ok(events.some((event) => event.eventType === 'release_gate_unassigned'))
  } finally {
    await db.close()
  }
})

test('migration 20260906_releases_v1 upgrades a pre-release database idempotently and preserves tasks', async () => {
  // A pre-release database: the shipped base schema with every release object removed, populated with raw rows.
  const legacySchema = SCHEMA_SQL
    .replace(/CREATE TABLE IF NOT EXISTS releases \([\s\S]*?\);\n(?:CREATE (?:UNIQUE )?INDEX IF NOT EXISTS idx_releases_[^\n]*\n)+\n/, '')
    .replace(/  release_id TEXT,\n/, '')
    .replace(/,\n  FOREIGN KEY \(release_id\) REFERENCES releases\(id\) ON DELETE RESTRICT\n\);\n/, '\n);\n')
    .replace(/\nCREATE TABLE IF NOT EXISTS release_events \([\s\S]*?\);\n/, '')
  assert.ok(!/releases/.test(legacySchema), 'legacy schema must not mention releases')
  const sqlite = new Database(':memory:')
  const db = { close: async () => sqlite.close() }
  try {
    sqlite.exec(legacySchema)
    const now = new Date().toISOString()
    sqlite.prepare("INSERT INTO workspaces (id, title, namespace, created_at, updated_at) VALUES (?, ?, 'work', ?, ?)").run(WS, 'Legacy', now, now)
    sqlite.prepare('INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(LIST, LIST, now, now)
    const insertTask = sqlite.prepare('INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
    insertTask.run('legacy-a', LIST, 'Legacy A', 'draft', now, now, JSON.stringify({ isSummaryTask: true, workspaceId: WS }))
    insertTask.run('legacy-b', LIST, 'Legacy B', 'ready', now, now, JSON.stringify({ summaryTaskId: 'legacy-a', workspaceId: WS }))
    const before = sqlite.prepare('SELECT count(*) as n FROM tasks').get() as { n: number }
    assert.ok(!(sqlite.pragma('table_info(tasks)') as Array<{ name: string }>).some((c) => c.name === 'release_id'))

    const migration = MIGRATIONS.find((m) => m.id === '20260906_releases_v1')!
    const first = await applyPendingMigrations('sqlite', sqlite, [migration])
    assert.deepEqual(first.applied, ['20260906_releases_v1'])
    const second = await applyPendingMigrations('sqlite', sqlite, [migration])
    assert.deepEqual(second.applied, [])

    const columns = sqlite.pragma('table_info(tasks)') as Array<{ name: string }>
    assert.ok(columns.some((c) => c.name === 'release_id'))
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('releases', 'release_events')").all() as Array<{ name: string }>
    assert.deepEqual(tables.map((t) => t.name).sort(), ['release_events', 'releases'])
    const after = sqlite.prepare('SELECT count(*) as n FROM tasks').get() as { n: number }
    assert.equal(after.n, before.n)
    const backlog = sqlite.prepare('SELECT count(*) as n FROM tasks WHERE release_id IS NULL').get() as { n: number }
    assert.equal(backlog.n, before.n, 'no backfill: every existing task stays in Backlog')
  } finally {
    await db.close()
  }
})
