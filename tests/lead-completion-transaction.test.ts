process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

// Task 05ac7ef0, finding dac0c330: the lead completion record must commit with the QA PASS transition
// (into tested for Git-delivered work since task f83b1e7b).
// A lead that reads or acknowledges in the window after the task write and before any post-commit
// work (mirrors, wakes) must already see the completion, and a failed record must roll the
// transition back. Runs on SQLite and on the isolated PostgreSQL test database.

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false,
  url: process.env.CODORQ_LEAD_ATTENTION_TEST_PG_URL }

async function openDb(t: TestContext, engine: 'sqlite' | 'postgres') {
  if (engine === 'sqlite') return createTestMemoryDb()
  const probe = new pg.Pool({ ...postgres, connectionString: postgres.url, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry: any) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return null
    }
    throw error
  } finally {
    await probe.end()
  }
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

async function setup(t: TestContext, engine: 'sqlite' | 'postgres') {
  const db = await openDb(t, engine)
  if (!db) return null
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true, tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }) })
  const ws = `ws-lead-txn-${randomUUID().slice(0, 8)}`
  const listId = `work::workspace-${ws}`
  await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: [`/tmp/${ws}`] })
  const register = async (roles: string[]) => {
    const sessionId = `sess-${roles[0]}-${randomUUID().slice(0, 8)}`
    const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles, sessionId })
    await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId })
    return agent
  }
  const lead = await register(['lead'])
  await service.setWorkspaceLeadAsync({ workspaceId: ws, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  const dev = await register(['dev'])
  const reviewer = await register(['reviewer'])
  const qa = await register(['qa'])
  const task = await service.createTaskAsync({
    listId, title: 'Transactional completion task', status: 'ready', actorAgentId: dev.id,
    metadata: { workspaceId: ws, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { branch: 'feat/txn', commit: 'a'.repeat(40) } }
  })
  await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
  await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
  await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
  await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
  await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
  await service.addQaResultAsync({ workspaceId: ws, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['regression'], candidateCommit: 'a'.repeat(40) })
  const completionsFor = async (options: { cursor?: string; acknowledgeCursor?: string; acknowledgeLeadCompletionEventIds?: number[] } = {}) => {
    const response = await service.withMcpSession('completion-recipient', undefined, lead.sessionId!)
      .workspaceMyWork(ws, lead.id, 10, { ...options, callerVerified: true })
    assert.equal(response.ok, true, JSON.stringify(response))
    const items = response.ok ? response.channelAttention.filter((item) => item.eventTaskId === task.id && item.eventStatus === 'tested') : []
    return { count: items.length, nextCursor: response.ok ? response.nextCursor : undefined, eventId: items[0]?.completionEventId }
  }
  return { db, service, ws, lead, qa, task, completionsFor }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: a lead reading and acknowledging right after the tested commit already sees the completion`, async (t) => {
    const ctx = await setup(t, engine)
    if (!ctx) return
    const { db, service, qa, task, completionsFor } = ctx
    try {
      const before = await completionsFor({ cursor: 'full' })
      assert.equal(before.count, 0)
      assert.ok(before.nextCursor)

      // The first post-commit step of either engine's transition path is the file mirror. The lead
      // reads and acknowledges its pre-transition cursor there, before any wake or other derived work.
      const inGap: Array<{ count: number; nextCursor?: string }> = []
      const originalSync = (service as any).writeTaskFileMirrorsForTask.bind(service)
      const originalAsync = (service as any).writeTaskFileMirrorsForTaskAsync.bind(service)
      const probe = async (mirrored: { id: string; status: string }) => {
        if (mirrored.id === task.id && mirrored.status === 'tested' && inGap.length === 0) {
          inGap.push(await completionsFor({ acknowledgeCursor: before.nextCursor, cursor: 'full' }))
        }
      }
      ;(service as any).writeTaskFileMirrorsForTaskAsync = async (mirrored: any) => { await probe(mirrored); return originalAsync(mirrored) }
      ;(service as any).writeTaskFileMirrorsForTask = (mirrored: any) => { void probe(mirrored); return originalSync(mirrored) }

      await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(inGap.length, 1, 'the lead read ran between the task write and post-commit work')
      assert.equal(inGap[0].count, 1, 'the completion is already visible to a lead reading in that window')

      const afterStaleAck = await completionsFor({ cursor: 'full' })
      assert.equal(afterStaleAck.count, 1, 'acknowledging a pre-transition cursor did not consume the completion')
      assert.ok(afterStaleAck.eventId)

      // An observed cursor alone is not recipient authority. These reads must not consume it.
      for (const observer of [service, service.withMcpSession('foreign', undefined, qa.sessionId!)]) {
        await observer.workspaceMyWork(ctx.ws, ctx.lead.id, 10, {
          acknowledgeCursor: afterStaleAck.nextCursor, acknowledgeLeadCompletionEventIds: [afterStaleAck.eventId],
          cursor: 'full', callerVerified: true
        })
        assert.equal((await completionsFor({ cursor: 'full' })).count, 1, 'unbound/foreign readers do not consume a completion')
      }
      await completionsFor({ acknowledgeCursor: afterStaleAck.nextCursor, cursor: 'full' })
      assert.equal((await completionsFor({ cursor: 'full' })).count, 1, 'even a current task/inbox ACK leaves the completion pending')
      await completionsFor({ acknowledgeLeadCompletionEventIds: [afterStaleAck.eventId], cursor: 'full' })
      assert.equal((await completionsFor({ cursor: 'full' })).count, 0, 'the current lead acknowledged that exact completion')
    } finally {
      await db.close()
    }
  })

  test(`${engine}: a verified recipient with missing current pane presence cannot consume a completion cursor`, async (t) => {
    const ctx = await setup(t, engine)
    if (!ctx) return
    const { db, service, ws, lead, qa, task, completionsFor } = ctx
    try {
      await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
      const seen = await completionsFor({ cursor: 'full' })
      assert.equal(seen.count, 1)
      assert.ok(seen.eventId)
      await service.createTerminalBinding({ workspaceId: ws, agentId: lead.id,
        sessionId: lead.sessionId!, tmuxSessionName: 'tns-completion-no-presence',
        tmuxWindowIndex: 0, tmuxPaneIndex: 99 })
      const count = async () => {
        const adapter = db.getAdapter()
        const sql = 'SELECT COUNT(*) AS n FROM workspace_event_acknowledgements WHERE workspace_id = '
        return adapter.engine === 'sqlite'
          ? (adapter.requireSqlite().prepare(sql + '?').get(ws) as { n: number }).n
          : Number((await adapter.requirePostgres().query(sql + '$1', [ws])).rows[0].n)
      }
      const before = await count()
      const result = await service.withMcpSession('stale-pane-recipient', undefined, lead.sessionId!)
        .workspaceMyWork(ws, lead.id, 10, { callerVerified: true, cursor: 'full', acknowledgeCursor: seen.nextCursor,
          acknowledgeLeadCompletionEventIds: [seen.eventId] })
      assert.equal(result.ok, false)
      assert.equal(result.errorCode, 'agent_not_dispatchable')
      assert.equal(result.presenceRemediation?.reason, 'no_current_channel_state')
      assert.equal(await count(), before, 'a refused check-in must not consume its observed cursor before the presence gate')
      const adapter = db.getAdapter()
      const sql = 'SELECT acknowledged_at FROM lead_completion_attention WHERE task_id = '
      const completion = adapter.engine === 'sqlite'
        ? adapter.requireSqlite().prepare(sql + '?').get(task.id) as { acknowledged_at: string | null }
        : (await adapter.requirePostgres().query(sql + '$1', [task.id])).rows[0]
      assert.equal(completion.acknowledged_at, null, 'the same gate must protect the exact completion ACK')
    } finally { await db.close() }
  })

  test(`${engine}: a failed completion record rolls the tested transition back`, async (t) => {
    const ctx = await setup(t, engine)
    if (!ctx) return
    const { db, service, ws, qa, task } = ctx
    const adapter = db.getAdapter()
    // Reject the record for this workspace only; the PostgreSQL test schema is shared.
    if (adapter.engine === 'postgres') {
      await adapter.requirePostgres().query(`ALTER TABLE lead_completion_attention ADD CONSTRAINT reject_${ws.replace(/-/g, '_')} CHECK (workspace_id <> '${ws}') NOT VALID`)
    } else {
      adapter.requireSqlite().exec(`CREATE TRIGGER reject_lead_completion BEFORE INSERT ON lead_completion_attention
        WHEN NEW.workspace_id = '${ws}' BEGIN SELECT RAISE(ABORT, 'rejected for test'); END`)
    }
    try {
      await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id }), /reject/i)
      assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'qa_in_progress', 'the transition rolled back with the record')
    } finally {
      if (adapter.engine === 'postgres') {
        await adapter.requirePostgres().query(`ALTER TABLE lead_completion_attention DROP CONSTRAINT IF EXISTS reject_${ws.replace(/-/g, '_')}`)
      }
      await db.close()
    }
  })
}
