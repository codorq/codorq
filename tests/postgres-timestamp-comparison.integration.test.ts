import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, toIsoTimestamp } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

/**
 * Task 9bba975a. Postgres returns TIMESTAMPTZ columns as JavaScript Date objects; SQLite returns
 * ISO strings. Comparing a Date to an ISO string with a relational operator is silently always
 * false - no error, no type warning, just a guard that never fires. The warm-start liveness probe
 * in registerAgentInstancePostgresLocked did exactly that, so on Postgres the live-identity guard
 * never fired and two live sessions genuinely could share one agent id.
 *
 * That defect was invisible to every SQLite test and to a fake-pool test, because only a real
 * server returns a real Date. These tests therefore run against real Postgres and skip cleanly
 * when none is reachable.
 *
 * The first test measures the hazard itself rather than the fix, so it fails if anyone decides the
 * normalization is redundant. The second proves the normalized comparison is correct in both
 * directions - a fresh row is live, an old row is not - which a test asserting only `=== true`
 * would not.
 */

const WS = 'ws-pg-timestamp'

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
  await pool.query('DELETE FROM sessions WHERE id LIKE $1', ['pg-timestamp-%'])
  await pool.query('DELETE FROM agent_instances WHERE workspace_id = $1', [WS])
  await pool.query('DELETE FROM workspaces WHERE id = $1', [WS])
}

test('postgres: a raw timestamp column compared to an ISO threshold is always false, in both directions', async (t) => {
  const context = await postgresService()
  if (!context) return t.skip('no reachable Postgres; run one on localhost:5432 with a codorq-test database')
  const { db, service } = context
  try {
    await cleanup(db)
    await service.upsertWorkspaceAsync({ id: WS, title: 'PG timestamps', paths: ['/tmp/ws-pg-timestamp'] })
    await service.upsertSessionAsync({ id: 'pg-timestamp-fresh', agent: 'claude' })

    const pool = db.getAdapter().requirePostgres()
    await pool.query(
      "UPDATE sessions SET status = 'active', updated_at = $1 WHERE id = $2",
      [new Date().toISOString(), 'pg-timestamp-fresh']
    )

    const probe = await pool.query<{ updatedAt: unknown }>(
      'SELECT updated_at as "updatedAt" FROM sessions WHERE id = $1',
      ['pg-timestamp-fresh']
    )
    const raw = probe.rows[0].updatedAt

    // The premise the whole task rests on. If a future driver or schema change made this a string,
    // the normalization below would be unnecessary and this test should be revisited deliberately.
    assert.ok(raw instanceof Date, 'Postgres must still return TIMESTAMPTZ as a Date for this hazard to exist')

    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const anHourAhead = new Date(Date.now() + 60 * 60 * 1000).toISOString()

    // A row written moments ago is genuinely newer than an hour ago and older than an hour ahead.
    // Compared raw, BOTH are false: that is the silence. A guard written either way round never
    // fires, which is why the defect survived review - the code reads correctly.
    // Cast, not coercion: this is exactly what the defective code did, a value the compiler had
    // typed as a string but which arrives as a Date at runtime.
    const asDeclared = raw as unknown as string
    assert.equal(asDeclared > anHourAgo, false, 'a Date is never greater than an ISO string')
    assert.equal(asDeclared < anHourAhead, false, 'a Date is never less than an ISO string either')
  } finally {
    await cleanup(db)
    await db.close()
  }
})

test('postgres: normalized through toIsoTimestamp the same comparison is correct both ways', async (t) => {
  const context = await postgresService()
  if (!context) return t.skip('no reachable Postgres; run one on localhost:5432 with a codorq-test database')
  const { db, service } = context
  try {
    await cleanup(db)
    await service.upsertWorkspaceAsync({ id: WS, title: 'PG timestamps', paths: ['/tmp/ws-pg-timestamp'] })
    await service.upsertSessionAsync({ id: 'pg-timestamp-fresh', agent: 'claude' })
    await service.upsertSessionAsync({ id: 'pg-timestamp-stale', agent: 'claude' })

    const pool = db.getAdapter().requirePostgres()
    const staleAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    await pool.query("UPDATE sessions SET status = 'active', updated_at = $1 WHERE id = $2", [new Date().toISOString(), 'pg-timestamp-fresh'])
    await pool.query("UPDATE sessions SET status = 'active', updated_at = $1 WHERE id = $2", [staleAt, 'pg-timestamp-stale'])

    const rows = await pool.query<{ id: string; updatedAt: unknown }>(
      'SELECT id, updated_at as "updatedAt" FROM sessions WHERE id LIKE $1 ORDER BY id',
      ['pg-timestamp-%']
    )
    const byId = new Map(rows.rows.map((row) => [row.id, toIsoTimestamp(row.updatedAt)]))
    const liveThreshold = new Date(Date.now() - 60 * 60 * 1000).toISOString()

    const fresh = byId.get('pg-timestamp-fresh')
    const stale = byId.get('pg-timestamp-stale')
    assert.equal(typeof fresh, 'string', 'normalization must yield a string, not a Date')
    assert.equal(typeof stale, 'string')

    // Both directions, so the test discriminates rather than merely passing: the guard fires for a
    // fresh row and stays silent for an old one. Under the raw comparison above, both were false.
    assert.equal(fresh! > liveThreshold, true, 'a session updated seconds ago must read as live')
    assert.equal(stale! > liveThreshold, false, 'a session updated a day ago must not read as live')
  } finally {
    await cleanup(db)
    await db.close()
  }
})

test('toIsoTimestamp maps every shape the two engines return', () => {
  const date = new Date('2026-09-04T12:00:00.000Z')
  assert.equal(toIsoTimestamp(date), '2026-09-04T12:00:00.000Z', 'Postgres shape')
  assert.equal(toIsoTimestamp('2026-09-04T12:00:00.000Z'), '2026-09-04T12:00:00.000Z', 'SQLite shape passes through')
  assert.equal(toIsoTimestamp(null), null)
  assert.equal(toIsoTimestamp(undefined), null)
  assert.equal(toIsoTimestamp(''), null, 'an empty string is absence, not a timestamp')
})
