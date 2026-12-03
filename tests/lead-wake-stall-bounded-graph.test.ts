import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { MemoryService, type AgentInstanceRecord, type TaskGraph } from '../src/core/service.js'
import type { MemoryDb } from '../src/db/index.js'
import type { TaskStatus } from '../src/tasks/status.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { detectLeadActionStall } from '../src/core/scheduler-wake.js'
import { detectWorkConservationStall } from '../src/core/work-conservation.js'
import { occupiedAgentIdsFromGraph } from '../src/core/task-visibility.js'
import { getAgentDispatchDiagnostics } from '../src/core/scheduler-assignment.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// When the lead owns no concrete work, the lead wake asks whether the workspace is stalled, and if
// it is, fingerprints the stalled tasks. Both answers came from the whole task graph, loaded twice
// per wake on every scheduler tick: every task's metadata, done history included, parsed in
// JavaScript (task 47ba2db7). They now read every open task and only the bounded part of the done
// and cancelled history the stall and dispatch rules can reach. These tests pin that the answers
// are unchanged and that the history is neither returned by the database nor parsed.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
const BASE_MS = Date.parse('2026-09-01T00:00:00.000Z')
const HISTORY_MARKER = 'terminal-history-entry'

async function postgresDb(t: TestContext): Promise<MemoryDb | null> {
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors: any[] = error instanceof Error && 'errors' in error && Array.isArray(error.errors) ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return null
    }
    throw error
  } finally {
    await probe.end()
  }
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

const tmuxRunner: TmuxRunner = (args) => {
  if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
  return { status: 0, stdout: '$ \n', stderr: '' }
}

function newService(db: MemoryDb) {
  return new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => {},
    tmuxRunner
  })
}

type Store = {
  list(id: string): Promise<void>
  task(id: string, listId: string, status: TaskStatus, metadata: unknown, updatedMs?: number): Promise<void>
  dependency(taskId: string, dependsOnTaskId: string): Promise<void>
}

function storeFor(db: MemoryDb): Store {
  const run = async (sql: string, params: unknown[]) => {
    const adapter = db.getAdapter()
    if (adapter.engine === 'sqlite') {
      adapter.requireSqlite().prepare(sql).run(...params)
      return
    }
    let index = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
  }
  const created = new Date(BASE_MS).toISOString()
  return {
    list: (id) => run(
      'INSERT INTO task_lists (id, title, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      [id, id, created, created, JSON.stringify({ namespace: 'work' })]
    ),
    task: (id, listId, status, metadata, updatedMs = BASE_MS) => run(
      'INSERT INTO tasks (id, list_id, title, status, priority, complexity, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, 2, 1, ?, ?, ?)',
      [id, listId, id, status, created, new Date(updatedMs).toISOString(),
        typeof metadata === 'string' || metadata === null ? metadata : JSON.stringify(metadata)]
    ),
    dependency: (taskId, dependsOnTaskId) => run(
      'INSERT INTO task_dependencies (task_id, depends_on_task_id, dep_type, created_at) VALUES (?, ?, ?, ?)',
      [taskId, dependsOnTaskId, 'blocks', created]
    )
  }
}

const openRun = (status: TaskStatus) => ({
  lastTransition: { at: new Date(BASE_MS).toISOString(), from: 'ready', to: status },
  inProgressSince: new Date(BASE_MS).toISOString()
})

// Every way a done or cancelled task can still change a stall answer, next to the ones that cannot.
async function seedParityFixture(store: Store, listId: string) {
  await store.list(listId)
  const work = (extra: Record<string, unknown>) => ({ namespace: 'work', ...extra })
  await store.task('ready-dev', listId, 'ready', work({ requiredRoles: ['dev'] }))
  await store.task('ready-assigned-dev', listId, 'ready', work({ requiredRoles: ['dev'], assignedAgentId: 'dev-1' }))
  await store.task('ready-lead-only', listId, 'ready', work({ requiredRoles: ['lead'] }))
  await store.task('review-open', listId, 'ready_for_review', work({}))
  await store.task('qa-open', listId, 'ready_for_qa', work({ routing: { qaAssignedAgentId: 'qa-1' } }))
  await store.task('rework', listId, 'changes_required', work({ routing: { implementationAssignedAgentId: 'dev-2' } }))
  await store.task('running', listId, 'in_progress', work({ assignedAgentId: 'dev-1', execution: openRun('in_progress') }))
  await store.task('malformed-open', listId, 'ready', '{not-json')
  await store.task('foreign-open', listId, 'ready', { namespace: 'personal', requiredRoles: ['dev'] })
  await store.task('parent-open', listId, 'in_progress', work({ assignedAgentId: 'dev-3', execution: openRun('in_progress') }))
  await store.task('parent-done', listId, 'done', work({}))
  await store.task('child-of-open', listId, 'ready', work({ requiredRoles: ['dev'] }))
  await store.task('child-of-done', listId, 'ready', work({ requiredRoles: ['dev'] }))
  await store.dependency('child-of-open', 'parent-open')
  await store.dependency('child-of-done', 'parent-done')
  // A cancelled task keeps the run it had: cancelling does not stamp execution.lastTransition.
  await store.task('cancelled-running', listId, 'cancelled', work({ assignedAgentId: 'dev-4', execution: openRun('in_progress') }))
  // More runs for the same agent: one is enough to decide, and a run whose start is blank to
  // readStringValue (a no-break space) must not be the one chosen even though it sorts first.
  await store.task('cancelled-running-2', listId, 'cancelled', work({ assignedAgentId: 'dev-4', execution: openRun('review_in_progress') }))
  await store.task('cancelled-a-blank-run', listId, 'cancelled', work({
    assignedAgentId: 'dev-4', execution: { lastTransition: { at: new Date(BASE_MS).toISOString(), from: 'ready', to: 'in_progress' }, inProgressSince: '\u00a0' }
  }))
  await store.task('cancelled-closed', listId, 'cancelled', work({ assignedAgentId: 'dev-5' }))
  // An agent that has left the roster cannot be dispatched, so its old run does not matter.
  await store.task('cancelled-ghost-running', listId, 'cancelled', work({ assignedAgentId: 'ghost-1', execution: openRun('in_progress') }))
  // Findings on history: the owner and required role of the task decide whether the lead must route them.
  await store.task('done-with-finding', listId, 'done', work({ assignedAgentId: 'qa-1', requiredRoles: ['qa'], handoff: 'long narrative '.repeat(50) }))
  await store.task('cancelled-with-finding', listId, 'cancelled', work({ routing: { implementationAssignedAgentId: 'dev-1' } }))
  // Old history, and the newest done task, which is the last genuine progress.
  for (let index = 0; index < 40; index += 1) {
    await store.task(`done-${index}`, listId, 'done', work({ assignedAgentId: `dev-${index % 3}` }), BASE_MS + index * 60_000)
  }
  await store.task('done-foreign-newest', listId, 'done', { namespace: 'personal' }, BASE_MS + 90 * 60_000)

  // Assignment recoveries, which keep an agent out of dispatch unless the recovery is older than an
  // hour or the agent has shown newer work evidence. Timed against the real clock the guard reads.
  const now = Date.now()
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString()
  const recovered = (agentId: string, recoveredAt: unknown) =>
    work({ assignmentRecoveredFrom: agentId, assignmentRecoveredAt: recoveredAt, assignedAgentId: 'someone-else' })
  await store.task('recovered-recent', listId, 'done', recovered('dev-6', iso(30 * 60_000)), now - 30 * 60_000)
  // Older than the newest done tasks too, so only the recovery rule can load them.
  await store.task('recovered-untimed', listId, 'done', work({ assignmentRecoveredFrom: 'dev-7' }), BASE_MS)
  await store.task('recovered-garbled', listId, 'cancelled', recovered('dev-10', 'yesterday'), BASE_MS)
  // Shaped like an ISO timestamp but not a date: Date.parse rejects it, so it counts whatever its age.
  await store.task('recovered-iso-shaped', listId, 'done', recovered('dev-11', '9999-99-99T99:99:99.999Z'), BASE_MS)
  await store.task('recovered-old', listId, 'done', recovered('dev-8', new Date(BASE_MS).toISOString()), BASE_MS)
  await store.task('recovered-then-worked', listId, 'done', recovered('dev-9', iso(40 * 60_000)), now - 40 * 60_000)
  await store.task('evidence-after-recovery', listId, 'done',
    work({ execution: { lastTransition: { at: iso(10 * 60_000), from: 'in_progress', to: 'done', actorAgentId: 'dev-9' } } }), now - 10 * 60_000)
  // Newer still, so only the recent-window rule, not the newest-done one, can load the evidence above.
  await store.task('done-newest', listId, 'done', work({}), now - 60_000)
}

const RECOVERY_AGENTS = ['dev-6', 'dev-7', 'dev-8', 'dev-9', 'dev-10', 'dev-11']

// The last dispatch diagnostic, the only one that reads tasks, for an agent that passes every other.
function recoveryVerdicts(tasks: TaskGraph['tasks']): Record<string, string | undefined> {
  const workspace = { id: 'stall-parity', status: 'active', metadata: {} } as any
  const out: Record<string, string | undefined> = {}
  for (const id of RECOVERY_AGENTS) {
    const candidate = {
      id, family: 'antigravity', roles: ['dev'], status: 'active', displayName: id,
      metadata: { nonTerminal: true }, lastHeartbeatAt: new Date().toISOString()
    } as unknown as AgentInstanceRecord
    out[id] = getAgentDispatchDiagnostics(candidate, undefined, workspace, [], [], [candidate], new Map(), 60_000, tasks).reason
  }
  return out
}

const agent = (id: string, roles: string[]) => ({ id, roles, family: 'claude', displayName: id }) as unknown as AgentInstanceRecord
const FLEETS: AgentInstanceRecord[][] = [
  [],
  [agent('dev-1', ['dev'])],
  [agent('dev-4', ['dev']), agent('rev-1', ['reviewer'])],
  [agent('qa-1', ['qa']), agent('dev-2', ['dev']), agent('dev-5', ['dev'])],
  [agent('lead-1', ['lead', 'dev']), agent('dev-3', ['dev', 'reviewer', 'qa'])]
]
const FINDINGS = [{ taskId: 'done-with-finding' }, { taskId: 'cancelled-with-finding' }, { taskId: 'review-open' }, { taskId: 'missing-task' }]

function stallAnswers(graph: TaskGraph, fleet: AgentInstanceRecord[]) {
  const occupiedAgentIds = occupiedAgentIdsFromGraph(graph)
  return {
    occupied: [...occupiedAgentIds].sort(),
    leadAction: detectLeadActionStall({ graph, dispatchableAgents: fleet, occupiedAgentIds, leadAgentId: 'lead-1', openActionableFindings: FINDINGS }),
    workConservation: detectWorkConservationStall({
      tasks: graph.tasks,
      dispatchableAgents: fleet,
      occupiedAgentIds,
      leadAgentId: 'lead-1',
      workspaceStatus: 'active',
      dispatchAttemptsByTaskId: new Map(),
      now: BASE_MS + 24 * 60 * 60_000,
      graceMs: 60_000
    })
  }
}

// Every agent the fleets and the recovery check name, as the workspace's active roster.
const ROSTER = ['lead-1', 'dev-1', 'dev-2', 'dev-3', 'dev-4', 'dev-5', 'rev-1', 'qa-1', ...RECOVERY_AGENTS]

async function seedRoster(db: MemoryDb, workspaceId: string) {
  const now = new Date().toISOString()
  for (const id of ROSTER) {
    const sql = 'INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, registered_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    const params = [id, workspaceId, 'claude', id, JSON.stringify(['dev']), now, now]
    const adapter = db.getAdapter()
    if (adapter.engine === 'sqlite') adapter.requireSqlite().prepare(sql).run(...params)
    else {
      let index = 0
      await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
    }
  }
}

async function assertSameStallAnswers(db: MemoryDb) {
  const workspaceId = 'stall-parity'
  const listId = `work::workspace-${workspaceId}`
  const service = newService(db)
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  await seedParityFixture(storeFor(db), listId)
  await seedRoster(db, workspaceId)
  const full = await service.getTaskGraphAsync(listId)
  const scoped: TaskGraph = await (service as any).getLeadWakeTaskGraphAsync(workspaceId, FINDINGS.map((finding) => finding.taskId))

  const scopedIds = new Set(scoped.tasks.map((task) => task.id))
  for (const id of ['done-0', 'done-39', 'parent-done', 'cancelled-ghost-running', 'recovered-old']) {
    assert.ok(!scopedIds.has(id), `${id} is history the rules cannot reach`)
  }
  for (const id of ['recovered-untimed', 'recovered-garbled', 'recovered-iso-shaped', 'recovered-recent']) {
    assert.ok(scopedIds.has(id), `${id} is loaded`)
  }
  assert.deepEqual(['cancelled-a-blank-run', 'cancelled-running', 'cancelled-running-2'].filter((id) => scopedIds.has(id)).length, 1,
    'one open run per roster agent')
  const history = scoped.tasks.find((task) => task.id === 'done-with-finding')
  assert.equal(history?.description, undefined, 'history descriptions are not read')
  assert.deepEqual(
    [history?.metadata?.namespace, history?.metadata?.assignedAgentId, history?.metadata?.requiredRoles, history?.metadata?.handoff],
    ['work', 'qa-1', ['qa'], undefined],
    'history metadata carries the fields the rules read and nothing else'
  )
  assert.ok(stallAnswers(full, FLEETS[0]).workConservation.lastGenuineProgressAt, 'the fixture has a last genuine progress')
  assert.deepEqual(recoveryVerdicts([]), Object.fromEntries(RECOVERY_AGENTS.map((id) => [id, undefined])), 'the agents reach the task check')
  assert.deepEqual(recoveryVerdicts(full.tasks), {
    'dev-6': 'no_work_evidence_after_assignment',
    'dev-7': 'no_work_evidence_after_assignment',
    'dev-8': undefined,
    'dev-9': undefined,
    'dev-10': 'no_work_evidence_after_assignment',
    'dev-11': 'no_work_evidence_after_assignment'
  }, 'the fixture exercises every branch of the recovery check')
  assert.deepEqual(recoveryVerdicts(scoped.tasks), recoveryVerdicts(full.tasks), 'dispatch diagnostics are unchanged')

  for (const fleet of FLEETS) {
    assert.deepEqual(stallAnswers(scoped, fleet), stallAnswers(full, fleet), `fleet ${fleet.map((entry) => entry.id).join(',') || 'empty'}`)
  }

  // All history older than the recovery window: the last genuine progress still comes through, and
  // a newer done task in another namespace does not stand in for it.
  const oldListId = 'work::workspace-stall-parity-old'
  const store = storeFor(db)
  await service.upsertWorkspaceAsync({ id: 'stall-parity-old', title: 'stall-parity-old', paths: ['/tmp/stall-parity-old'] })
  await store.list(oldListId)
  await store.task('old-open', oldListId, 'ready', { namespace: 'work', requiredRoles: ['dev'] })
  for (let index = 0; index < 5; index += 1) {
    await store.task(`old-done-${index}`, oldListId, 'done', { namespace: 'work', execution: {
      firstWorkEvidenceAt: new Date(BASE_MS).toISOString(),
      lastTransition: { at: new Date(BASE_MS).toISOString(), from: 'ready', to: 'in_progress' }
    } }, BASE_MS + index * 60_000)
  }
  await store.task('old-done-foreign', oldListId, 'done', { namespace: 'personal' }, BASE_MS + 10 * 60_000)
  const oldFull = await service.getTaskGraphAsync(oldListId)
  const oldScoped: TaskGraph = await (service as any).getLeadWakeTaskGraphAsync('stall-parity-old', [])
  assert.equal(stallAnswers(oldFull, FLEETS[0]).workConservation.lastGenuineProgressAt, new Date(BASE_MS + 4 * 60_000).toISOString())
  assert.deepEqual(stallAnswers(oldScoped, FLEETS[0]), stallAnswers(oldFull, FLEETS[0]), 'old history keeps its last genuine progress')
  assert.deepEqual(oldScoped.tasks.map((task) => task.id).sort(), ['old-done-4', 'old-open'], 'only the newest done task of the history is loaded')
}

test('sqlite: the lead-wake stall graph gives the stall answers the full graph gave', async () => {
  const db = await createTestMemoryDb()
  try {
    await assertSameStallAnswers(db)
  } finally {
    await db.close()
  }
})

test('postgres: the lead-wake stall graph gives the stall answers the full graph gave', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    await assertSameStallAnswers(db)
  } finally {
    await db.close()
  }
})

// The production shape: two thousand done and cancelled tasks carrying kilobytes of history each,
// a few dozen open tasks, and a lead with nothing of its own. One workspace is stalled (open dev
// work and no dev), the other is not (nothing open), so both branches of the wake run. The history
// belongs to an agent still on the roster: every task records an assignment recovery from it, long
// past the recovery window, and every cancelled task keeps the run it was cancelled in, as a real
// in_progress -> cancelled transition leaves.
const ROSTER_DEV = 'roster-dev-1'

async function seedLargeWorkspace(db: MemoryDb, store: Store, workspaceId: string, listId: string, openTasks: boolean) {
  await store.list(listId)
  const registered = new Date().toISOString()
  const agentSql = 'INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, registered_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  const agentParams = [`${ROSTER_DEV}-${workspaceId}`, workspaceId, 'claude', ROSTER_DEV, JSON.stringify(['dev']), registered, registered]
  const adapter = db.getAdapter()
  if (adapter.engine === 'sqlite') adapter.requireSqlite().prepare(agentSql).run(...agentParams)
  else {
    let index = 0
    await adapter.requirePostgres().query(agentSql.replace(/\?/g, () => `$${++index}`), agentParams)
  }
  const rosterDev = agentParams[0]
  const history = Array.from({ length: 60 }, (_, index) => ({ event: HISTORY_MARKER, note: `entry ${index} `.repeat(12) }))
  for (let index = 0; index < 2_000; index += 1) {
    const cancelled = index % 4 === 0
    await store.task(`${listId}-history-${index}`, listId, cancelled ? 'cancelled' : 'done', {
      namespace: 'work', assignedAgentId: cancelled ? rosterDev : `agent-${index % 7}`, requiredRoles: ['dev'], history,
      assignmentRecoveredFrom: rosterDev, assignmentRecoveredAt: new Date(BASE_MS + index * 1_000).toISOString(),
      ...(cancelled ? { execution: openRun('in_progress') } : {})
    }, BASE_MS + index * 1_000)
  }
  if (!openTasks) return
  for (let index = 0; index < 40; index += 1) {
    await store.task(`${listId}-open-${index}`, listId, index % 4 === 0 ? 'ready_for_review' : 'ready', { namespace: 'work', requiredRoles: ['dev'] })
  }
}

// Counts the done and cancelled task rows the database hands to JavaScript, whichever reader asks.
function countTerminalTaskRows(adapter: ReturnType<MemoryDb['getAdapter']>): () => number {
  let rows = 0
  const tally = (sql: unknown, result: unknown[]) => {
    if (typeof sql !== 'string' || !/FROM tasks\b/.test(sql)) return
    rows += result.filter((row: any) => row?.status === 'done' || row?.status === 'cancelled').length
  }
  if (adapter.engine === 'sqlite') {
    const sqlite = adapter.requireSqlite()
    const prepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = ((sql: string) => {
      const statement = prepare(sql)
      const all = statement.all.bind(statement)
      statement.all = ((...args: unknown[]) => {
        const result = all(...args) as unknown[]
        tally(sql, result)
        return result
      }) as typeof statement.all
      return statement
    }) as typeof sqlite.prepare
  } else {
    const pool = adapter.requirePostgres()
    const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<{ rows: unknown[] }>
    ;(pool as any).query = async (...args: unknown[]) => {
      const result = await query(...args)
      tally(args[0], result.rows)
      return result
    }
  }
  return () => rows
}

async function wakeLeadRepeatedly(db: MemoryDb, workspaceId: string, openTasks: boolean) {
  const listId = `work::workspace-${workspaceId}`
  const service = newService(db)
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  await seedLargeWorkspace(db, storeFor(db), workspaceId, listId, openTasks)
  const sessionId = `sess-${workspaceId}`
  const lead = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['lead'], sessionId })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId })
  await service.setWorkspaceLeadAsync({ workspaceId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId, agentId: lead.id, sessionId, tmuxSessionName: `tns-${workspaceId}`, tmuxWindowIndex: 0, tmuxPaneIndex: 1 })

  const terminalRows = countTerminalTaskRows(db.getAdapter())
  const internal = service as any
  // The wake swallows errors per workspace, so the trap counts as well as throws.
  let graphLoads = 0
  internal.getTaskGraphAsync = async () => {
    graphLoads += 1
    throw new Error('the lead wake must not load the whole task graph')
  }
  const originalParse = JSON.parse
  let historyParses = 0
  let historyBytes = 0
  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (typeof text === 'string' && text.includes(HISTORY_MARKER)) {
      historyParses += 1
      historyBytes += text.length
    }
    return originalParse(text, reviver)
  }) as typeof JSON.parse
  const decisions: string[] = []
  const ticks = 3
  try {
    for (let tick = 0; tick < ticks; tick += 1) {
      internal.lastLeadWakeTimes.set(`${workspaceId}::${lead.id}`, 0)
      await internal.flushLeadWakeAsync(workspaceId, ['Scheduler idle tick'])
      decisions.push(internal.leadWakeLastDecision.get(`${workspaceId}::${lead.id}`)?.outcome)
    }
  } finally {
    JSON.parse = originalParse
  }
  return { decisions, historyParses, historyBytes, graphLoads, terminalRows: terminalRows(), ticks }
}

async function assertBoundedWakeCycles(db: MemoryDb) {
  const stalled = await wakeLeadRepeatedly(db, 'stall-large-stalled', true)
  assert.equal(stalled.graphLoads, 0, 'the stalled wake loaded the whole task graph')
  assert.ok(stalled.decisions.every((outcome) => outcome && outcome !== 'suppressed_no_actionable_work'),
    `the stalled workspace reaches the stall fingerprint: ${stalled.decisions.join(', ')}`)
  const quiet = await wakeLeadRepeatedly(db, 'stall-large-quiet', false)
  assert.equal(quiet.graphLoads, 0, 'the quiet wake loaded the whole task graph')
  assert.deepEqual(quiet.decisions, Array(quiet.ticks).fill('suppressed_no_actionable_work'), 'the quiet workspace is not stalled')

  // The history alone is ~15 MB, and none of it may reach JavaScript. Of its 2,000 rows the database
  // returns per graph read only the newest done task and one open run of the roster agent, and a
  // wake reads the graph at most three times: the stall check, the fingerprint, and on the third
  // unchanged cycle the escalation.
  for (const run of [stalled, quiet]) {
    assert.equal(run.historyParses, 0, `parsed ${run.historyParses} history rows (${run.historyBytes} bytes) over ${run.ticks} wakes`)
    assert.ok(run.terminalRows <= run.ticks * 3 * 2, `the database returned ${run.terminalRows} done or cancelled rows over ${run.ticks} wakes`)
  }
}

test('sqlite: repeated lead wakes with no concrete work do not parse the task history', async () => {
  const db = await createTestMemoryDb()
  try {
    await assertBoundedWakeCycles(db)
  } finally {
    await db.close()
  }
})

test('postgres: repeated lead wakes with no concrete work do not parse the task history', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    await assertBoundedWakeCycles(db)
  } finally {
    await db.close()
  }
})
