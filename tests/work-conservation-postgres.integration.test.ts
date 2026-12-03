import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

// The watchdog reads its dispatch evidence and escalation markers from the messages table through
// an engine-aware query, because the synchronous channel-history helper cannot query Postgres and
// falls back to a file mirror these rows are never written to (task 86113e38). These tests prove
// the Postgres path end to end: if the reader missed the rows, a dispatched task would read as
// never dispatched and stay inside a fresh grace window forever.

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
const WS = 'wc-pg-ws'
const LIST = `work::workspace-${WS}`

async function postgresDb(t: TestContext) {
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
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

async function setup(t: TestContext) {
  const db = await postgresDb(t)
  if (!db) return null
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true, workConservationGraceMs: 1 })
  await service.upsertWorkspaceAsync({ id: WS, title: 'Work conservation PG', paths: ['/tmp/wc-pg'] })
  return { db, service }
}

function createReady(service: MemoryService, title: string) {
  return service.createTaskAsync({
    listId: LIST,
    title,
    status: 'ready',
    metadata: { workspaceId: WS, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
}

test('postgres: ready work with no live worker is a no_eligible_actor stall', async (t) => {
  const ctx = await setup(t)
  if (!ctx) return
  const { db, service } = ctx
  try {
    const task = await createReady(service, 'Nobody can pull this')
    const report = await service.workspaceIdleReport(WS)
    assert.equal(report.workConservation?.stalled, true)
    assert.deepEqual(report.workConservation?.taskIds, [task.id])
    assert.equal(report.workConservation?.stalledTasks[0]?.cause, 'no_eligible_actor')
  } finally {
    await db.close()
  }
})

test('postgres: a scheduler dispatch row written by the runtime matures into dispatch_not_converted', async (t) => {
  const ctx = await setup(t)
  if (!ctx) return
  const { db, service } = ctx
  try {
    const dev = await service.registerAgentInstance({
      workspaceId: WS,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'wc-pg-dev',
      metadata: { nonTerminal: true }
    })
    const task = await createReady(service, 'Dispatched but never claimed')

    const beforeDispatch = await service.workspaceIdleReport(WS)
    assert.equal(beforeDispatch.workConservation?.stalled, false, 'an idle eligible dev that was never dispatched to gets a window')
    assert.deepEqual(beforeDispatch.workConservation?.pendingDispatchTaskIds, [task.id])

    await (service as any).recordSchedulerWakeAsync({
      workspaceId: WS,
      kind: 'sent',
      title: task.title,
      agent: dev,
      reason: 'work conservation postgres probe',
      taskId: task.id
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const report = await service.workspaceIdleReport(WS)
    assert.equal(report.workConservation?.stalled, true, 'the durable row was read back from Postgres and its window elapsed')
    assert.equal(report.workConservation?.stalledTasks[0]?.cause, 'dispatch_not_converted')
    assert.equal(report.workConservation?.stalledTasks[0]?.lastDispatch?.outcome, 'sent')
  } finally {
    await db.close()
  }
})
