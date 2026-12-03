import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

// Finding f5824348, second round: the previous Postgres coverage was a fake query recorder, which
// cannot see transactions, constraints, concurrency or row visibility. This runs against a real
// Postgres (the codorq-test database the test config already points at) and skips cleanly when one
// is not reachable, so a machine without Postgres still gets a green suite rather than a false pass.

const WS = 'ws-pg-collision'

async function postgresService() {
  try {
    const db = await createTestMemoryDb({ dbEngine: 'postgres' })
    const service = new MemoryService(db, { namespace: 'work', dataDir: testFixtureRoot() } as any)
    return { db, service }
  } catch {
    return null
  }
}

/** Removes only this test's own rows; the shared codorq-test database is not dropped. */
async function cleanup(db: any) {
  const pool = db.getAdapter().requirePostgres()
  await pool.query('DELETE FROM terminal_bindings WHERE workspace_id = $1', [WS])
  await pool.query('DELETE FROM approvals WHERE workspace_id = $1', [WS])
  await pool.query('DELETE FROM sessions WHERE id LIKE $1', ['pg-collision-%'])
  await pool.query('DELETE FROM agent_instances WHERE workspace_id = $1', [WS])
  await pool.query('DELETE FROM workspaces WHERE id = $1', [WS])
}

test('postgres: two concurrent contenders leave exactly one live owner and no extra identity', async (t) => {
  const context = await postgresService()
  if (!context) return t.skip('no reachable Postgres; run one on localhost:5432 with a codorq-test database')
  const { db, service } = context
  try {
    await cleanup(db)
    await service.upsertWorkspaceAsync({ id: WS, title: 'PG collision', paths: ['/tmp/ws-pg-collision'] })
    await service.upsertSessionAsync({ id: 'pg-collision-incumbent', agent: 'claude' })
    const incumbent = await service.registerAgentInstance({
      workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'pg-collision-incumbent'
    })

    const pool = db.getAdapter().requirePostgres()
    const now = new Date().toISOString()
    await pool.query(
      "UPDATE sessions SET status = 'active', pid = $1, updated_at = $2, last_heartbeat_at = $2 WHERE id = $3",
      [process.pid, now, 'pg-collision-incumbent']
    )

    await service.upsertSessionAsync({ id: 'pg-collision-a', agent: 'claude' })
    await service.upsertSessionAsync({ id: 'pg-collision-b', agent: 'claude' })
    const settled = await Promise.allSettled([
      service.registerAgentInstance({
        workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'pg-collision-a',
        metadata: { warmStartFrom: incumbent.id }
      }),
      service.registerAgentInstance({
        workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'pg-collision-b',
        metadata: { warmStartFrom: incumbent.id }
      })
    ])

    assert.deepEqual(settled.map((r) => r.status), ['rejected', 'rejected'], 'neither contender takes the live identity')

    const owner = await pool.query<{ sessionId: string | null }>(
      'SELECT session_id as "sessionId" FROM agent_instances WHERE id = $1', [incumbent.id]
    )
    assert.equal(owner.rows[0]?.sessionId, 'pg-collision-incumbent', 'the incumbent keeps the identity')

    const total = await pool.query<{ n: string }>(
      'SELECT COUNT(*) as n FROM agent_instances WHERE workspace_id = $1', [WS]
    )
    assert.equal(Number(total.rows[0].n), 1, 'a concurrent race creates no extra identity rows')
  } finally {
    await cleanup(db).catch(() => {})
    await db.close()
  }
})

test('postgres: a takeover whose binding release fails leaves the incumbent session unchanged', async (t) => {
  const context = await postgresService()
  if (!context) return t.skip('no reachable Postgres')
  const { db, service } = context
  try {
    await cleanup(db)
    await service.upsertWorkspaceAsync({ id: WS, title: 'PG collision', paths: ['/tmp/ws-pg-collision'] })
    await service.upsertSessionAsync({ id: 'pg-collision-incumbent', agent: 'claude' })
    const incumbent = await service.registerAgentInstance({
      workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'pg-collision-incumbent'
    })

    const pool = db.getAdapter().requirePostgres()
    const before = await pool.query<{ agentId: string | null; status: string }>(
      'SELECT agent_id as "agentId", status FROM sessions WHERE id = $1', ['pg-collision-incumbent']
    )

    const approval = await service.createApprovalRequestAsync({
      workspaceId: WS,
      sessionId: 'pg-collision-incumbent',
      agentId: incumbent.id,
      requestType: 'identity_takeover',
      description: 'pg takeover',
      metadata: { takeover: { workspaceId: WS, agentId: incumbent.id, incumbentSessionId: 'pg-collision-incumbent', targetSessionId: 'pg-collision-new' } }
    })
    await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })

    // Fail the second stage against real Postgres, so the compensation path runs with real row
    // visibility rather than a recorded statement list.
    const realQuery = pool.query.bind(pool)
    ;(pool as any).query = async (sql: any, params?: any) => {
      if (typeof sql === 'string' && /UPDATE terminal_bindings/i.test(sql)) throw new Error('simulated postgres release failure')
      return realQuery(sql, params)
    }

    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: WS,
        agentId: incumbent.id,
        sessionId: 'pg-collision-new',
        metadata: { operatorApprovedRotation: true, takeoverApprovalId: approval.id }
      }, { route: 'operator_ui' }),
      /simulated postgres release failure/
    )
    ;(pool as any).query = realQuery

    const after = await pool.query<{ agentId: string | null; status: string }>(
      'SELECT agent_id as "agentId", status FROM sessions WHERE id = $1', ['pg-collision-incumbent']
    )
    assert.deepEqual(after.rows[0], before.rows[0], 'the incumbent session row is restored exactly')
  } finally {
    await cleanup(db).catch(() => {})
    await db.close()
  }
})
