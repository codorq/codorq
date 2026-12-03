import test from 'node:test'
import assert from 'node:assert/strict'
import type pg from 'pg'
import type Database from 'better-sqlite3'
import { applyPendingMigrations, getMigrationStatus, MIGRATIONS } from '../src/db/migrations.js'
import { deliveryTaskIdFor, runTaskWorkflowUpgrade } from '../src/db/task-workflow-upgrade.js'
import { readFileSync } from 'node:fs'
import Sqlite from 'better-sqlite3'
import { MemoryDb } from '../src/db/index.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

const MIGRATION_ID = '20261106_task_workflow_phase_v1'
const T0 = '2026-10-01T10:00:00.000Z'
const CANDIDATE = 'c'.repeat(40)

type Engine = 'sqlite' | 'postgres'

interface Harness {
  engine: Engine
  raw: pg.Pool | Database.Database
  all(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>
  run(sql: string, params?: unknown[]): Promise<void>
}

function harness(engine: Engine, raw: pg.Pool | Database.Database): Harness {
  const numbered = (sql: string) => { let index = 0; return sql.replace(/\?/g, () => `$${++index}`) }
  return engine === 'sqlite'
    ? {
      engine, raw,
      async all(sql, params = []) { return (raw as Database.Database).prepare(sql).all(...params) as Record<string, unknown>[] },
      async run(sql, params = []) { (raw as Database.Database).prepare(sql).run(...params) }
    }
    : {
      engine, raw,
      async all(sql, params = []) { return (await (raw as pg.Pool).query(numbered(sql), params)).rows },
      async run(sql, params = []) { await (raw as pg.Pool).query(numbered(sql), params) }
    }
}

interface FixtureTask { id: string; status: string; listId?: string; metadata?: Record<string, unknown>; releaseExecution?: string }

const transition = (from: string, to: string) => ({ execution: { lastTransition: { from, to, at: T0 } } })

const TASKS: FixtureTask[] = [
  { id: 't01-draft', status: 'draft' },
  { id: 't02-ready', status: 'ready' },
  { id: 't03-in-progress', status: 'in_progress', metadata: { assignedAgentId: 'dev-1', ...transition('ready', 'in_progress') } },
  { id: 't04-blocked-proven', status: 'blocked', metadata: { blockedReason: 'waiting for the operator', ...transition('review_in_progress', 'blocked') } },
  { id: 't05-blocked-unproven', status: 'blocked', metadata: { blockedReason: 'unclear' } },
  { id: 't06-ready-for-review', status: 'ready_for_review' },
  { id: 't07-changes-required', status: 'changes_required' },
  { id: 't08-changes-required-no-finding', status: 'changes_required' },
  { id: 't09-qa-failed', status: 'qa_failed' },
  { id: 't10-qa-failed-no-result', status: 'qa_failed' },
  {
    id: 't11-tested', status: 'tested', metadata: {
      acceptedCandidate: { commit: CANDIDATE, qaResultId: 'qa-t11' },
      integrationOwnerAgentId: 'dev-1',
      deliveryReceipt: { integration: { state: 'in_progress' } }
    }
  },
  { id: 't12-tested-mismatch', status: 'tested', metadata: { acceptedCandidate: { commit: CANDIDATE, qaResultId: 'qa-t12' } } },
  { id: 't13-tested-unproven', status: 'tested' },
  { id: 't14-done', status: 'done', metadata: { completionPolicy: 'non_git' } },
  { id: 't15-cancelled', status: 'cancelled', metadata: { cancelReason: 'superseded' } },
  { id: 't16-summary', status: 'in_progress', metadata: { isSummaryTask: true, assignedAgentId: 'lead-1' } },
  { id: 't17-held-release', status: 'ready_for_qa', releaseExecution: 'hold' },
  { id: 't18-qa-active', status: 'qa_in_progress', metadata: { assignedAgentId: 'qa-1', ...transition('ready_for_qa', 'qa_in_progress') } },
  // The last transition names an older reviewer; the current assignee is the only claim evidence.
  { id: 't19-review-active', status: 'review_in_progress', metadata: { assignedAgentId: 'rev-1', execution: { lastTransition: { from: 'ready_for_review', to: 'review_in_progress', at: T0, actorAgentId: 'rev-old' } } } },
  { id: 't20-tested-no-workspace', status: 'tested', listId: 'work::workspace-ws-gone', metadata: { workspaceId: 'ws-gone', acceptedCandidate: { commit: CANDIDATE, qaResultId: 'qa-t20' } } },
  { id: 't21-tested-non-git', status: 'tested', metadata: { completionPolicy: 'non_git', nonGitResultRef: { kind: 'qa_result', id: 'qa-t21' } } },
  { id: 't22-tested-non-git-pending', status: 'tested', metadata: { completionPolicy: 'non_git', acceptedCandidate: { qaResultId: 'qa-t22' }, integrationLane: { holderAgentId: 'dev-1' } } },
  {
    id: 't23-done-historical', status: 'done', metadata: {
      completedAt: '2026-09-15T08:00:00.000Z',
      deliveryReceipt: { integration: { state: 'complete', commit: CANDIDATE }, push: { state: 'complete' } }
    }
  },
  { id: 't24-tested-paused-workspace', status: 'tested', listId: 'work::workspace-ws-p', metadata: { workspaceId: 'ws-p', acceptedCandidate: { commit: CANDIDATE, qaResultId: 'qa-t24' } } }
]
const DELIVERY_ID = deliveryTaskIdFor('t11-tested', CANDIDATE)
const PAUSED_DELIVERY_ID = deliveryTaskIdFor('t24-tested-paused-workspace', CANDIDATE)
const DELIVERY_IDS = [DELIVERY_ID, PAUSED_DELIVERY_ID]

const EXPECTED: Record<string, { state: string; phase: string | null; ambiguity: string | null }> = {
  't01-draft': { state: 'mapped', phase: null, ambiguity: null },
  't02-ready': { state: 'mapped', phase: 'ready', ambiguity: null },
  't03-in-progress': { state: 'claim_recovery_required', phase: 'in_progress', ambiguity: 'claim_session_provenance_unproven' },
  't04-blocked-proven': { state: 'mapped', phase: 'review', ambiguity: null },
  't05-blocked-unproven': { state: 'held', phase: null, ambiguity: 'blocked_phase_unproven' },
  't06-ready-for-review': { state: 'mapped', phase: 'review', ambiguity: null },
  't07-changes-required': { state: 'mapped', phase: 'in_progress', ambiguity: null },
  't08-changes-required-no-finding': { state: 'held', phase: 'in_progress', ambiguity: 'changes_required_without_review_outcome' },
  't09-qa-failed': { state: 'mapped', phase: 'in_progress', ambiguity: null },
  't10-qa-failed-no-result': { state: 'held', phase: 'in_progress', ambiguity: 'qa_failed_without_result' },
  't11-tested': { state: 'mapped', phase: 'done', ambiguity: null },
  't12-tested-mismatch': { state: 'held', phase: null, ambiguity: 'tested_qa_candidate_mismatch' },
  't13-tested-unproven': { state: 'held', phase: null, ambiguity: 'tested_qa_evidence_unproven' },
  't14-done': { state: 'mapped', phase: 'done', ambiguity: null },
  't15-cancelled': { state: 'mapped', phase: null, ambiguity: null },
  't16-summary': { state: 'summary_excluded', phase: null, ambiguity: null },
  't17-held-release': { state: 'mapped', phase: 'testing', ambiguity: null },
  't18-qa-active': { state: 'claim_recovery_required', phase: 'testing', ambiguity: 'claim_session_provenance_unproven' },
  't19-review-active': { state: 'claim_recovery_required', phase: 'review', ambiguity: 'claim_session_provenance_unproven' },
  't20-tested-no-workspace': { state: 'held', phase: null, ambiguity: 'tested_delivery_unlinked' },
  't21-tested-non-git': { state: 'mapped', phase: 'done', ambiguity: null },
  't22-tested-non-git-pending': { state: 'held', phase: null, ambiguity: 'non_git_delivery_pending' },
  't23-done-historical': { state: 'mapped', phase: 'done', ambiguity: null },
  't24-tested-paused-workspace': { state: 'mapped', phase: 'done', ambiguity: null },
  [DELIVERY_ID]: { state: 'mapped', phase: 'ready', ambiguity: null },
  [PAUSED_DELIVERY_ID]: { state: 'mapped', phase: 'ready', ambiguity: null }
}

// Released schemas before 0.6 lack qa_results.candidate_commit; 0.4.0 also lacks tasks.release_execution.
async function seed(h: Harness, columns: { qaCandidate: boolean; releaseExecution: boolean } = { qaCandidate: true, releaseExecution: true }): Promise<void> {
  await h.run('INSERT INTO workspaces (id, title, namespace, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['ws-a', 'A', 'work', T0, T0])
  await h.run('INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['ws-p', 'Paused', 'work', 'paused', T0, T0])
  await h.run('INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)', ['work::workspace-ws-p', 'Paused', T0, T0])
  // A live session for the active implementer: liveness is not proof that it holds the claim.
  await h.run('INSERT INTO sessions (id, agent, agent_id, workspace_id, status, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['sess-dev-1', 'claude', 'dev-1', 'ws-a', 'active', T0, T0, T0])
  await h.run('INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)', ['work::workspace-ws-a', 'A', T0, T0])
  await h.run('INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)', ['work::workspace-ws-gone', 'Gone', T0, T0])
  for (const task of TASKS) {
    const values = [task.id, task.listId ?? 'work::workspace-ws-a', task.id, task.status, T0, T0,
      JSON.stringify({ workspaceId: 'ws-a', parentTaskId: 'summary-1', ...(task.metadata ?? {}) })]
    await h.run(
      `INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json${columns.releaseExecution ? ', release_execution' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?${columns.releaseExecution ? ', ?' : ''})`,
      columns.releaseExecution ? [...values, task.releaseExecution ?? null] : values
    )
  }
  const finding = (id: string, taskId: string, blocking: boolean) => h.run(
    'INSERT INTO review_findings (id, workspace_id, task_id, author_agent_id, severity, category, title, detail, status, blocking, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, 'ws-a', taskId, 'rev-1', 'medium', 'bug', 'defect', 'detail', 'open', h.engine === 'sqlite' ? (blocking ? 1 : 0) : blocking, T0, T0]
  )
  await finding('f-t07', 't07-changes-required', true)
  await finding('f-t08', 't08-changes-required-no-finding', false)
  const qa = (id: string, taskId: string, outcome: string, commit: string | null, at = T0) => columns.qaCandidate
    ? h.run('INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, candidate_commit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, 'ws-a', taskId, 'qa-1', outcome, '["check"]', commit, at])
    : h.run('INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, 'ws-a', taskId, 'qa-1', outcome, '["check"]', at])
  await qa('qa-t09', 't09-qa-failed', 'fail', null)
  await qa('qa-t10-old', 't10-qa-failed-no-result', 'fail', null, '2026-09-01T00:00:00.000Z')
  await qa('qa-t10', 't10-qa-failed-no-result', 'pass', null)
  await qa('qa-t11', 't11-tested', 'pass', CANDIDATE)
  await qa('qa-t12', 't12-tested-mismatch', 'pass', 'd'.repeat(40))
  await qa('qa-t20', 't20-tested-no-workspace', 'pass', CANDIDATE)
  await qa('qa-t21', 't21-tested-non-git', 'pass', null)
  await qa('qa-t22', 't22-tested-non-git-pending', 'pass', null)
  await qa('qa-t24', 't24-tested-paused-workspace', 'pass', CANDIDATE)
  // Source-to-delivery dependencies stay on their tasks; the generated delivery task inherits none.
  await h.run('INSERT INTO task_dependencies (task_id, depends_on_task_id, dep_type, created_at) VALUES (?, ?, ?, ?)', ['t02-ready', 't11-tested', 'blocks', T0])
  await h.run('INSERT INTO task_dependencies (task_id, depends_on_task_id, dep_type, created_at) VALUES (?, ?, ?, ?)', ['t11-tested', 't06-ready-for-review', 'blocks', T0])
  for (const [taskId, eventType] of [['t11-tested', 'task_created'], ['t11-tested', 'status_changed'], ['t23-done-historical', 'status_changed']]) {
    await h.run('INSERT INTO task_events (list_id, task_id, event_type, actor_agent_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['work::workspace-ws-a', taskId, eventType, 'dev-1', '{}', T0])
  }
}

// Every pre-existing row; the only rows the upgrade adds are its linked delivery tasks.
async function snapshot(h: Harness): Promise<string> {
  const parts = [JSON.stringify(await h.all(`SELECT * FROM tasks WHERE id NOT IN (?, ?) ORDER BY 1`, DELIVERY_IDS))]
  for (const table of ['review_findings', 'qa_results', 'task_events', 'task_dependencies', 'sessions', 'workspaces']) parts.push(JSON.stringify(await h.all(`SELECT * FROM ${table} ORDER BY 1`)))
  return parts.join('\n')
}

const SOURCE_EXCEPTIONS = Object.entries(EXPECTED).filter(([, value]) => value.ambiguity).map(([id]) => id).sort()

async function mappings(h: Harness) {
  return h.all('SELECT task_id, state, lifecycle_phase, ambiguity, delivery_task_id, source_updated_at, translation_json FROM task_workflow_mappings ORDER BY task_id, mapped_at, source_updated_at')
}

async function withDb(engine: Engine, body: (h: Harness) => Promise<void>): Promise<void> {
  const db = await createTestMemoryDb({ dbEngine: engine })
  try {
    const raw = engine === 'sqlite' ? db.getAdapter().requireSqlite() : db.getAdapter().requirePostgres()
    await body(harness(engine, raw))
  } finally {
    await db.close()
  }
}

// Re-open the upgrade so the normal migration path maps rows that existed before it.
async function reopenMigration(h: Harness): Promise<void> {
  await h.run('DELETE FROM schema_migrations WHERE id = ?', [MIGRATION_ID])
}


const byTask = (rows: Record<string, unknown>[]) => Object.fromEntries(rows.map(row => [row.task_id, { state: row.state, phase: row.lifecycle_phase, ambiguity: row.ambiguity }]))

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: the registered upgrade maps all 13 statuses, keeps existing rows byte-identical and a re-run is a no-op`, async () => {
    await withDb(engine, async h => {
      assert.equal(MIGRATIONS.filter(migration => migration.id === MIGRATION_ID).length, 1, 'the workflow upgrade is registered once')
      await seed(h)
      await reopenMigration(h)
      const before = await snapshot(h)

      const dryRun = await runTaskWorkflowUpgrade(engine, h.raw, { dryRun: true })
      assert.equal(dryRun.mode, 'dry_run')
      assert.equal((await mappings(h)).length, 0, 'a dry run writes no mapping')
      assert.equal((await h.all('SELECT id FROM tasks WHERE id IN (?, ?)', DELIVERY_IDS)).length, 0, 'a dry run creates no delivery task')

      const result = await applyPendingMigrations(engine, h.raw)
      assert.deepEqual(result.applied, [MIGRATION_ID])
      const status = await getMigrationStatus(engine, h.raw)
      assert.equal(status.find(entry => entry.id === MIGRATION_ID)?.status, 'applied')
      assert.equal(await snapshot(h), before, 'existing task rows, findings, QA results, events and dependencies are unchanged')

      const rows = await mappings(h)
      assert.deepEqual(byTask(rows), EXPECTED)
      const statuses = new Set(TASKS.filter(task => !task.metadata?.isSummaryTask).map(task => task.status))
      assert.equal(statuses.size, 13, 'the fixture covers every legacy status')

      const [delivery] = await h.all('SELECT list_id, status, release_execution, metadata_json FROM tasks WHERE id = ?', [DELIVERY_ID])
      assert.equal(delivery.list_id, 'work::workspace-ws-a')
      assert.equal(delivery.status, 'ready')
      assert.equal(delivery.release_execution, 'hold', 'generated delivery work stays out of dispatch')
      const deliveryMetadata = JSON.parse(String(delivery.metadata_json))
      assert.equal(deliveryMetadata.workspaceId, 'ws-a')
      assert.equal(deliveryMetadata.parentTaskId, 'summary-1')
      assert.equal(deliveryMetadata.assignedAgentId, undefined, 'no owner is assigned by the upgrade')
      assert.deepEqual(deliveryMetadata.evidence.deliveryFor, {
        sourceTaskId: 't11-tested', candidateCommit: CANDIDATE, qaResultId: 'qa-t11', integrationOwnerAgentId: 'dev-1',
        existingReceiptKeys: ['deliveryReceipt', 'integrationOwnerAgentId'], createdBy: 'workflow_upgrade:five-phase-v1'
      })
      const links = await h.all('SELECT source_task_id, candidate_commit, delivery_task_id, qa_result_id FROM task_delivery_links')
      assert.deepEqual(links.filter(link => link.source_task_id === 't11-tested'), [{ source_task_id: 't11-tested', candidate_commit: CANDIDATE, delivery_task_id: DELIVERY_ID, qa_result_id: 'qa-t11' }])
      assert.equal(links.length, DELIVERY_IDS.length)
      assert.equal(deliveryMetadata.reviewedCandidate, undefined, 'no review acceptance is fabricated for the delivery task')
      assert.equal(deliveryMetadata.acceptedCandidate, undefined, 'no QA acceptance is fabricated for the delivery task')
      assert.deepEqual(await h.all('SELECT task_id FROM task_dependencies WHERE task_id IN (?, ?) OR depends_on_task_id IN (?, ?)', [...DELIVERY_IDS, ...DELIVERY_IDS]), [])
      const [paused] = await h.all('SELECT list_id, release_execution FROM tasks WHERE id = ?', [PAUSED_DELIVERY_ID])
      assert.deepEqual(paused, { list_id: 'work::workspace-ws-p', release_execution: 'hold' }, 'a paused workspace keeps its pause; its delivery task is held')
      const nonGit = JSON.parse(String(rows.find(row => row.task_id === 't21-tested-non-git')!.translation_json))
      assert.deepEqual(nonGit.delivery, { required: false, taskId: null, receipts: [] }, 'non-Git completion needs no delivery task')
      const newer = JSON.parse(String(rows.find(row => row.task_id === 't19-review-active')!.translation_json))
      assert.equal(newer.sourceClaim.agentId, 'rev-1', 'the older transition actor is not inherited as the claim')
      const tested = rows.find(row => row.task_id === 't11-tested')!
      assert.equal(tested.delivery_task_id, DELIVERY_ID)
      const testedTranslation = JSON.parse(String(tested.translation_json))
      assert.equal(testedTranslation.ambiguity, null, 'the translator itself resolves the linked delivery')
      assert.deepEqual(testedTranslation.delivery, { required: true, taskId: DELIVERY_ID, receipts: [] })

      const active = JSON.parse(String(rows.find(row => row.task_id === 't03-in-progress')!.translation_json))
      assert.equal(active.claim, null, 'an unproven session never becomes an active canonical claim')
      assert.deepEqual(active.sourceClaim, { agentId: 'dev-1', claimedAt: T0 })
      const blocked = JSON.parse(String(rows.find(row => row.task_id === 't04-blocked-proven')!.translation_json))
      assert.deepEqual(blocked.wait, { reason: 'legacy_unclassified', rawReason: 'waiting for the operator' })
      const changes = JSON.parse(String(rows.find(row => row.task_id === 't07-changes-required')!.translation_json))
      assert.deepEqual(changes.outcomeEvidence.reviewFindingIds, ['f-t07'])
      const cancelled = JSON.parse(String(rows.find(row => row.task_id === 't15-cancelled')!.translation_json))
      assert.deepEqual(cancelled.terminalOutcome, { kind: 'cancelled', reason: 'superseded' })

      const second = await runTaskWorkflowUpgrade(engine, h.raw)
      assert.equal(second.newlyMapped, 0)
      assert.equal(second.alreadyMapped, TASKS.length + DELIVERY_IDS.length)
      assert.deepEqual(second.exceptions.map(entry => entry.taskId), SOURCE_EXCEPTIONS, 'a no-op re-run still lists every held row')
      assert.deepEqual(second.deliveryTasks, { created: 0, linked: 0 })
      assert.equal((await mappings(h)).length, TASKS.length + DELIVERY_IDS.length)
      assert.equal((await h.all('SELECT delivery_task_id FROM task_delivery_links')).length, DELIVERY_IDS.length)
      assert.equal(await snapshot(h), before)

      const runs = await h.all('SELECT summary_json FROM task_workflow_upgrade_runs WHERE finished_at IS NOT NULL')
      assert.equal(runs.length, 2, 'each applying run over existing tasks leaves an audit record; the empty fresh init leaves none')
      const migrationRun = runs.map(run => JSON.parse(String(run.summary_json))).find(summary => summary.newlyMapped > 0)
      assert.deepEqual(migrationRun.exceptions.map((entry: { taskId: string }) => entry.taskId), SOURCE_EXCEPTIONS, 'the upgrade persists its full exception report')
      assert.deepEqual(dryRun.exceptions, migrationRun.exceptions)
      assert.deepEqual(dryRun.deliveryTasks, { created: DELIVERY_IDS.length, linked: 0 })
    })
  })

  test(`${engine}: the exception report names each held task with one next action`, async () => {
    await withDb(engine, async h => {
      await seed(h)
      const report = await runTaskWorkflowUpgrade(engine, h.raw)
      assert.deepEqual(report.exceptions.map(entry => entry.taskId), SOURCE_EXCEPTIONS)
      for (const entry of report.exceptions) assert.ok(entry.nextAction.length > 20, entry.taskId)
      assert.deepEqual(report.states, { mapped: 13, claim_recovery_required: 3, held: 7, summary_excluded: 1 })
      assert.deepEqual(report.deliveryTasks, { created: DELIVERY_IDS.length, linked: 0 })
      assert.equal((await h.all('SELECT id FROM tasks WHERE list_id = ?', ['work::workspace-ws-gone'])).length, 1, 'no delivery task without a resolvable workspace')
    })
  })

  test(`${engine}: evidence-only reconciliation is picked up by a re-run`, async () => {
    await withDb(engine, async h => {
      await seed(h)
      await runTaskWorkflowUpgrade(engine, h.raw)
      await h.run(
        'INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ['qa-t10-new', 'ws-a', 't10-qa-failed-no-result', 'qa-1', 'fail', '["check"]', '2026-10-03T00:00:00.000Z']
      )
      const report = await runTaskWorkflowUpgrade(engine, h.raw)
      assert.equal(report.newlyMapped, 1)
      assert.ok(!report.exceptions.some(entry => entry.taskId === 't10-qa-failed-no-result'))
      const history = (await mappings(h)).filter(row => row.task_id === 't10-qa-failed-no-result')
      assert.deepEqual(history.map(row => row.state), ['held', 'mapped'], 'the earlier mapping is kept')
    })
  })

  test(`${engine}: an interrupted upgrade resumes without duplicate mappings or delivery tasks`, async () => {
    await withDb(engine, async h => {
      await seed(h)
      let calls = 0
      const failingClock = () => {
        calls += 1
        if (calls === 14) throw new Error('simulated interruption')
        return T0
      }
      await assert.rejects(runTaskWorkflowUpgrade(engine, h.raw, { now: failingClock }), /simulated interruption/)
      const partial = await mappings(h)
      assert.ok(partial.length > 0 && partial.length < TASKS.length, `partial progress is committed per task (${partial.length})`)

      const resumed = await runTaskWorkflowUpgrade(engine, h.raw)
      // A delivery task created by this run is mapped in its source's transaction, not scanned again.
      assert.equal(resumed.alreadyMapped + resumed.newlyMapped + resumed.deliveryTasks.created, TASKS.length + DELIVERY_IDS.length)
      assert.equal(resumed.alreadyMapped, partial.length)
      const rows = await mappings(h)
      assert.equal(rows.length, TASKS.length + DELIVERY_IDS.length)
      assert.equal(new Set(rows.map(row => row.task_id)).size, TASKS.length + DELIVERY_IDS.length)
      assert.equal((await h.all('SELECT delivery_task_id FROM task_delivery_links')).length, DELIVERY_IDS.length)
      assert.equal((await h.all('SELECT id FROM tasks WHERE id IN (?, ?)', DELIVERY_IDS)).length, DELIVERY_IDS.length)
    })
  })

  test(`${engine}: an existing delivery task is linked, and a later task change maps a new version without touching the old one`, async () => {
    await withDb(engine, async h => {
      await seed(h)
      await runTaskWorkflowUpgrade(engine, h.raw)

      await h.run('DELETE FROM task_workflow_mappings WHERE task_id = ?', ['t11-tested'])
      const relinked = await runTaskWorkflowUpgrade(engine, h.raw)
      assert.deepEqual(relinked.deliveryTasks, { created: 0, linked: 1 })
      assert.equal((await h.all('SELECT delivery_task_id FROM task_workflow_mappings WHERE task_id = ?', ['t11-tested']))[0].delivery_task_id, DELIVERY_ID)

      const later = '2026-10-02T10:00:00.000Z'
      await h.run('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?', ['in_progress', later, 't02-ready'])
      const next = await runTaskWorkflowUpgrade(engine, h.raw)
      assert.equal(next.newlyMapped, 1)
      const history = (await mappings(h)).filter(row => row.task_id === 't02-ready')
      assert.deepEqual(history.map(row => row.lifecycle_phase), ['ready', 'in_progress'])
      assert.equal((await h.all('SELECT id FROM tasks WHERE id = ?', [DELIVERY_ID])).length, 1)
    })
  })
}

// Recipient installations upgrade from the schemas the shipped releases actually created.
for (const baseline of [
  { version: '0.4.0', label: '0.4.0', fixture: 'sqlite-040.sql', releaseExecution: false },
  { version: '0.5.1', label: '0.5.0 and 0.5.1', fixture: 'sqlite-051.sql', releaseExecution: true }
]) {
  test(`sqlite: a populated ${baseline.label} database dry-runs without writes, then maps every task on its normal upgrade`, async () => {
    const dbPath = testFixturePath('upgrades', 'five-phase', baseline.version, `memory-${process.pid}-${Date.now()}.db`)
    const { mkdirSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(dbPath), { recursive: true })
    const raw = new Sqlite(dbPath)
    let dryRun: Awaited<ReturnType<typeof runTaskWorkflowUpgrade>> | undefined
    try {
      raw.exec(readFileSync(new URL(`./fixtures/upgrades/${baseline.fixture}`, import.meta.url), 'utf8'))
      assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE id = ?').get(MIGRATION_ID) as { n: number }).n, 0)
      const before = harness('sqlite', raw)
      await seed(before, { qaCandidate: false, releaseExecution: baseline.releaseExecution })
      // The documented preflight: a dry run on the un-upgraded database, before its normal upgrade.
      const schema = () => JSON.stringify(raw.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all())
      const migrationsApplied = () => JSON.stringify(raw.prepare('SELECT id FROM schema_migrations ORDER BY id').all())
      const schemaBefore = schema()
      const migrationsBefore = migrationsApplied()
      const rowsBefore = await snapshot(before)
      dryRun = await runTaskWorkflowUpgrade('sqlite', raw, { dryRun: true })
      assert.equal(dryRun.scanned, TASKS.length)
      assert.equal(schema(), schemaBefore, 'the dry run adds no table, column or index')
      assert.equal(migrationsApplied(), migrationsBefore, 'the dry run records no migration')
      assert.equal(await snapshot(before), rowsBefore, 'the dry run writes no row')
    } finally {
      raw.close()
    }
    const db = new MemoryDb(buildTestMemoryConfig({ dbPath, dbEngine: 'sqlite' }))
    await db.init()
    try {
      const h = harness('sqlite', db.getAdapter().requireSqlite())
      assert.equal((await getMigrationStatus('sqlite', h.raw)).filter(entry => entry.status === 'pending').length, 0)
      // No release recorded which commit a QA result executed, so t12's mismatch cannot be seen and
      // it is proven like t11; everything else maps exactly as on the current schema.
      const secondDelivery = deliveryTaskIdFor('t12-tested-mismatch', CANDIDATE)
      const expected = {
        ...EXPECTED,
        't12-tested-mismatch': { state: 'mapped', phase: 'done', ambiguity: null },
        [secondDelivery]: { state: 'mapped', phase: 'ready', ambiguity: null }
      }
      assert.deepEqual(byTask(await mappings(h)), expected)
      const [upgradeRun] = (await h.all('SELECT summary_json FROM task_workflow_upgrade_runs WHERE finished_at IS NOT NULL'))
        .map(run => JSON.parse(String(run.summary_json))).filter(summary => summary.newlyMapped > 0)
      assert.deepEqual(upgradeRun.states, dryRun!.states, 'the real upgrade lands exactly where the dry run said')
      assert.deepEqual(upgradeRun.exceptions, dryRun!.exceptions)
      assert.deepEqual(upgradeRun.deliveryTasks, dryRun!.deliveryTasks)
      const held = await h.all('SELECT id FROM tasks WHERE id IN (?, ?, ?) AND status = ? AND release_execution = ?', [...DELIVERY_IDS, secondDelivery, 'ready', 'hold'])
      assert.equal(held.length, 3)
      const rerun = await runTaskWorkflowUpgrade('sqlite', h.raw)
      assert.equal(rerun.newlyMapped, 0)
      assert.equal(rerun.alreadyMapped, TASKS.length + DELIVERY_IDS.length + 1)
    } finally {
      await db.close()
    }
  })
}

// The fixtures used by other suites treat every migrated row as a seed they must reset.
for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: a fresh install applies the upgrade without recording a run or any mapping`, async () => {
    await withDb(engine, async h => {
      assert.equal((await h.all('SELECT id FROM schema_migrations WHERE id = ?', [MIGRATION_ID])).length, 1)
      for (const table of ['task_workflow_upgrade_runs', 'task_workflow_mappings', 'task_delivery_links']) {
        assert.deepEqual(await h.all(`SELECT * FROM ${table}`), [], table)
      }
    })
  })
}

// No PostgreSQL baseline ships, so the old shape is rebuilt: no upgrade tables, no
// qa_results.candidate_commit and no tasks.release_id, as on 0.4.0.
test('postgres: a dry run on a database without the upgrade tables or later columns writes nothing', async () => {
  await withDb('postgres', async h => {
    await h.run('DROP TABLE task_workflow_mappings, task_delivery_links, task_workflow_upgrade_runs')
    await h.run('ALTER TABLE qa_results DROP COLUMN candidate_commit CASCADE')
    await h.run('ALTER TABLE tasks DROP COLUMN release_id CASCADE')
    await reopenMigration(h)
    await seed(h, { qaCandidate: false, releaseExecution: true })
    const schema = async () => JSON.stringify(await h.all(`SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = current_schema() ORDER BY 1, 2`)) + JSON.stringify(await h.all('SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() ORDER BY 1'))
    const migrationsApplied = async () => JSON.stringify(await h.all('SELECT id FROM schema_migrations ORDER BY id'))
    const schemaBefore = await schema()
    const migrationsBefore = await migrationsApplied()
    const rowsBefore = await snapshot(h)
    const report = await runTaskWorkflowUpgrade('postgres', h.raw, { dryRun: true })
    assert.equal(report.mode, 'dry_run')
    assert.equal(report.runId, null)
    assert.equal(report.scanned, TASKS.length)
    // Without a recorded QA commit t12's mismatch cannot be seen, so it gets a delivery task like t11.
    assert.deepEqual(report.deliveryTasks, { created: DELIVERY_IDS.length + 1, linked: 0 })
    assert.deepEqual(report.exceptions.map(entry => entry.taskId).sort(), SOURCE_EXCEPTIONS.filter(id => id !== 't12-tested-mismatch'))
    assert.equal(await schema(), schemaBefore, 'the dry run adds no table, column or index')
    assert.equal(await migrationsApplied(), migrationsBefore, 'the dry run records no migration')
    assert.equal(await snapshot(h), rowsBefore, 'the dry run writes no row')
  })
})

test('sqlite: the task-workflow-upgrade --dry-run CLI reads a 0.5.1 database without initializing it', async () => {
  const dataDir = testFixturePath('upgrades', 'five-phase', 'cli', `${process.pid}-${Date.now()}`)
  const { mkdirSync } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')
  mkdirSync(dataDir, { recursive: true })
  const dbPath = `${dataDir}/memory.db`
  const raw = new Sqlite(dbPath)
  const state = () => JSON.stringify(raw.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all())
    + JSON.stringify(raw.prepare('SELECT id FROM schema_migrations ORDER BY id').all())
  let before: { state: string; rows: string }
  try {
    raw.exec(readFileSync(new URL('./fixtures/upgrades/sqlite-051.sql', import.meta.url), 'utf8'))
    await seed(harness('sqlite', raw), { qaCandidate: false, releaseExecution: true })
    before = { state: state(), rows: await snapshot(harness('sqlite', raw)) }
  } finally {
    raw.close()
  }
  const output = execFileSync('node', ['dist/index.js', 'task-workflow-upgrade', '--dry-run'], {
    env: { ...process.env, NODE_ENV: 'test', CODORQ_DIR: dataDir, CODORQ_DB_ENGINE: 'sqlite' },
    encoding: 'utf8'
  })
  const report = JSON.parse(output.slice(output.indexOf('{')))
  assert.equal(report.mode, 'dry_run')
  assert.equal(report.scanned, TASKS.length)
  const after = new Sqlite(dbPath, { readonly: true })
  try {
    assert.equal(JSON.stringify(after.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all())
      + JSON.stringify(after.prepare('SELECT id FROM schema_migrations ORDER BY id').all()), before.state, 'the CLI dry run adds no schema and records no migration')
    assert.equal(await snapshot(harness('sqlite', after)), before.rows, 'the CLI dry run writes no row')
  } finally {
    after.close()
  }
})

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: a failure after the delivery task is written rolls back that task, its link and the mapping together`, async () => {
    await withDb(engine, async h => {
      await seed(h)
      // Abort the source mapping insert, which runs after the delivery task and link inserts.
      if (engine === 'sqlite') {
        await h.run(`CREATE TRIGGER fail_t11_mapping BEFORE INSERT ON task_workflow_mappings WHEN NEW.task_id = 't11-tested'
          BEGIN SELECT RAISE(ABORT, 'injected mapping failure'); END`)
      } else {
        await h.run(`CREATE FUNCTION fail_t11_mapping() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'injected mapping failure'; END $$`)
        await h.run(`CREATE TRIGGER fail_t11_mapping BEFORE INSERT ON task_workflow_mappings FOR EACH ROW
          WHEN (NEW.task_id = 't11-tested') EXECUTE FUNCTION fail_t11_mapping()`)
      }
      await assert.rejects(runTaskWorkflowUpgrade(engine, h.raw), /injected mapping failure/)
      assert.equal((await h.all('SELECT id FROM tasks WHERE id = ?', [DELIVERY_ID])).length, 0, 'the delivery task is rolled back')
      assert.equal((await h.all('SELECT delivery_task_id FROM task_delivery_links WHERE source_task_id = ?', ['t11-tested'])).length, 0)
      assert.equal((await h.all('SELECT task_id FROM task_workflow_mappings WHERE task_id IN (?, ?)', ['t11-tested', DELIVERY_ID])).length, 0)
      assert.ok((await mappings(h)).length > 0, 'tasks mapped before the failure stay committed')

      await h.run(engine === 'sqlite' ? 'DROP TRIGGER fail_t11_mapping' : 'DROP TRIGGER fail_t11_mapping ON task_workflow_mappings')
      const resumed = await runTaskWorkflowUpgrade(engine, h.raw)
      assert.deepEqual(byTask(await mappings(h)), EXPECTED)
      assert.deepEqual(resumed.deliveryTasks, { created: DELIVERY_IDS.length, linked: 0 }, 'the rolled-back delivery task is created again, once')
      assert.equal((await h.all('SELECT id FROM tasks WHERE id = ?', [DELIVERY_ID])).length, 1)
    })
  })
}

test('postgres: two concurrent upgraders converge on one mapping per task and one delivery task per candidate', async () => {
  await withDb('postgres', async h => {
    await seed(h)
    const [first, second] = await Promise.all([runTaskWorkflowUpgrade('postgres', h.raw), runTaskWorkflowUpgrade('postgres', h.raw)])
    assert.equal(first.deliveryTasks.created + second.deliveryTasks.created, DELIVERY_IDS.length)
    const rows = await mappings(h)
    assert.equal(rows.length, TASKS.length + DELIVERY_IDS.length)
    assert.deepEqual(byTask(rows), EXPECTED)
    assert.equal((await h.all('SELECT delivery_task_id FROM task_delivery_links')).length, DELIVERY_IDS.length)
    assert.deepEqual(first.exceptions, second.exceptions)
  })
})
