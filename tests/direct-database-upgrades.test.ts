import test from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { MemoryDb } from '../src/db/index.js'
import { getMigrationStatus, MIGRATIONS } from '../src/db/migrations.js'
import { buildTestMemoryConfig } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import {
  createBaselineSqlite,
  createBaselinePostgres,
  PROVENANCE_RECORDS,
  type BaselineVersion
} from './support/upgrade-fixtures.js'

const BASELINE_VERSIONS: BaselineVersion[] = ['0.1.0', '0.2.0', '0.3.0-r5']

test('provenance records document exact authority, commits, and migration bounds', () => {
  for (const version of BASELINE_VERSIONS) {
    const prov = PROVENANCE_RECORDS[version]
    assert.ok(prov, `Provenance record for ${version} must exist`)
    assert.equal(prov.version, version)
    assert.ok(prov.sourceAuthority.length > 0)
    assert.ok(prov.gitCommitOrTag.length > 0)
    assert.ok(prov.schemaDescription.length > 0)
    assert.ok(Array.isArray(prov.migrationsApplied))
    assert.ok(prov.migrationsApplied.length >= 2)
  }

  assert.equal(PROVENANCE_RECORDS['0.1.0'].migrationsApplied.length, 2)
  assert.equal(PROVENANCE_RECORDS['0.2.0'].migrationsApplied.length, 7)
  assert.equal(PROVENANCE_RECORDS['0.3.0-r5'].migrationsApplied.length, 8)
})

for (const version of BASELINE_VERSIONS) {
  test(`SQLite direct upgrade: ${version} -> 0.4.0 applies pending migrations once, preserves data, and restarts idempotently`, async () => {
    const dbPath = testFixturePath('upgrades', 'sqlite', version, 'memory.db')
    const baseline = createBaselineSqlite(version, dbPath)

    const prov = PROVENANCE_RECORDS[version]
    const expectedAppliedPre = new Set(prov.migrationsApplied)
    const expectedPendingPre = MIGRATIONS.filter((m) => !expectedAppliedPre.has(m.id)).map((m) => m.id)

    // 1. Verify pre-upgrade state via raw SQLite
    const preDb = new (await import('better-sqlite3')).default(dbPath)
    try {
      const appliedRows = preDb.prepare('SELECT id FROM schema_migrations ORDER BY applied_at').all() as { id: string }[]
      assert.deepEqual(
        appliedRows.map((r) => r.id),
        prov.migrationsApplied,
        `Pre-upgrade applied migrations must match ${version} baseline`
      )

      // workspace_events must NOT exist prior to 0.4.0
      const tables = preDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
      const tableNames = new Set(tables.map((t) => t.name))
      assert.equal(tableNames.has('workspace_events'), false, 'workspace_events must not exist in baseline')
      assert.equal(tableNames.has('workspace_event_acknowledgements'), false, 'workspace_event_acknowledgements must not exist in baseline')

      const preStatus = await getMigrationStatus('sqlite', preDb, MIGRATIONS)
      const pendingIds = preStatus.filter((m) => m.status === 'pending').map((m) => m.id)
      assert.deepEqual(pendingIds, expectedPendingPre, `Pre-upgrade pending migrations mismatch for ${version}`)
    } finally {
      preDb.close()
    }

    // 2. Perform direct 0.4.0 upgrade
    const config = buildTestMemoryConfig({ dbPath, dbEngine: 'sqlite' })
    const db = new MemoryDb(config)
    await db.init()

    const rawSqlite = db.getAdapter().requireSqlite()

    try {
      // 3. Verify all migrations are now applied in registry order
      const postStatus = await getMigrationStatus('sqlite', rawSqlite, MIGRATIONS)
      const postPending = postStatus.filter((m) => m.status === 'pending')
      assert.equal(postPending.length, 0, 'No migrations should be pending after 0.4.0 upgrade')

      const appliedAfter = rawSqlite.prepare('SELECT id FROM schema_migrations ORDER BY applied_at ASC').all() as { id: string }[]
      assert.equal(appliedAfter.length, MIGRATIONS.length, 'All registry migrations must be recorded')
      assert.deepEqual(
        appliedAfter.slice(prov.migrationsApplied.length).map((r) => r.id),
        expectedPendingPre,
        `Pending migrations must be applied in exact registry order for ${version}`
      )

      // Verify 0.4.0 tables and columns exist
      const postTables = rawSqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
      const postTableNames = new Set(postTables.map((t) => t.name))
      assert.ok(postTableNames.has('workspace_events'), 'workspace_events must exist after 0.4.0 upgrade')
      assert.ok(postTableNames.has('workspace_event_acknowledgements'), 'workspace_event_acknowledgements must exist after 0.4.0 upgrade')
      assert.ok(postTableNames.has('agent_checkpoint'), 'agent_checkpoint must exist after 0.4.0 upgrade')

      const termInfo = rawSqlite.pragma('table_info(terminal_bindings)') as { name: string }[]
      assert.ok(termInfo.some((c) => c.name === 'context_usage_json'), 'terminal_bindings.context_usage_json must exist')

      const sessInfo = rawSqlite.pragma('table_info(sessions)') as { name: string }[]
      assert.ok(sessInfo.some((c) => c.name === 'mcp_transport_session_id'), 'sessions.mcp_transport_session_id must exist')

      const rfInfo = rawSqlite.pragma('table_info(review_findings)') as { name: string }[]
      assert.ok(rfInfo.some((c) => c.name === 'blocking'), 'review_findings.blocking must exist')

      // 4. Verify durable data survived intact
      const wsRow = rawSqlite.prepare('SELECT * FROM workspaces WHERE id = ?').get(baseline.workspaceId) as any
      assert.ok(wsRow, 'Workspace must survive direct upgrade')
      assert.equal(wsRow.title, `Workspace for ${version}`)
      assert.equal(wsRow.status, 'active')

      const taskListRow = rawSqlite.prepare('SELECT * FROM task_lists WHERE id = ?').get(baseline.taskListId) as any
      assert.ok(taskListRow, 'Task list must survive direct upgrade')

      const taskRow = rawSqlite.prepare('SELECT * FROM tasks WHERE id = ?').get(baseline.taskId) as any
      assert.ok(taskRow, 'Task must survive direct upgrade')
      assert.equal(taskRow.title, `Task from ${version}`)
      assert.equal(taskRow.status, 'ready')

      // If upgraded from 0.1.0 or 0.2.0, verify task metadata compaction archived uncompacted keys
      if (version === '0.1.0') {
        const parsedMeta = JSON.parse(taskRow.metadata_json)
        assert.equal(parsedMeta.assignedAgentId, `agent_${version.replace(/[^a-zA-Z0-9]/g, '_')}`)
        assert.equal(parsedMeta.customLegacyAttr, undefined, 'Legacy attribute must be compacted away from row')

        const archiveEvents = rawSqlite.prepare(
          "SELECT payload_json FROM task_events WHERE task_id = ? AND event_type = 'task_metadata_archived'"
        ).all(baseline.taskId) as { payload_json: string }[]
        assert.ok(archiveEvents.length > 0, 'Archived metadata event must be written into task_events')
        const payload = JSON.parse(archiveEvents[0].payload_json)
        assert.ok(payload.fields.customLegacyAttr, 'Custom legacy attribute must be preserved in task_metadata_archived event')
      }

      const findingRow = rawSqlite.prepare('SELECT * FROM review_findings WHERE id = ?').get(baseline.findingId) as any
      assert.ok(findingRow, 'Review finding must survive direct upgrade')
      assert.equal(findingRow.title, `Finding from ${version}`)

      const qaRow = rawSqlite.prepare('SELECT * FROM qa_results WHERE id = ?').get(baseline.qaId) as any
      assert.ok(qaRow, 'QA result must survive direct upgrade')
      assert.equal(qaRow.notes, `QA passed in ${version}`)

      const docRow = rawSqlite.prepare('SELECT * FROM memory_docs WHERE path = ?').get(baseline.memoryDocPath) as any
      assert.ok(docRow, 'Memory doc must survive direct upgrade')
      assert.equal(docRow.content, `Durable content for ${version}`)

      const lessonRow = rawSqlite.prepare('SELECT * FROM lessons WHERE id = ?').get(baseline.lessonId) as any
      assert.ok(lessonRow, 'Lesson must survive direct upgrade')
      assert.equal(lessonRow.title, `Lesson from ${version}`)
    } finally {
      await db.close()
    }

    // 5. Verify second startup is idempotent: no migrations rerun, counts unchanged
    const db2 = new MemoryDb(config)
    await db2.init()
    const rawSqlite2 = db2.getAdapter().requireSqlite()
    try {
      const status2 = await getMigrationStatus('sqlite', rawSqlite2, MIGRATIONS)
      assert.equal(status2.filter((m) => m.status === 'pending').length, 0)
      const countAfter2 = rawSqlite2.prepare('SELECT COUNT(*) as n FROM schema_migrations').get() as { n: number }
      assert.equal(countAfter2.n, MIGRATIONS.length, 'Restart must not insert duplicate migrations')

      const taskCount = rawSqlite2.prepare('SELECT COUNT(*) as n FROM tasks WHERE id = ?').get(baseline.taskId) as { n: number }
      assert.equal(taskCount.n, 1, 'Task record must remain exactly 1 after restart')
    } finally {
      await db2.close()
    }
  })
}

// 6. Postgres test suite: direct upgrade from each baseline against isolated Postgres schemas
// Ambient PGHOST/PGPORT/PGDATABASE can name a workspace database, so the fixture pins the
// disposable codorq-test target CI provisions; node-postgres still takes credentials from PGUSER/PGPASSWORD.
const pgConfig = { host: 'localhost', port: 5432, database: 'codorq-test' } as const

async function assertDisposableTestDatabase(pool: Pick<pg.Pool, 'query'>): Promise<void> {
  const result = await pool.query<{ name: string }>('SELECT current_database() AS name')
  const name = result.rows[0]?.name
  if (name !== pgConfig.database) {
    throw new Error(`refusing upgrade fixture writes outside ${pgConfig.database}: connected to ${name ?? 'unknown'}`)
  }
}

test('Postgres upgrade fixture refuses before any write when the connection is not the disposable test database', async () => {
  const stubFor = (name: string, statements: string[]) => ({
    query: async (sql: string) => {
      statements.push(sql)
      return { rows: [{ name }] }
    }
  }) as unknown as Pick<pg.Pool, 'query'>
  const refused: string[] = []
  await assert.rejects(assertDisposableTestDatabase(stubFor('codorq', refused)),
    /refusing upgrade fixture writes outside codorq-test: connected to codorq/)
  assert.deepEqual(refused, ['SELECT current_database() AS name'])

  const accepted: string[] = []
  await assertDisposableTestDatabase(stubFor('codorq-test', accepted))
  assert.deepEqual(accepted, ['SELECT current_database() AS name'])
})

for (const version of BASELINE_VERSIONS) {
  test(`Postgres direct upgrade: ${version} -> 0.4.0 applies pending migrations once, drops NOT NULL if needed, and restarts idempotently`, async () => {
    const schemaName = `codorq_upg_${version.replace(/[^a-zA-Z0-9]/g, '_')}_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const basePool = new pg.Pool(pgConfig)
    try {
      await assertDisposableTestDatabase(basePool)
    } catch (error) {
      await basePool.end()
      throw error
    }
    const schemaPool = new pg.Pool({ ...pgConfig, options: `-c search_path=${schemaName}` })

    try {
      const baseline = await createBaselinePostgres(version, basePool, schemaName)

      const prov = PROVENANCE_RECORDS[version]
      const expectedAppliedPre = new Set(prov.migrationsApplied)
      const expectedPendingPre = MIGRATIONS.filter((m) => !expectedAppliedPre.has(m.id)).map((m) => m.id)

      // Verify pre-upgrade migrations on Postgres using schemaPool
      const preRes = await schemaPool.query<{ id: string }>('SELECT id FROM schema_migrations ORDER BY applied_at')
      assert.deepEqual(preRes.rows.map((r) => r.id), prov.migrationsApplied)

      const preStatus = await getMigrationStatus('postgres', schemaPool, MIGRATIONS)
      const pendingIds = preStatus.filter((m) => m.status === 'pending').map((m) => m.id)
      assert.deepEqual(pendingIds, expectedPendingPre)

      // Perform direct 0.4.0 upgrade via MemoryDb
      const memoryConfig = buildTestMemoryConfig({
        dbEngine: 'postgres',
        postgres: {
          host: pgConfig.host,
          port: pgConfig.port,
          database: pgConfig.database,
          schema: schemaName
        }
      })

      const db = new MemoryDb(memoryConfig)
      await db.init()

      try {
        const pgPool = db.getAdapter().requirePostgres()
        const postStatus = await getMigrationStatus('postgres', pgPool, MIGRATIONS)
        assert.equal(postStatus.filter((m) => m.status === 'pending').length, 0)

        const appliedRes = await pgPool.query<{ id: string }>('SELECT id FROM schema_migrations ORDER BY applied_at ASC')
        assert.equal(appliedRes.rows.length, MIGRATIONS.length)
        assert.deepEqual(
          appliedRes.rows.slice(prov.migrationsApplied.length).map((r) => r.id),
          expectedPendingPre,
          `Pending migrations must be applied in exact registry order for ${version}`
        )

          // If upgraded from 0.2.0, verify that the NOT NULL constraint on review_findings.blocking was dropped
          // by inserting a finding with blocking = NULL
          if (version === '0.2.0') {
            const nullBlockingRes = await pgPool.query(
              `INSERT INTO review_findings (id, workspace_id, task_id, author_agent_id, severity, category, title, detail, status, blocking, created_at, updated_at)
               VALUES ($1, $2, $3, 'agent', 'medium', 'risk', 'Nullable Test', 'Detail', 'open', NULL, now(), now())
               RETURNING id, blocking`,
              [`rf_null_${baseline.version}`, baseline.workspaceId, baseline.taskId]
            )
            assert.equal(nullBlockingRes.rows[0].blocking, null, 'review_findings.blocking must accept NULL after upgrade')
          }

          // Verify durable rows survived on Postgres
          const wsRes = await pgPool.query('SELECT * FROM workspaces WHERE id = $1', [baseline.workspaceId])
          assert.equal(wsRes.rows.length, 1)
          assert.equal(wsRes.rows[0].title, `Workspace for ${version}`)

          const taskRes = await pgPool.query('SELECT * FROM tasks WHERE id = $1', [baseline.taskId])
          assert.equal(taskRes.rows.length, 1)

          if (version === '0.1.0') {
            const parsedMeta = JSON.parse(taskRes.rows[0].metadata_json)
            assert.equal(parsedMeta.customLegacyAttr, undefined)
            const archiveEvents = await pgPool.query(
              "SELECT payload_json FROM task_events WHERE task_id = $1 AND event_type = 'task_metadata_archived'",
              [baseline.taskId]
            )
            assert.ok(archiveEvents.rows.length > 0)
          }

          const docRes = await pgPool.query('SELECT * FROM memory_docs WHERE path = $1', [baseline.memoryDocPath])
          assert.equal(docRes.rows.length, 1)
          assert.equal(docRes.rows[0].content, `Durable content for ${version}`)
        } finally {
          await db.close()
        }

        // Second startup / restart idempotency check
        const db2 = new MemoryDb(memoryConfig)
        await db2.init()
        try {
          const pgPool2 = db2.getAdapter().requirePostgres()
          const status2 = await getMigrationStatus('postgres', pgPool2, MIGRATIONS)
          assert.equal(status2.filter((m) => m.status === 'pending').length, 0)
          const countRes = await pgPool2.query<{ n: string }>('SELECT COUNT(*)::text as n FROM schema_migrations')
          assert.equal(countRes.rows[0].n, String(MIGRATIONS.length))
        } finally {
          await db2.close()
        }
      } finally {
        await schemaPool.end()
        await basePool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
        await basePool.end()
      }
    })
}

test('CLI db-status and db-migrate commands report pending migrations before upgrade and record all migrations after', async () => {
  const cliDir = testFixturePath('upgrades', 'cli', randomUUID())
  const dbPath = `${cliDir}/memory.db`
  createBaselineSqlite('0.1.0', dbPath)

  const { execSync } = await import('node:child_process')
  const env = { ...process.env, CODORQ_DIR: cliDir, CODORQ_DB_ENGINE: 'sqlite' }

  // 1. db-status before migration
  const statusPre = execSync('node dist/index.js db-status', { env, encoding: 'utf8' })
  assert.ok(statusPre.includes('20260724_terminal_bindings_context_usage  [pending]'))
  assert.ok(statusPre.includes('20260725_agent_checkpoint  [pending]'))
  assert.ok(statusPre.includes('20260730_sessions_mcp_transport_session_id  [pending]'))
  assert.ok(statusPre.includes('20260803_task_metadata_bounded_state  [pending]'))
  assert.ok(statusPre.includes('20260816_review_findings_blocking  [pending]'))
  assert.ok(statusPre.includes('20260818_review_findings_blocking_drop_not_null  [pending]'))

  // 2. db-migrate applies every migration added since the shipped baseline.
  const pendingCount = MIGRATIONS.filter((migration) => !PROVENANCE_RECORDS['0.1.0'].migrationsApplied.includes(migration.id)).length
  const migrateOut = execSync('node dist/index.js db-migrate', { env, encoding: 'utf8' })
  assert.ok(migrateOut.includes(`Applied ${pendingCount} migration(s):`))

  // 3. db-status after migration reports zero pending
  const statusPost = execSync('node dist/index.js db-status', { env, encoding: 'utf8' })
  assert.equal(statusPost.includes('[pending]'), false)
  assert.ok(statusPost.includes('20260818_review_findings_blocking_drop_not_null  [applied'))
})
