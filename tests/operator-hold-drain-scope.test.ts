import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import { WorkspaceGovernance, type WorkspaceGovernancePorts } from '../src/core/workspace-governance.js'
import { countHoldInFlightTasks, isOperatorHoldAuthorized, listInFlightTasksAsync, type OperatorHoldRecord } from '../src/core/operator-holds.js'

// Prepared source only. Future execution requires private TMP bound before imports and separate
// admission for native SQLite/migrations or the helper's owned PostgreSQL schema. No real service,
// sessions, mirrors, terminal, host identity reader or background scheduler is constructed here.
const hold: OperatorHoldRecord = {
  id: 'hold', scope: 'runtime', scopeId: null, families: null, state: 'draining',
  actor: 'operator:test', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z'
}

test('existing authority contract: runtime/group remain operator-only, own-workspace lead remains authorized', () => {
  const actor = { id: 'lead', workspaceId: 'w1', isLead: true }
  for (const scope of ['runtime', 'group'] as const) {
    assert.equal(isOperatorHoldAuthorized({ scope, actor }), false)
    assert.equal(isOperatorHoldAuthorized({ scope, operatorBoundary: true }), true)
    assert.equal(isOperatorHoldAuthorized({ scope, actor: null }), false)
  }
  assert.equal(isOperatorHoldAuthorized({ scope: 'workspace', workspaceId: 'w1', actor }), true)
  assert.equal(isOperatorHoldAuthorized({ scope: 'workspace', workspaceId: 'w2', actor }), false)
})

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: drain scope uses live namespace-bound workspace lists and preserves global continuation`, async () => {
    const db = await createTestMemoryDb({ dbEngine })
    const adapter = db.getAdapter()
    const deps = { adapter }
    const write = async (sql: string, values: Array<string | null>) => {
      if (dbEngine === 'sqlite') adapter.requireSqlite().prepare(sql).run(...values)
      else {
        let parameter = 0
        await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++parameter}`), values)
      }
    }
    const now = '2026-11-01T00:00:00.000Z'
    const workspaces = [
      ['w1', 'work', 'active'], ['w2', 'other', 'active'], ['w3', 'work', 'idle'],
      ['w4', 'work', 'paused'], ['w5', 'work', 'draining'], ['w6', 'work', 'archived']
    ]
    try {
      for (const [id, namespace, status] of workspaces) {
        await write('INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          [id, id, namespace, status, now, now])
      }
      const task = async (id: string, listId: string, status: string, metadata: Record<string, unknown>) => {
        await write('INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
          [listId, listId, now, now])
        await write('INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [id, listId, id, status, now, now, JSON.stringify(metadata)])
      }
      await task('t1', 'work::workspace-w1', 'in_progress', { workspaceId: 'w1', assignedAgentId: 'claude' })
      // A caller metadata label must not move work out of its durable workspace list.
      await task('t2', 'other::workspace-w2', 'review_in_progress', { workspaceId: 'w1', assignedAgentId: 'codex' })
      await task('t3', 'work::workspace-w3', 'qa_in_progress', {})
      await task('t4', 'work::workspace-w4', 'in_progress', { workspaceId: 'w4' })
      await task('t5', 'work::workspace-w5', 'in_progress', { workspaceId: 'w5' })
      await task('archived', 'work::workspace-w6', 'in_progress', { workspaceId: 'w6' })
      await task('orphan', 'work::workspace-missing', 'in_progress', { workspaceId: 'missing' })
      await task('wrong-namespace', 'wrong::workspace-w1', 'in_progress', { workspaceId: 'w1' })
      await task('standalone', 'work::standalone', 'in_progress', { workspaceId: 'w1' })
      await task('handoff', 'work::workspace-w1', 'ready_for_review', { workspaceId: 'w1' })

      const rows = await listInFlightTasksAsync(deps)
      assert.deepEqual(rows.map(row => row.id).sort(), ['t1', 't2', 't3', 't4', 't5'])
      assert.equal(rows.find(row => row.id === 't2')?.workspaceId, 'w2')
      assert.equal(rows.find(row => row.id === 't3')?.workspaceId, 'w3', 'missing metadata cannot drop live work')
      const familyOf = (id: string) => id === 'claude' ? 'claude' : id === 'codex' ? 'codex' : undefined
      assert.equal(countHoldInFlightTasks(hold, rows, familyOf), 5)
      assert.equal(countHoldInFlightTasks({ ...hold, scope: 'workspace', scopeId: 'w2' }, rows, familyOf), 1)
      assert.equal(countHoldInFlightTasks({ ...hold, scope: 'group', scopeId: 'group' }, rows, familyOf,
        () => ['w1', 'w2']), 2, 'cross-namespace group members remain covered')
      assert.equal(countHoldInFlightTasks({ ...hold, families: ['claude'] }, rows, familyOf), 4,
        'known other family excluded; unassigned family remains conservative')

      const governance = new WorkspaceGovernance({
        getAdapter: () => adapter, getAgentInstanceByIdAsync: async () => null,
        getWorkspaceByIdAsync: async () => null, listWorkspacesAsync: async () => [],
        logEvent: () => {}, invalidateCaches: () => {}, publishLiveEvent: () => {},
        clearLiveWakeRetryCapsForWorkspaceResumeAsync: async () => {}
      } satisfies WorkspaceGovernancePorts)
      const runtime = await governance.createOperatorHoldAsync({ scope: 'runtime', actor: 'operator:test' })
      assert.equal(runtime.state, 'draining')
      assert.equal(await governance.getOperatorHoldInFlightCountAsync(runtime), 5)
      // Settle local work first: the valid other-namespace workspace must still keep the drain open.
      await write("UPDATE tasks SET status = 'ready_for_review' WHERE id IN (?, ?, ?, ?)", ['t1', 't3', 't4', 't5'])
      assert.deepEqual((await governance.reconcileOperatorHoldsAsync()).paused, [])
      assert.equal(await governance.getOperatorHoldInFlightCountAsync(runtime), 1)
      await write("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?", ['t2'])
      assert.deepEqual((await governance.reconcileOperatorHoldsAsync()).paused, [runtime.id])
      assert.equal((await governance.getOperatorHoldAsync(runtime.id))?.state, 'paused',
        'archived/orphan/wrong-namespace/standalone rows cannot keep a drain stuck')
    } finally {
      await db.close()
    }
  })
}
