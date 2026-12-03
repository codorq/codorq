import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import type { MemoryDb } from '../src/db/index.js'
import type { TaskStatus } from '../src/tasks/status.js'
import { readStringValue } from '../src/core/metadata-utils.js'
import { isSchedulerWakeStatus } from '../src/core/task-visibility.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// The lead wake asks two questions of the task store on every cycle: does the lead own concrete
// wake work, and what is its fingerprint. Both used to materialize the whole workspace graph,
// which on a ~2,000-task workspace parsed gigabytes of task metadata and ran the runtime out of
// memory (task 47ba2db7). These tests pin that they now read a projection, and that the
// projection answers exactly what the graph answered.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
const WORKSPACE = 'projection'
const LIST_ID = `work::workspace-${WORKSPACE}`
const OTHER_LIST_ID = 'work::workspace-elsewhere'
const LEAD = 'lead-1'
const STATUSES: TaskStatus[] = [
  'draft', 'ready', 'in_progress', 'blocked', 'ready_for_review', 'review_in_progress',
  'changes_required', 'ready_for_qa', 'qa_in_progress', 'qa_failed', 'tested', 'done', 'cancelled'
]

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

function newService(db: MemoryDb) {
  return new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled
  })
}

type Store = {
  list(id: string): Promise<void>
  task(id: string, listId: string, status: TaskStatus, metadata: unknown): Promise<void>
  dependency(taskId: string, dependsOnTaskId: string): Promise<void>
}

function storeFor(db: MemoryDb): Store {
  const now = '2026-09-28T00:00:00.000Z'
  const run = async (sql: string, params: unknown[]) => {
    const adapter = db.getAdapter()
    if (adapter.engine === 'sqlite') {
      adapter.requireSqlite().prepare(sql).run(...params)
      return
    }
    let index = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
  }
  return {
    list: (id) => run(
      'INSERT INTO task_lists (id, title, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?)',
      [id, id, now, now, JSON.stringify({ namespace: 'work' })]
    ),
    task: (id, listId, status, metadata) => run(
      'INSERT INTO tasks (id, list_id, title, status, priority, complexity, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, 2, 1, ?, ?, ?)',
      [id, listId, id, status, now, now, typeof metadata === 'string' || metadata === null ? metadata : JSON.stringify(metadata)]
    ),
    dependency: (taskId, dependsOnTaskId) => run(
      'INSERT INTO task_dependencies (task_id, depends_on_task_id, dep_type, created_at) VALUES (?, ?, ?, ?)',
      [taskId, dependsOnTaskId, 'blocks', now]
    )
  }
}

// Every shape the graph path had an opinion about: each status, other and malformed assignees,
// namespaces spelled differently or foreign, and dependencies that do and do not block.
async function seedEdgeCases(store: Store) {
  await store.list(LIST_ID)
  await store.list(OTHER_LIST_ID)
  for (const status of STATUSES) {
    await store.task(`lead-${status}`, LIST_ID, status, { namespace: 'work', assignedAgentId: LEAD })
    await store.task(`other-${status}`, LIST_ID, status, { namespace: 'work', assignedAgentId: 'someone-else' })
  }
  await store.task('no-namespace', LIST_ID, 'ready', { assignedAgentId: LEAD })
  await store.task('spaced-namespace', LIST_ID, 'ready', { namespace: '  WORK ', assignedAgentId: LEAD })
  await store.task('blank-namespace', LIST_ID, 'ready', { namespace: '   ', assignedAgentId: LEAD })
  await store.task('numeric-namespace', LIST_ID, 'ready', { namespace: 7, assignedAgentId: LEAD })
  await store.task('foreign-namespace', LIST_ID, 'ready', { namespace: 'personal', assignedAgentId: LEAD })
  await store.task('numeric-assignee', LIST_ID, 'ready', { namespace: 'work', assignedAgentId: 1 })
  await store.task('unassigned', LIST_ID, 'ready', { namespace: 'work' })
  await store.task('array-metadata', LIST_ID, 'ready', [LEAD])
  await store.task('null-metadata', LIST_ID, 'ready', null)
  // metadata_json is unconstrained text; the graph reads a malformed row as having no metadata, so
  // it is unassigned, and a malformed open parent still blocks with the default namespace.
  await store.task('malformed-metadata', LIST_ID, 'ready', `{"namespace": "work", "assignedAgentId": "${LEAD}"`)
  await store.task('parent-malformed', LIST_ID, 'in_progress', '{not-json')
  await store.task('blocked-by-malformed', LIST_ID, 'ready_for_review', { namespace: 'work', assignedAgentId: LEAD })
  await store.dependency('blocked-by-malformed', 'parent-malformed')
  await store.task('other-list', OTHER_LIST_ID, 'ready', { namespace: 'work', assignedAgentId: LEAD })

  const parent = (id: string, listId: string, status: TaskStatus, namespace = 'work') =>
    store.task(id, listId, status, { namespace, assignedAgentId: 'someone-else' })
  await parent('parent-open', LIST_ID, 'in_progress')
  await parent('parent-done', LIST_ID, 'done')
  await parent('parent-cancelled', LIST_ID, 'cancelled')
  await parent('parent-other-list', OTHER_LIST_ID, 'in_progress')
  await parent('parent-foreign-namespace', LIST_ID, 'in_progress', 'personal')
  for (const [child, dependsOn] of [
    ['blocked-by-open', 'parent-open'],
    ['after-done', 'parent-done'],
    ['after-cancelled', 'parent-cancelled'],
    ['across-lists', 'parent-other-list'],
    ['across-namespaces', 'parent-foreign-namespace']
  ]) {
    await store.task(child, LIST_ID, 'ready_for_review', { namespace: 'work', assignedAgentId: LEAD })
    await store.dependency(child, dependsOn)
  }
}

// What the scheduler computed before the projection, reproduced from the full graph.
async function graphAnswer(service: MemoryService, agentId: string): Promise<string[]> {
  const graph = await service.getTaskGraphAsync(LIST_ID)
  return graph.tasks
    .filter((task) =>
      task.blockedBy.length === 0 &&
      readStringValue(task.metadata?.assignedAgentId) === agentId &&
      isSchedulerWakeStatus(task.status)
    )
    .map((task) => `${task.id}:${task.status}`)
    .sort()
}

async function assertMatchesGraph(service: MemoryService) {
  const internal = service as any
  const expected = await graphAnswer(service, LEAD)
  assert.deepEqual(expected, [
    'across-lists:ready_for_review',
    'across-namespaces:ready_for_review',
    'after-cancelled:ready_for_review',
    'after-done:ready_for_review',
    'blank-namespace:ready',
    'lead-changes_required:changes_required',
    'lead-qa_failed:qa_failed',
    'lead-ready:ready',
    'lead-ready_for_qa:ready_for_qa',
    'lead-ready_for_review:ready_for_review',
    'lead-tested:tested',
    'no-namespace:ready',
    'numeric-namespace:ready',
    'spaced-namespace:ready'
  ], 'the fixture exercises every branch of the graph predicate')

  const fingerprint = await internal.computeLeadWakeTasksFingerprint(WORKSPACE, LEAD, true, { stalled: true, reasons: [] })
  assert.deepEqual(JSON.parse(fingerprint), { kind: 'concrete', taskIds: expected })

  assert.equal(await internal.agentHasConcreteAutomatedWakeWorkAsync(WORKSPACE, LEAD), true)
  assert.equal(await internal.agentHasConcreteAutomatedWakeWorkAsync(WORKSPACE, LEAD, 'lead-ready'), true)
  assert.equal(await internal.agentHasConcreteAutomatedWakeWorkAsync(WORKSPACE, LEAD, 'blocked-by-open'), false)
  assert.equal(await internal.agentHasConcreteAutomatedWakeWorkAsync(WORKSPACE, LEAD, 'malformed-metadata'), false)
  assert.equal(await internal.agentHasConcreteAutomatedWakeWorkAsync(WORKSPACE, LEAD, 'blocked-by-malformed'), false)
  assert.equal(await internal.agentHasConcreteAutomatedWakeWorkAsync(WORKSPACE, LEAD, 'lead-in_progress'), false)
  assert.equal(await internal.agentHasConcreteAutomatedWakeWorkAsync(WORKSPACE, 'nobody'), false)
}

test('sqlite: the concrete-work projection answers exactly what the task graph answered', async () => {
  const db = await createTestMemoryDb()
  try {
    await seedEdgeCases(storeFor(db))
    await assertMatchesGraph(newService(db))
  } finally {
    await db.close()
  }
})

test('postgres: the concrete-work projection answers exactly what the task graph answered', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    await seedEdgeCases(storeFor(db))
    await assertMatchesGraph(newService(db))
  } finally {
    await db.close()
  }
})

// The production shape: ~2,000 tasks, each carrying tens of kilobytes of metadata history, and a
// lead owning a handful of them. The fingerprint and the concrete-work check must not parse that
// metadata in JavaScript; JSON.parse inside Array.map was the stack the runtime died in.
async function assertBoundedOnLargeWorkspace(db: MemoryDb) {
  const store = storeFor(db)
  await store.list(LIST_ID)
  const history = Array.from({ length: 200 }, (_, index) => ({ event: 'status_updated', note: `entry ${index} `.repeat(10) }))
  const leadTaskIds: string[] = []
  for (let index = 0; index < 2_100; index += 1) {
    const id = `task-${String(index).padStart(4, '0')}`
    const ownedByLead = index % 500 === 0
    if (ownedByLead) leadTaskIds.push(`${id}:ready`)
    await store.task(id, LIST_ID, ownedByLead ? 'ready' : STATUSES[index % STATUSES.length], {
      namespace: 'work', assignedAgentId: ownedByLead ? LEAD : `agent-${index % 7}`, history
    })
  }

  const service = newService(db)
  const internal = service as any
  internal.getTaskGraphAsync = async () => { throw new Error('lead wake must not materialize the task graph') }
  const originalParse = JSON.parse
  let parsedBytes = 0
  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    parsedBytes += typeof text === 'string' ? text.length : 0
    return originalParse(text, reviver)
  }) as typeof JSON.parse
  let fingerprint: string
  let hasWork: boolean
  try {
    fingerprint = await internal.computeLeadWakeTasksFingerprint(WORKSPACE, LEAD, true, { stalled: true, reasons: [] })
    hasWork = await internal.agentHasConcreteAutomatedWakeWorkAsync(WORKSPACE, LEAD)
  } finally {
    JSON.parse = originalParse
  }
  assert.deepEqual(originalParse(fingerprint), { kind: 'concrete', taskIds: leadTaskIds.sort() })
  assert.equal(hasWork, true)
  // The workspace holds ~60 MB of metadata; the two calls may parse only their own tiny result.
  assert.ok(parsedBytes < 64 * 1024, `parsed ${parsedBytes} bytes of JSON in JavaScript`)
}

test('sqlite: a 2,000-task workspace with heavy metadata is fingerprinted without parsing it', async () => {
  const db = await createTestMemoryDb()
  try {
    await assertBoundedOnLargeWorkspace(db)
  } finally {
    await db.close()
  }
})

test('postgres: a 2,000-task workspace with heavy metadata is fingerprinted without parsing it', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    await assertBoundedOnLargeWorkspace(db)
  } finally {
    await db.close()
  }
})
