import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { acknowledgeLeadCompletionsAsync, recordLeadCompletionInTransactionAsync, recordLeadCompletionInTransactionSync } from '../src/core/lead-completions.js'

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: a fresh scheduler retains unacknowledged integration work without waking workers`, async () => {
    const db = await createTestMemoryDb(engine === 'postgres' ? { dbEngine: 'postgres', postgres: { host: 'localhost', port: 5432, database: 'codorq-test',
      url: process.env.CODORQ_LEAD_ATTENTION_TEST_PG_URL } } : {})
    const options = partialServiceOptions({ namespace: 'work', schedulerDisabled: true, backgroundTimersDisabled: true })
    const writer = new MemoryService(db, options)
    const freshScheduler = new MemoryService(db, options)
    const adapter = db.getAdapter()
    const run = async (sql: string, params: unknown[]) => {
      if (engine === 'sqlite') adapter.requireSqlite().prepare(sql).run(...params)
      else {
        let index = 0
        await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
      }
    }
    try {
      const workspaceId = 'durable-integration'
      await writer.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/durable-integration'] })
      const lead = await writer.registerAgentInstance({ workspaceId, family: 'human', roles: ['lead'], claimLeadIfMissing: true, metadata: { nonTerminal: true } })
      const listId = `work::workspace-${workspaceId}`
      const now = new Date().toISOString()
      await run('INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)', [listId, listId, now, now])
      await run("INSERT INTO tasks (id, list_id, title, status, created_at, updated_at) VALUES (?, ?, ?, 'done', ?, ?)", ['accepted-candidate', listId, 'Accepted candidate awaiting integration', now, now])
      if (engine === 'sqlite') recordLeadCompletionInTransactionSync(adapter.requireSqlite(), workspaceId, 'accepted-candidate', now)
      else await recordLeadCompletionInTransactionAsync(adapter.requirePostgres(), workspaceId, 'accepted-candidate', now)
      const internal = freshScheduler as any
      const pending = await internal.detectLeadActionStallAsync(workspaceId)
      assert.equal(pending.stalled, true)
      assert.ok(pending.reasons.some((reason: string) => reason.startsWith('integration pending: accepted-candidate at ledger event ')))
      assert.deepEqual(internal.leadPendingMilestones.size, 0, 'the decision must come from durable records, not an old process map')
      assert.equal(await internal.agentHasConcreteAutomatedWakeWorkAsync(workspaceId, 'empty-worker'), false)
      const report = await freshScheduler.workspaceIdleReport(workspaceId)
      assert.ok(report.leadAction?.reasons.some(reason => reason.startsWith('integration pending: accepted-candidate')))
      const head = engine === 'sqlite'
        ? adapter.requireSqlite().prepare('SELECT MAX(id) AS head FROM workspace_events WHERE workspace_id = ?').get(workspaceId) as { head: number }
        : (await adapter.requirePostgres().query('SELECT MAX(id) AS head FROM workspace_events WHERE workspace_id = $1', [workspaceId])).rows[0]
      await run('INSERT INTO workspace_event_acknowledgements (workspace_id, logical_agent_id, acknowledged_event_id, updated_at) VALUES (?, ?, ?, ?)', [workspaceId, lead.logicalName || lead.id, Number(head.head), now])
      assert.equal((await internal.detectLeadActionStallAsync(workspaceId)).reasons.some((reason: string) => reason.startsWith('integration pending:')), true,
        'advancing the task cursor cannot remove the completion')
      await acknowledgeLeadCompletionsAsync(adapter, workspaceId, lead.id, [Number(head.head)])
      assert.equal((await internal.detectLeadActionStallAsync(workspaceId)).reasons.some((reason: string) => reason.startsWith('integration pending:')), false)
      assert.equal((await freshScheduler.workspaceIdleReport(workspaceId)).leadAction?.reasons.some(reason => reason.startsWith('integration pending:')), false)
      const implementer = await writer.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'], metadata: { nonTerminal: true } })
      const reviewer = await writer.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'], metadata: { nonTerminal: true } })
      await run("INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json) VALUES (?, ?, ?, 'changes_required', ?, ?, ?)", [
        'corrective-review', listId, 'Submitted correction awaiting original reviewer', now, now,
        JSON.stringify({ workspaceId, assignedAgentId: implementer.id, requiredRoles: ['dev'], lastImplementerAgentId: implementer.id, handoff: { nextSteps: 'Original reviewer must verify the submitted fix and resolve its finding.' } })
      ])
      await assert.rejects(writer.updateTaskAsync({
        id: 'corrective-review', actorAgentId: lead.id,
        metadata: { assignedAgentId: reviewer.id, requiredRoles: ['reviewer'] }
      }), /does not satisfy requiredRoles: dev/)
      const stillRequired = await writer.getTaskByIdAsync('corrective-review')
      assert.equal(stillRequired?.status, 'changes_required', 'a narrative handoff and role patch cannot bypass unresolved review')
      assert.equal(stillRequired?.metadata?.assignedAgentId, implementer.id)
    } finally { await db.close() }
  })
}
