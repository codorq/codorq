import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }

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

async function correctionAwaitingReview(db: Awaited<ReturnType<typeof createTestMemoryDb>>, lead: boolean) {
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  const workspaceId = `review-sod-async-${lead ? 'lead' : 'plain'}`
  const leadRole = lead ? ['lead'] : []
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  const implementer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['frontend_dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer', ...leadRole] })
  const qa = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['qa', 'reviewer', ...leadRole] })
  const freshReviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
  const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Corrected QA failure', status: 'ready', actorAgent: 'human', metadata: {
    workspaceId, requiredRoles: ['frontend_dev'], assignedAgentId: implementer.id, acceptanceCriteria: ['AC'], testPlan: ['TP']
  } })
  const move = (status: string, actor: { id: string }) => service.updateTaskAsync({ id: task.id, status, actorAgentId: actor.id })
  for (const [status, actor] of [
    ['in_progress', implementer], ['ready_for_review', implementer], ['review_in_progress', reviewer], ['ready_for_qa', reviewer],
    ['qa_in_progress', qa], ['qa_failed', qa], ['in_progress', implementer], ['ready_for_review', implementer]
  ] as const) await move(status, actor)
  return { reviewer, qa, freshReviewer, move }
}

async function assertCorrectionReviewExclusions(db: Awaited<ReturnType<typeof createTestMemoryDb>>, lead: boolean) {
  const { reviewer, qa, freshReviewer, move } = await correctionAwaitingReview(db, lead)
  await assert.rejects(move('review_in_progress', qa), /ran QA on task/)
  await assert.rejects(move('review_in_progress', reviewer), /failed QA/)
  await move('review_in_progress', freshReviewer)
  await assert.rejects(move('ready_for_qa', qa), /ran QA on task/)
  await assert.rejects(move('ready_for_qa', reviewer), /failed QA/)
  assert.equal((await move('ready_for_qa', freshReviewer)).status, 'ready_for_qa')
}

for (const lead of [false, true]) {
  const label = lead ? ' (lead role)' : ''
  test(`async guard: excluded agents cannot claim or approve a correction review${label}`, async () => {
    const db = await createTestMemoryDb()
    try { await assertCorrectionReviewExclusions(db, lead) } finally { await db.close() }
  })

  test(`postgres: excluded agents cannot claim or approve a correction review${label}`, async (t) => {
    const db = await postgresDb(t)
    if (!db) return
    try { await assertCorrectionReviewExclusions(db, lead) } finally { await db.close() }
  })
}
