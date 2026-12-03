// Shared setup for the delivery-completion contract tests. The cases are split across files so each
// file stays inside the per-file test budget; every file process gets its own fixture instance.
import { type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import pg from 'pg'
import { MemoryService } from '../../src/core/service.js'
import { buildTestMemoryConfig, createSequentialPostgresTestFixture, createTestMemoryDb } from './memory-db.js'
import { createDeliveryRepo, deliveryEvidence, deliveryReceiptMetadata, LANE_CLAIM } from './delivery-receipt-fixture.js'

// Task f83b1e7b: QA PASS on Git-delivered work moves a task to tested, the implementation lane owns
// its integration, and only the lead closes tested work as done with a verified delivery receipt.
// done straight from QA is reserved for an explicit non-Git completion policy. Runs on SQLite and
// on the isolated PostgreSQL test database.

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
export const tick = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms))
const withPostgresFixture = createSequentialPostgresTestFixture()

async function postgresAvailable(t: TestContext) {
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry: any) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return false
    }
    throw error
  } finally {
    await probe.end()
  }
  return true
}

async function openDb(engine: 'sqlite' | 'postgres') {
  if (engine === 'sqlite') return createTestMemoryDb()
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

async function setup(t: TestContext, engine: 'sqlite' | 'postgres', sharedDb?: Awaited<ReturnType<typeof createTestMemoryDb>>) {
  const db = sharedDb ?? await openDb(engine)
  if (!db) return null
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  const ws = `ws-delivery-${randomUUID().slice(0, 8)}`
  const listId = `work::workspace-${ws}`
  const delivery = createDeliveryRepo()
  try {
  await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: [delivery.repo] })
  const register = async (roles: string[]) => {
    const sessionId = `sess-${roles.join('-')}-${randomUUID().slice(0, 8)}`
    const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles, sessionId })
    await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId })
    return agent
  }
  const lead = await register(['lead', 'dev'])
  const dev = await register(['dev'])
  const integrator = await register(['dev'])
  const reviewer = await register(['reviewer'])
  const qa = await register(['qa'])

  // Drives a task through implementation and review into qa_in_progress, by default with a QA PASS.
  // The lead creates it, since completionPolicy and integrationOwnerAgentId are lead decisions.
  const taskInQa = async (metadata: Record<string, unknown>, implementer: { id: string } = dev, title = 'Delivery task', qaOutcome: 'pass' | 'fail' | null = 'pass') => {
    const task = await service.createTaskAsync({
      listId, title, status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: ws, assignedAgentId: implementer.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...metadata }
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    if (!qaOutcome) return { id: task.id, qaResultId: '' }
    const candidateCommit = (metadata.evidence as { commit?: string } | undefined)?.commit
    const qaResult = await service.addQaResultAsync({ workspaceId: ws, taskId: task.id, agentId: qa.id, outcome: qaOutcome, executedChecks: ['regression'], ...(candidateCommit ? { candidateCommit } : {}) })
    return { id: task.id, qaResultId: qaResult.id }
  }
  const gitTaskInQa = (implementer?: { id: string }, title?: string, metadata: Record<string, unknown> = {}) =>
    taskInQa({ completionPolicy: 'git', ...deliveryEvidence(delivery), ...metadata }, implementer, title)
  // QA PASS into tested, then the implementer claims the serial integration lane.
  const testedWithLane = async (implementer: { id: string } = dev, title?: string) => {
    const task = await gitTaskInQa(implementer, title)
    await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
    await service.updateTaskAsync({ id: task.id, actorAgentId: implementer.id, metadata: LANE_CLAIM })
    return task
  }
  const receipt = (qaResultId: string, overrides?: { targetCommit?: string }) => deliveryReceiptMetadata(delivery, qaResultId, lead.id, overrides)

  const completionRecords = async (taskId: string): Promise<number> => {
    const adapter = db.getAdapter()
    if (adapter.engine === 'sqlite') {
      const row = adapter.requireSqlite().prepare('SELECT COUNT(*) AS count FROM lead_completion_attention WHERE task_id = ?').get(taskId) as { count: number }
      return Number(row.count)
    }
    const result = await adapter.requirePostgres().query('SELECT COUNT(*) AS count FROM lead_completion_attention WHERE task_id = $1', [taskId])
    return Number(result.rows[0].count)
  }
  const close = async () => {
    try {
      await service.close()
    } finally {
      try {
        delivery.cleanup()
      } finally {
        if (!sharedDb) await db.close()
      }
    }
  }
  return { db, service, ws, listId, lead, dev, integrator, reviewer, qa, delivery, register, taskInQa, gitTaskInQa, testedWithLane, receipt, completionRecords, close }
  } catch (error) {
    try {
      await service.close()
    } finally {
      try {
        delivery.cleanup()
      } finally {
        if (!sharedDb) await db.close()
      }
    }
    throw error
  }
}

export type Ctx = NonNullable<Awaited<ReturnType<typeof setup>>>

export async function taskInReview(ctx: Ctx, metadata: Record<string, unknown>, sync: boolean) {
  const update = async (input: Parameters<MemoryService['updateTask']>[0]) => sync
    ? ctx.service.updateTask(input)
    : ctx.service.updateTaskAsync(input)
  const input = {
    listId: ctx.listId, title: 'Evidence identity regression', status: 'ready', actorAgentId: ctx.lead.id,
    metadata: { workspaceId: ctx.ws, assignedAgentId: ctx.dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...metadata }
  }
  const task = sync ? ctx.service.createTask(input) : await ctx.service.createTaskAsync(input)
  await update({ id: task.id, status: 'in_progress', actorAgentId: ctx.dev.id })
  await update({ id: task.id, status: 'ready_for_review', actorAgentId: ctx.dev.id })
  await update({ id: task.id, status: 'review_in_progress', actorAgentId: ctx.reviewer.id })
  return { id: task.id, update }
}

export async function withSetup(t: TestContext, engine: 'sqlite' | 'postgres', fn: (ctx: Ctx) => Promise<void>) {
  const run = async (db?: Awaited<ReturnType<typeof createTestMemoryDb>>) => {
    const setupStarted = performance.now()
    const ctx = await setup(t, engine, db)
    if (!ctx) return
    const setupMs = performance.now() - setupStarted
    const bodyStarted = performance.now()
    let bodyMs = 0
    try {
      await fn(ctx)
    } finally {
      bodyMs = performance.now() - bodyStarted
      const cleanupStarted = performance.now()
      await ctx.close()
      if (process.env.CODORQ_TEST_FIXTURE_TIMINGS === '1') {
        process.stderr.write(JSON.stringify({ fixture: 'delivery-completion-contract', engine, name: t.name, setupMs, bodyMs, cleanupMs: performance.now() - cleanupStarted }) + '\n')
      }
    }
  }
  if (engine === 'postgres') {
    if (!await postgresAvailable(t)) return
    await withPostgresFixture((db) => run(db))
    return
  }
  await run()
}
