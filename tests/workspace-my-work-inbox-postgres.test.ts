import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryDb } from '../src/db/index.js'
import type { PostgresConfig } from '../src/config.js'
import { MemoryService } from '../src/core/service.js'
import { acknowledgeDurableWorkspaceCursor, readInboxDbRows } from '../src/core/workspace-briefs.js'
import type { WorkspaceBriefsDeps } from '../src/core/workspace-briefs.js'
import { applyPendingMigrations, MIGRATIONS } from '../src/db/migrations.js'
import { createTestMemoryDbWithConfig } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Real PostgreSQL, never a captured query adapter or a skip-as-PASS fallback.
// Task 6e5b4882: source preparation only. This file has NOT been run/admitted.
// These explicit inputs are fixture safeguards, not execution authorization.
// A future executor still needs independent endpoint/role/schema custody,
// server/pool budgets and external DB-owner abnormal-termination settlement.
// No pool/time/storage limits are implemented or asserted by this driver.
function postgresInput(env: NodeJS.ProcessEnv): PostgresConfig {
  const required = (key: string) => {
    const value = env[key]
    assert.ok(value !== undefined && value.trim().length > 0, `Explicit test input required: ${key}`)
    return value
  }
  const host = required('CODORQ_TEST_PG_HOST')
  const rawPort = required('CODORQ_TEST_PG_PORT')
  const database = required('CODORQ_TEST_PG_DATABASE')
  const user = required('CODORQ_TEST_PG_USER')
  const ssl = required('CODORQ_TEST_PG_SSL')
  assert.equal(env.CODORQ_TEST_PG_ISOLATED, '1', 'An isolated test-only target must be explicitly declared')
  assert.match(database, /^codorq_inbox_test_[a-z0-9_]+$/, 'Refuse shared/default/live database names')
  assert.equal(env.CODORQ_TEST_PG_CONFIRM_DATABASE, database, 'Explicit test database confirmation required')
  assert.match(rawPort, /^\d+$/, 'Test port must be an integer')
  const port = Number(rawPort)
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Test port out of range')
  assert.ok(ssl === 'true' || ssl === 'false', 'Test SSL must be explicitly true or false')
  assert.notEqual(env.CODORQ_TEST_PG_PASSWORD, undefined, 'Explicit test password input required (empty allowed for trust auth)')
  // Do not let a libpq service/options file silently select another target or
  // inject an unreviewed schema. No connection URL or ambient PG fallback here.
  for (const key of ['PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS']) {
    assert.ok(!env[key], `Remove ambient connection override: ${key}`)
  }
  return { host, port, database, user, password: env.CODORQ_TEST_PG_PASSWORD!, ssl: ssl === 'true', sslRejectUnauthorized: true }
}

const WATERMARK = '20261103_checkin_inbox_watermark'
const timestamp = '2026-11-03T10:00:00.000Z'
const filePosition = (line: number) => `2026-11-03.jsonl:${String(line).padStart(10, '0')}:000000000100`
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
type Cursor = Parameters<typeof acknowledgeDurableWorkspaceCursor>[1]

async function withPostgresFixture(operation: (fixture: Awaited<ReturnType<typeof newFixture>>) => Promise<void>) {
  // Reject missing/unsafe config before creating a private filesystem root or DB.
  const postgres = postgresInput(process.env)
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-inbox-pg-'))
  const previousChannelStateDir = process.env.CODORQ_CHANNEL_STATE_DIR
  process.env.CODORQ_CHANNEL_STATE_DIR = join(dataDir, 'channel-state')
  const open = new Set<MemoryDb>()
  const failures: unknown[] = []
  try {
    const fixture = await newFixture(postgres, dataDir, open)
    await operation(fixture)
  } catch (error) {
    failures.push(error)
  } finally {
    for (const db of open) {
      try { await db.close() } catch (error) { failures.push(error) }
    }
    // The existing helper's normal after() hook owns DROP of its recorded
    // schemas and its temporary pools. This finally owns application pools
    // and this unique directory only. SIGKILL cannot be settled by these hooks.
    try { rmSync(dataDir, { recursive: true, force: true }) } catch (error) { failures.push(error) }
    if (previousChannelStateDir === undefined) delete process.env.CODORQ_CHANNEL_STATE_DIR
    else process.env.CODORQ_CHANNEL_STATE_DIR = previousChannelStateDir
  }
  if (failures.length) throw new AggregateError(failures, 'PostgreSQL inbox fixture failed; inspect failures and DB cleanup custody')
}

async function newFixture(postgres: PostgresConfig, dataDir: string, open: Set<MemoryDb>) {
  const { db, config } = await createTestMemoryDbWithConfig({ dbEngine: 'postgres', postgres, dataDir })
  open.add(db)
  const schema = config.postgres.schema!
  assert.match(schema, new RegExp(`^codorq_test_${process.pid}_[a-f0-9]+$`))
  const pool = db.getAdapter().requirePostgres()
  assert.equal((await pool.query('SELECT current_schema() AS schema')).rows[0].schema, schema)
  const workspaceId = `inbox-pg-${randomUUID()}`
  const sessionId = `session-${randomUUID()}`
  const provider = providerProcessFixture([{ id: '%909600', session: 'tns-inbox-pg-fixture', index: 0, family: 'antigravity' }])
  const makeService = (instance: MemoryDb) => new MemoryService(instance, {
    dataDir, redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', schedulerDisabled: true,
    backgroundTimersDisabled: true, startupSweepsDisabled: true, autoContinueDisabled: true, agentWorktree: { enabled: false },
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
    // No native tmux/process fallback, including for an undeclared fixture pane.
    tmuxRunner: args => provider.evidence(args) ?? { status: 1, stdout: '', stderr: 'No declared PostgreSQL test pane' }
  })
  const service = makeService(db)
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Isolated PostgreSQL inbox', paths: [dataDir], primaryPath: dataDir })
  const agent = await service.registerAgentInstance({
    workspaceId, family: 'antigravity', roles: ['dev'], sessionId,
    primaryPaneId: '%909600', tmuxSessionName: 'tns-inbox-pg-fixture'
  })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId })
  const logicalAgentId = agent.logicalName || agent.id
  const topic = `workspace/${workspaceId}/agent/${agent.id}`
  await service.upsertSessionAsync({ id: topic, agent: 'system', title: 'Inbox fixture channel' })
  // Only the real storage adapter is used; this narrow dependency view never
  // replaces query(), captures SQL, or supplies fabricated result rows.
  const deps = { getAdapter: () => db.getAdapter() } as WorkspaceBriefsDeps
  const cursor = (s: number, d?: number, f = ''): Cursor => ({
    v: 2, w: workspaceId, l: logicalAgentId, s, ...(d === undefined ? {} : { m: { d, f } })
  })
  const readAck = async () => (await pool.query(
    'SELECT * FROM workspace_event_acknowledgements WHERE workspace_id = $1 AND logical_agent_id = $2',
    [workspaceId, logicalAgentId]
  )).rows[0]
  const post = async (message: string, metadata = { type: 'instruction', audience: [{ type: 'agent', agentId: agent.id }] }) => {
    const result = await pool.query<{ id: number }>(
      'INSERT INTO messages (session_id, role, content, timestamp, metadata_json) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [topic, 'fixture-lead', message, timestamp, JSON.stringify(metadata)]
    )
    return Number(result.rows[0].id)
  }
  const work = async (options: { cursor?: string; acknowledgeCursor?: string } = {}, instance = service) => {
    const result = await instance.withMcpSession('postgres-inbox-test', undefined, sessionId).workspaceMyWork(
      workspaceId, agent.id, 10, { detail: 'compact', cursor: 'full', observeCurrentModel: false, callerVerified: true, ...options }
    )
    assert.equal(result.ok, true, 'The owned fixture recipient must remain live')
    if (!result.ok) throw new Error('PostgreSQL fixture recipient unavailable')
    assert.ok(result.inbox)
    assert.ok(result.nextCursor)
    return result
  }
  const reopen = async () => {
    // Returning config rather than new overrides retains the exact owned schema.
    await db.close()
    open.delete(db)
    const reopened = new MemoryDb(config)
    open.add(reopened)
    await reopened.init()
    assert.equal((await reopened.getAdapter().requirePostgres().query('SELECT current_schema() AS schema')).rows[0].schema, schema)
    return { db: reopened, service: makeService(reopened) }
  }
  return { db, pool, config, schema, dataDir, workspaceId, agent, logicalAgentId, topic, deps, cursor, readAck, post, work, reopen }
}

test('PostgreSQL inbox orders tied timestamps by DB ID and replays complete paged bodies without ACK; sparse scans progress', async () => {
  await withPostgresFixture(async f => {
    const bodies = Array.from({ length: 8 }, (_, index) => `instruction ${index}: ${'complete body '.repeat(120)}`)
    // Force a decimal-width boundary above any registration notices: numeric
    // DB order must remain 9,10 (or 99,100), never lexicographic 10,9.
    const largest = Number((await f.pool.query('SELECT COALESCE(MAX(id), 0) AS id FROM messages')).rows[0].id)
    const boundary = 10 ** String(largest + 1).length
    await f.pool.query("SELECT setval(pg_get_serial_sequence('messages', 'id'), $1, false)", [boundary - 1])
    const ids: number[] = []
    for (const body of bodies) ids.push(await f.post(body))
    const rows = await readInboxDbRows(f.deps, [f.topic], 0, 100)
    assert.deepEqual(rows.map(row => row.position), ids, 'Real PostgreSQL ORDER BY id with tied timestamps')
    assert.ok(rows.every(row => row.timestamp === timestamp))
    assert.deepEqual(rows.map(row => row.message), bodies)
    const first = await f.work()
    assert.equal(first.inbox!.pendingCount, 8)
    assert.equal(first.inbox!.hasMore, true)
    assert.deepEqual(first.inbox!.items.map(item => item.id), ids.slice(0, 5).map(id => `db:${id}`))
    assert.deepEqual(first.inbox!.items.map(item => item.message), bodies.slice(0, 5))
    const replay = await f.work()
    assert.deepEqual(replay.inbox!.items, first.inbox!.items)
    const second = await f.work({ cursor: first.nextCursor })
    assert.deepEqual(second.inbox!.items.map(item => item.message), bodies.slice(5))
    assert.equal(second.inbox!.hasMore, false)
    assert.equal(second.inbox!.pendingCount, 8)
    assert.equal(await f.readAck(), undefined, 'Paging/replay must not insert an ACK')
    const end = await f.work({ cursor: second.nextCursor })
    assert.deepEqual(end.inbox!.items, [])
    assert.equal(end.inbox!.pendingCount, 8)
    assert.equal((await f.work({ acknowledgeCursor: second.nextCursor })).inbox!.pendingCount, 0)

    const channelDir = join(f.dataDir, 'channel-events')
    mkdirSync(channelDir)
    const lines = Array.from({ length: 1001 }, (_, index) => JSON.stringify({
      type: 'message', topic: `workspace/${f.workspaceId}/other`, sender: 'fixture-lead', message: `noise ${index}`, timestamp, messageId: `noise-${index}`
    }))
    lines.push(JSON.stringify({ type: 'message', topic: f.topic, sender: 'fixture-lead', message: 'after sparse traffic', timestamp, messageId: 'sparse-final' }))
    writeFileSync(join(channelDir, '2026-11-03.jsonl'), lines.join('\n') + '\n')
    const sparse1 = await f.work()
    assert.deepEqual(sparse1.inbox!.items, [])
    assert.equal(sparse1.inbox!.scanTruncated, true)
    assert.equal(sparse1.inbox!.hasMore, true)
    const sparse2 = await f.work({ cursor: sparse1.nextCursor })
    assert.deepEqual(sparse2.inbox!.items, [])
    assert.equal(sparse2.inbox!.hasMore, true)
    const frontier = (value: string) => JSON.parse(Buffer.from(value, 'base64url').toString('utf8')).m.f as string
    assert.ok(frontier(sparse2.nextCursor!) > frontier(sparse1.nextCursor!), 'Empty pages still advance past examined foreign traffic')
    const sparse3 = await f.work({ cursor: sparse2.nextCursor })
    assert.deepEqual(sparse3.inbox!.items.map(item => item.id), ['sparse-final'])
    assert.equal(sparse3.inbox!.hasMore, false)
    assert.equal((await f.work({ acknowledgeCursor: sparse3.nextCursor })).inbox!.pendingCount, 0)
    assert.equal((await f.readAck()).acknowledged_message_file_pos, frontier(sparse3.nextCursor!))
  })
})

test('PostgreSQL NULL/current/legacy and competing ACKs preserve the maximum of every frontier component', async () => {
  await withPostgresFixture(async f => {
    await f.pool.query('INSERT INTO workspace_event_acknowledgements (workspace_id, logical_agent_id, acknowledged_event_id, updated_at) VALUES ($1, $2, 0, now())', [f.workspaceId, f.logicalAgentId])
    assert.equal((await f.readAck()).acknowledged_message_db_id, null)
    assert.equal((await f.readAck()).acknowledged_message_file_pos, null)
    await acknowledgeDurableWorkspaceCursor(f.deps, f.cursor(1))
    assert.equal(Number((await f.readAck()).acknowledged_message_db_id), 0)
    assert.equal((await f.readAck()).acknowledged_message_file_pos, '')
    const ids = [await f.post('first'), await f.post('second')]
    const low = f.cursor(7, ids[0], filePosition(1))
    const high = f.cursor(9, ids[1], filePosition(2))
    await Promise.all([
      acknowledgeDurableWorkspaceCursor(f.deps, high),
      acknowledgeDurableWorkspaceCursor(f.deps, low),
      acknowledgeDurableWorkspaceCursor(f.deps, f.cursor(11, ids[0], filePosition(1))),
      acknowledgeDurableWorkspaceCursor(f.deps, f.cursor(3))
    ])
    const row = await f.readAck()
    assert.equal(Number(row.acknowledged_event_id), 11)
    assert.equal(Number(row.acknowledged_message_db_id), ids[1])
    assert.equal(row.acknowledged_message_file_pos, filePosition(2))
    await acknowledgeDurableWorkspaceCursor(f.deps, low)
    await acknowledgeDurableWorkspaceCursor(f.deps, f.cursor(0))
    const after = await f.readAck()
    for (const key of ['acknowledged_event_id', 'acknowledged_message_db_id', 'acknowledged_message_file_pos']) assert.equal(after[key], row[key], key)
  })
})

test('PostgreSQL malformed DB IDs and file offsets neither insert nor update ACK state through exported and service boundaries', async () => {
  await withPostgresFixture(async f => {
    await f.post('still pending')
    const initial = await f.work()
    const template = JSON.parse(Buffer.from(initial.nextCursor!, 'base64url').toString('utf8')) as Cursor
    const invalid: Cursor[] = [
      ...[-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(d => ({ ...template, m: { d, f: '' } })),
      ...['NaN', 'Infinity', '-1', '1.5', '1e3', '0x10', '9007199254740992', ''].map(offset => ({
        ...template, m: { d: 1, f: `2026-11-03.jsonl:0000000000:${offset}` }
      })),
      { ...template, m: { d: 1, f: '2026-11-03.jsonl:0000000000:000000000100\n' } }
    ]
    const rejectAll = async () => {
      const before = await f.readAck()
      for (const value of invalid) {
        await acknowledgeDurableWorkspaceCursor(f.deps, value)
        assert.deepEqual(await f.readAck(), before, 'Direct malformed ACK must not write')
        const refused = await f.work({ acknowledgeCursor: encode(value) })
        assert.deepEqual(await f.readAck(), before, 'Malformed service ACK must not write')
        assert.equal(refused.inbox!.pendingCount, before ? 0 : 1)
        const page = await f.work({ cursor: encode(value) })
        assert.equal(page.cursorExpired, true)
        assert.equal(page.fullResyncRequired, true)
      }
    }
    assert.equal(await f.readAck(), undefined)
    await rejectAll()
    await f.work({ acknowledgeCursor: initial.nextCursor })
    assert.ok(await f.readAck(), 'Positive control: a valid recipient ACK inserts a real PostgreSQL row')
    assert.equal((await f.work()).inbox!.pendingCount, 0)
    await rejectAll()
  })
})

test('PostgreSQL inbox ACK and unread bodies survive a fresh service and pool on the exact returned schema config', async () => {
  await withPostgresFixture(async f => {
    for (let index = 0; index < 7; index++) await f.post(`restart ${index}`)
    const first = await f.work()
    const acknowledged = await f.work({ acknowledgeCursor: first.nextCursor })
    assert.equal(acknowledged.inbox!.pendingCount, 2)
    const reopened = await f.reopen()
    const after = await f.work({}, reopened.service)
    assert.equal(after.inbox!.pendingCount, 2)
    assert.deepEqual(after.inbox!.items.map(item => item.message), ['restart 5', 'restart 6'])
    assert.deepEqual(after.inbox!.acknowledged, acknowledged.inbox!.acknowledged)
  })
})

const assertWatermarkColumns = async (f: Awaited<ReturnType<typeof newFixture>>) => {
  const result = await f.pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
    'SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = ANY($3) ORDER BY column_name',
    [f.schema, 'workspace_event_acknowledgements', ['acknowledged_message_db_id', 'acknowledged_message_file_pos']]
  )
  assert.deepEqual(result.rows, [
    { column_name: 'acknowledged_message_db_id', data_type: 'bigint', is_nullable: 'YES' },
    { column_name: 'acknowledged_message_file_pos', data_type: 'text', is_nullable: 'YES' }
  ])
}

test('PostgreSQL fresh initialization records the watermark migration once and retains explicit legacy NULL defaults', async () => {
  await withPostgresFixture(async f => {
    await assertWatermarkColumns(f)
    assert.equal((await f.pool.query('SELECT id FROM schema_migrations WHERE id = $1', [WATERMARK])).rows.length, 1)
    await f.pool.query('INSERT INTO workspace_event_acknowledgements (workspace_id, logical_agent_id, acknowledged_event_id, updated_at) VALUES ($1, $2, 17, now())', [f.workspaceId, f.logicalAgentId])
    const before = await f.readAck()
    assert.equal(before.acknowledged_message_db_id, null)
    assert.equal(before.acknowledged_message_file_pos, null)
    const migration = MIGRATIONS.find(item => item.id === WATERMARK)!
    assert.ok(migration)
    assert.deepEqual(await applyPendingMigrations('postgres', f.pool, [migration]), { applied: [], skipped: [WATERMARK] })
    await migration.up(f.pool, 'postgres')
    await migration.up(f.pool, 'postgres')
    assert.deepEqual(await f.readAck(), before)
  })
})

test('PostgreSQL pre-watermark upgrade and repeated migration preserve existing message/ACK data and restart idempotently', async () => {
  await withPostgresFixture(async f => {
    const messageId = await f.post('preserve this existing message')
    await f.pool.query('INSERT INTO workspace_event_acknowledgements (workspace_id, logical_agent_id, acknowledged_event_id, updated_at) VALUES ($1, $2, 23, now())', [f.workspaceId, f.logicalAgentId])
    const messagesBefore = (await f.pool.query('SELECT * FROM messages WHERE id = $1', [messageId])).rows
    // Downgrade ONLY this generated owned schema to the immediate pre-watermark
    // shape. Shipped-version baseline upgrades remain a separate existing suite.
    assert.equal((await f.pool.query('SELECT current_schema() AS schema')).rows[0].schema, f.schema)
    await f.pool.query('ALTER TABLE workspace_event_acknowledgements DROP COLUMN acknowledged_message_db_id, DROP COLUMN acknowledged_message_file_pos')
    await f.pool.query('DELETE FROM schema_migrations WHERE id = $1', [WATERMARK])
    const migration = MIGRATIONS.find(item => item.id === WATERMARK)!
    assert.ok(migration)
    assert.deepEqual(await applyPendingMigrations('postgres', f.pool, [migration]), { applied: [WATERMARK], skipped: [] })
    await assertWatermarkColumns(f)
    const upgraded = await f.readAck()
    assert.equal(Number(upgraded.acknowledged_event_id), 23)
    assert.equal(upgraded.acknowledged_message_db_id, null)
    assert.equal(upgraded.acknowledged_message_file_pos, null)
    await acknowledgeDurableWorkspaceCursor(f.deps, f.cursor(23, messageId, filePosition(3)))
    const beforeRestart = await f.readAck()
    assert.deepEqual(await applyPendingMigrations('postgres', f.pool, [migration]), { applied: [], skipped: [WATERMARK] })
    await migration.up(f.pool, 'postgres')
    assert.deepEqual(await f.readAck(), beforeRestart, 'Idempotent DDL must not reset existing watermark data')
    assert.deepEqual((await f.pool.query('SELECT * FROM messages WHERE id = $1', [messageId])).rows, messagesBefore)
    const reopened = await f.reopen()
    const pool = reopened.db.getAdapter().requirePostgres()
    assert.equal((await pool.query('SELECT id FROM schema_migrations WHERE id = $1', [WATERMARK])).rows.length, 1)
    assert.deepEqual((await pool.query('SELECT * FROM messages WHERE id = $1', [messageId])).rows, messagesBefore)
    assert.deepEqual((await pool.query('SELECT * FROM workspace_event_acknowledgements WHERE workspace_id = $1 AND logical_agent_id = $2', [f.workspaceId, f.logicalAgentId])).rows[0], beforeRestart)
  })
})
